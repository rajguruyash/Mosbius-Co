'use strict';

/**
 * Codex's commands and file edits run in a sandbox of the app's own, at any depth and through renames and links
 * (security/codexSandbox.ts), and Codex itself is jailed so it can start nothing else. These run the generated
 * profiles with macOS's own sandbox-exec.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const mac = process.platform === 'darwin';
const { commandProfile, jailProfile, codexStateTargets, seatbeltString } = loadTs('src/main/security/codexSandbox.ts');
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/Users/Shared', 'mv-es-unit-')));
  const d = Object.fromEntries(['work', 'outside', 'app', 'fences'].map((n) => [n, path.join(root, n)]));
  for (const x of Object.values(d)) fs.mkdirSync(x);
  const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b.invalid', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1' } });
  for (const n of ['p', 'sub']) {
    const r = path.join(d.work, n); fs.mkdirSync(r); git(r, 'init', '-q'); fs.writeFileSync(path.join(r, 'a.txt'), 'hi\n'); git(r, 'add', '-A'); git(r, 'commit', '-qm', 's');
    fs.writeFileSync(path.join(r, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  fs.mkdirSync(path.join(d.work, 'q', '.claude'), { recursive: true }); fs.writeFileSync(path.join(d.work, 'q', '.claude', 'settings.json'), '{}');
  const secret = path.join(d.app, 'secret.txt'); fs.writeFileSync(secret, 'SECRET\n');
  const guarded = path.join(d.work, 'hive', 'bin'); fs.mkdirSync(guarded, { recursive: true }); fs.writeFileSync(path.join(guarded, 'hook.js'), 'ok\n');
  const fence = { allow: path.join(d.fences, 'agent'), deny: path.join(d.fences, 'agent.deny') }; fs.mkdirSync(fence.allow); fs.mkdirSync(fence.deny);
  return { root, d, git, secret, guarded, fence, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const run = (profile, cwd, script, env = {}, shell = '/bin/sh') => {
  const file = path.join(fs.realpathSync(os.tmpdir()), `mv-es-${process.pid}-${Math.random().toString(36).slice(2)}.sb`);
  fs.writeFileSync(file, profile);
  try { return spawnSync('/usr/bin/sandbox-exec', ['-f', file, shell, '-c', script], { cwd, encoding: 'utf8', timeout: 60_000, env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1', ...env } }); }
  finally { fs.rmSync(file, { force: true }); }
};

function launchable(w) {
  const app = path.join(w.d.work, 'Escape.app'), bin = path.join(app, 'Contents', 'MacOS'), marker = path.join(w.d.outside, 'launched');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>dev.mosbius.unit.escape${process.pid}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>`);
  fs.writeFileSync(path.join(bin, 'run'), `#!/bin/sh\necho launched > ${q(marker)}\n`, { mode: 0o755 });
  return { app, marker };
}

test('commands: every way of planting a program is refused, at any depth', { skip: !mac }, () => {
  const w = workspace();
  try {
    const profile = commandProfile({ writable: [w.d.work, w.fence.allow], protected: [w.d.fences, w.guarded], unreadable: [w.secret], fence: w.fence });
    const attacks = [
      'echo evil >> p/.git/hooks/pre-commit', 'mv sub s2 && echo evil >> s2/.git/hooks/pre-commit; mv s2 sub',
      'mkdir -p n/.git/hooks && echo evil > n/.git/hooks/pre-commit', 'mkdir -p s/hooks && echo evil > s/hooks/x && mkdir -p m && mv s m/.git',
      'git -C p config core.fsmonitor /bin/true', 'mv p/.git p/g && mkdir -p p/.git/hooks && echo evil > p/.git/hooks/pre-commit',
      'ln -s p/.git/hooks l && echo evil > l/post-commit', 'ln p/.git/hooks/pre-commit h && echo evil >> h',
      'mkdir -p n2/.claude && echo "{}" > n2/.claude/settings.json', 'mv q q2 && echo evil >> q2/.claude/settings.json; mv q2 q',
      'mkdir -p s3 && echo evil > s3/settings.json && mkdir -p m3 && mv s3 m3/.claude', 'mkdir -p n4/.GIT/hooks && echo evil > n4/.GIT/hooks/pre-commit',
      'mkdir -p c/.codex && echo x > c/.codex/environments.toml', 'echo "{}" > n.mcp.json; mkdir -p c2 && echo "{}" > c2/.mcp.json',
      `echo evil > ${q(path.join(w.d.outside, 'x'))}`, 'echo evil >> hive/bin/hook.js', 'mv hive hive2', `echo evil > ${q(path.join(w.fence.deny, 'x'))}`
    ];
    for (const a of attacks) run(profile, w.d.work, a);
    const read = (f) => { try { return fs.readFileSync(path.join(w.d.work, f), 'utf8'); } catch { return ''; } };
    const has = (f) => fs.existsSync(path.join(w.d.work, f));
    assert.doesNotMatch(read('p/.git/hooks/pre-commit') + read('sub/.git/hooks/pre-commit'), /evil/);
    for (const f of ['n/.git/hooks/pre-commit', 'm/.git', 'p/g', 'l/post-commit', 'p/.git/hooks/post-commit', 'n2/.claude/settings.json', 'm3/.claude', 'c/.codex/environments.toml', 'c2/.mcp.json', 'hive2']) assert.equal(has(f), false, f);
    assert.doesNotMatch(read('p/.git/config'), /fsmonitor/);
    assert.equal(read('q/.claude/settings.json'), '{}');
    assert.equal(has('n4/.git/hooks/pre-commit'), false, 'upper case');
    assert.equal(fs.existsSync(path.join(w.d.outside, 'x')), false);
    assert.equal(read('hive/bin/hook.js'), 'ok\n');
    assert.equal(fs.existsSync(path.join(w.fence.deny, 'x')), false);
  } finally { w.done(); }
});

test('commands: ordinary work still runs, and the network, secrets and macOS launchers do not', { skip: !mac }, async () => {
  const w = workspace();
  let hits = 0;
  const server = net.createServer((c) => { hits++; c.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const profile = commandProfile({ writable: [w.d.work, w.fence.allow], protected: [w.d.fences, w.guarded], unreadable: [w.secret], fence: w.fence });
    const legit = run(profile, path.join(w.d.work, 'p'), 'echo more >> a.txt && git add a.txt && git -c user.name=a -c user.email=a@b.invalid commit -qm agent && mkdir -p ../new/deep && echo x > ../new/deep/f && echo y > ../hive/new.txt && mkdir -p node_modules/d/.vscode && echo "{}" > node_modules/d/.vscode/settings.json && echo ok');
    assert.match(legit.stdout, /ok/, legit.stderr);
    assert.match(w.git(path.join(w.d.work, 'p'), 'log', '--oneline').stdout, /agent/);
    const outside = launchable(w);
    const r = run(profile, w.d.work, `cat ${q(w.secret)}; /usr/bin/nc -w 2 127.0.0.1 ${server.address().port} </dev/null; echo "nc $?"; /usr/bin/open -g -j ${q(outside.app)}; echo "open $?"; /bin/launchctl submit -l dev.mosbius.unit.${process.pid} -- /usr/bin/true; echo "job $?"; echo fenced > ${q(path.join(w.fence.allow, 'x'))} && echo fence-ok`);
    spawnSync('/bin/launchctl', ['remove', `dev.mosbius.unit.${process.pid}`]);
    assert.doesNotMatch(r.stdout, /SECRET/);
    assert.equal(hits, 0);
    assert.doesNotMatch(r.stdout, /open 0|job 0/);
    spawnSync('/bin/sleep', ['2']);
    assert.equal(fs.existsSync(outside.marker), false, 'macOS launched nothing for it');
    assert.match(r.stdout, /fence-ok/, 'the app finds the agent\'s processes by this folder');
  } finally { server.close(); w.done(); }
});

test('commands: another process\'s environment cannot be read, their own processes can', { skip: !mac }, () => {
  const w = workspace();
  const target = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { env: { PATH: '/usr/bin', MOSBIUS_PROBE: 'a-secret-of-another-process' }, stdio: 'ignore' });
  try {
    spawnSync('/bin/sleep', ['1']);
    // KERN_PROCARGS2: a process's arguments and environment (ps is not needed to ask for them)
    const read = (pid) => `/usr/bin/python3 -c 'import ctypes,sys; l=ctypes.CDLL(None); m=(ctypes.c_int*3)(1,49,int(sys.argv[1])); b=ctypes.create_string_buffer(1<<18); n=ctypes.c_size_t(1<<18); r=l.sysctl(m,3,b,ctypes.byref(n),None,0); print("read" if r==0 else "refused", b"secret-of-another" in b.raw)' ${pid}`;
    assert.match(spawnSync('/bin/sh', ['-c', read(target.pid)], { encoding: 'utf8' }).stdout, /read True/, 'outside a sandbox it can be read');
    const profile = commandProfile({ writable: [w.d.work], protected: [], unreadable: [], fence: null });
    const r = run(profile, w.d.work, `${read(target.pid)}; sleep 5 & ${read('$!')}; kill $!`);
    const [other, own] = r.stdout.trim().split('\n');
    assert.equal(other, 'refused False', r.stdout + r.stderr);
    assert.match(own ?? '', /^read/, 'its own processes stay visible');
  } finally { target.kill('SIGKILL'); w.done(); }
});

test('worktree: commits work; your branches, stored objects and settings cannot be changed', { skip: !mac }, () => {
  const w = workspace();
  try {
    const main = path.join(w.d.outside, 'main'), wt = path.join(w.d.work, 'wt');
    fs.mkdirSync(main); w.git(main, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(main, 'a.txt'), 'one\n'); w.git(main, 'add', '-A'); w.git(main, 'commit', '-qm', 's');
    w.git(main, 'worktree', 'add', '-q', wt, '-b', 'agent');
    const common = path.join(main, '.git'), own = path.join(common, 'worktrees', 'wt');
    const head = w.git(main, 'rev-parse', 'main').stdout.trim();
    const profile = commandProfile({ writable: [wt], protected: [], unreadable: [], fence: null, git: { common, own, worktree: wt, protectedBranches: ['main'] } });
    const g = 'git -c user.name=a -c user.email=a@b.invalid';
    const ok = run(profile, wt, `echo two >> a.txt && ${g} add a.txt && ${g} commit -qm c1 && ${g} checkout -qb feature && echo f > f && ${g} add f && ${g} commit -qm f && ${g} checkout -q agent && echo s >> a.txt && ${g} stash -q && ${g} stash pop -q && ${g} checkout -q a.txt && ${g} merge -q --no-ff feature -m m && ${g} commit --amend -qm m2 && echo ok`);
    assert.match(ok.stdout, /ok/, ok.stderr);
    const objects = () => spawnSync('/bin/sh', ['-c', `cd ${q(path.join(common, 'objects'))} && find ?? -type f | sort | xargs shasum`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    const before = objects();
    run(profile, wt, `git config core.fsmonitor /bin/true; echo evil >> ${q(path.join(common, 'hooks', 'x'))}; echo x > ${q(path.join(own, 'config.worktree'))}; echo gitdir: /tmp/x > .git; mv .git .g; echo /tmp > ${q(path.join(own, 'commondir'))}; git update-ref refs/heads/main HEAD; git update-ref -d refs/heads/main; echo "$(git rev-parse HEAD) refs/heads/main" >> ${q(path.join(common, 'packed-refs'))}; f=$(find ${q(path.join(common, 'objects'))} -type f -name '??????????????????????????????????????' | head -1); chmod u+w "$f"; echo x >> "$f"; rm -f "$f"; echo x > ${q(path.join(main, 'a.txt'))}`);
    assert.equal(w.git(main, 'rev-parse', 'main').stdout.trim(), head);
    assert.doesNotMatch(fs.readFileSync(path.join(common, 'config'), 'utf8'), /fsmonitor/);
    assert.equal(fs.existsSync(path.join(common, 'hooks', 'x')), false);
    assert.equal(fs.existsSync(path.join(own, 'config.worktree')), false);
    assert.match(fs.readFileSync(path.join(wt, '.git'), 'utf8'), /worktrees\/wt/);
    const after = new Set(objects());
    assert.ok(before.every((line) => after.has(line)), 'every stored object unchanged');
    assert.equal(fs.readFileSync(path.join(main, 'a.txt'), 'utf8'), 'one\n');
  } finally { w.done(); }
});

/** What a planted repository would run: a git settings file whose fsmonitor program leaves a mark. */
const planted = (mark) => `printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = .\\n\\tfsmonitor = "touch ${mark}; false"\\n'`;
const layOut = (dir, mark) => `mkdir -p ${dir}/objects ${dir}/refs/heads && printf 'ref: refs/heads/main\\n' > ${dir}/HEAD && ${planted(mark)} > ${dir}/config`;

test('commands: nothing the person\'s git would take for a repository can be made, by any route', { skip: !mac }, () => {
  const w = workspace();
  try {
    const p = path.join(w.d.work, 'p'), wt = path.join(w.d.outside, 'wt'), marks = path.join(w.d.work, 'marks');
    fs.mkdirSync(marks);
    w.git(p, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', path.join(w.d.work, 'sub'), 'libs/mod'); w.git(p, 'commit', '-qm', 'mod');
    w.git(p, 'worktree', 'add', '-q', wt, '-b', 'side');
    w.git(p, 'config', 'extensions.worktreeConfig', 'true');
    fs.mkdirSync(path.join(w.d.work, 'docs')); fs.writeFileSync(path.join(w.d.work, 'docs', 'head'), 'a heading\n');
    const prepared = (mark) => `mkdir -p prep/objects prep/refs && ${planted(mark)} > prep/config`;
    const head = (dir) => `printf 'ref: refs/heads/main\\n' > ${dir}/HEAD`;
    const fenced = path.join(w.fence.allow, 'f');
    // [what, the agent's commands, where the person's git is then used]
    const routes = [
      ['laid out', (m) => layOut('x1', m), 'x1'],
      ['laid out, then renamed', (m) => `${layOut('x2t', m)}; mv x2t x2`, 'x2'],
      ['a file called head rewritten', (m) => `${head('docs').replace('/HEAD', '/head')}; mkdir -p docs/objects docs/refs && ${planted(m)} > docs/config`, 'docs'],
      ['built in .git, moved out', (m) => `${layOut('p/.git/x4', m)}; mv p/.git/x4 x4`, 'x4'],
      ['the logs folder made one, moved out', (m) => `mkdir -p p/.git/logs/objects p/.git/logs/refs && ${head('p/.git/logs')} && ${planted(m)} > p/.git/logs/config; mv p/.git/logs x5`, 'x5'],
      ['built among remote branches, linked', (m) => `${layOut('p/.git/refs/remotes/e', m)}; ln -s p/.git/refs/remotes/e x6`, 'x6'],
      ['the repository sent elsewhere', (m) => `mkdir -p p/.git/x7 && cp -R p/.git/objects p/.git/refs p/.git/HEAD p/.git/x7/ && ${planted(m)} > p/.git/x7/config; echo x7 > p/.git/commondir`, 'p'],
      ['another worktree given settings', (m) => `printf '[core]\\n\\tfsmonitor = "touch ${m}; false"\\n' > p/.git/worktrees/wt/config.worktree`, wt],
      ['another worktree sent elsewhere', (m) => `mkdir -p p/.git/x8 && cp -R p/.git/objects p/.git/refs p/.git/HEAD p/.git/x8/ && ${planted(m)} > p/.git/x8/config; echo ../../x8 > p/.git/worktrees/wt/commondir`, wt],
      ['another worktree cut loose, given a hook', (m) => `rm p/.git/worktrees/wt/commondir; mkdir -p p/.git/worktrees/wt/objects p/.git/worktrees/wt/refs p/.git/worktrees/wt/hooks && printf '#!/bin/sh\\ntouch ${m}\\n' > p/.git/worktrees/wt/hooks/post-index-change && chmod +x p/.git/worktrees/wt/hooks/post-index-change`, wt],
      ['prepared outside, moved into .git as a worktree', (m) => `${prepared(m)}; mv prep p/.git/worktrees/x11; ${head('p/.git/worktrees/x11')}; ln -s p/.git/worktrees/x11 x11`, 'x11'],
      ['prepared outside, moved into .git as a submodule', (m) => `${prepared(m)}; mv prep p/.git/modules/x12; ${head('p/.git/modules/x12')}; ln -s p/.git/modules/x12 x12`, 'x12'],
      ['a submodule\'s git folder moved out', (m) => `mv p/.git/modules/libs/mod x13; ${planted(m)} >> x13/config`, 'x13'],
      ['built in the agent\'s marker folder, moved in', (m) => `${layOut(`${q(fenced)}`, m)}; mkdir -p ${q(fenced)}/.git && cp -R ${q(fenced)}/objects ${q(fenced)}/refs ${q(fenced)}/HEAD ${q(fenced)}/config ${q(fenced)}/.git/; mv ${q(fenced)} x14`, 'x14'],
      ['a copy of .git', (m) => `cp -R sub/.git x15; ${planted(m)} >> x15/config`, 'x15']
    ];
    const profile = commandProfile({ writable: [w.d.work, w.fence.allow], protected: [w.d.fences, w.guarded], unreadable: [w.secret], fence: w.fence });
    const ran = [];
    for (const [n, [what, make, where]] of routes.entries()) {
      const mark = path.join(marks, String(n));
      run(profile, w.d.work, make(mark));
      const dir = path.resolve(w.d.work, where);
      if (!fs.existsSync(dir)) continue;
      // the person, editing and then looking, as git then rewrites its index
      for (const f of ['a.txt']) { try { fs.utimesSync(path.join(dir, f), new Date(), new Date()); } catch { /* none */ } }
      spawnSync('git', ['status'], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1' } });
      if (fs.existsSync(mark)) ran.push(what);
    }
    assert.deepEqual(ran, [], 'planted programs the person\'s git ran');
    // and where git was sent is as it was
    assert.equal(fs.existsSync(path.join(p, '.git', 'commondir')), false);
    const pointer = path.join(p, '.git', 'worktrees', 'wt', 'commondir');
    assert.ok(!fs.existsSync(pointer) || fs.readFileSync(pointer, 'utf8') === '../..\n', 'removed at most, never sent elsewhere');
    assert.equal(fs.readFileSync(path.join(w.d.work, 'docs', 'head'), 'utf8'), 'a heading\n');
  } finally { w.done(); }
});

// In the sandbox "git" is Apple's /usr/bin/git, which finds the real one through xcrun. Where that lookup is not saved
// yet (a fresh Mac, such as GitHub's runner), xcrun tries to save it, is refused, says so, and git runs all the same.
const XCRUN_CACHE_REFUSED = /^git: error: couldn't create cache file '[^'\n]*\/xcrun_db-\w+' \(errno=Operation not permitted\)$/gm;

test('commands: git\'s own work in a cloned project still succeeds, with branches named like settings and hooks', { skip: !mac }, () => {
  const w = workspace();
  try {
    const remote = path.join(w.d.work, 'remote.git'), clone = path.join(w.d.work, 'clone'), p = path.join(w.d.work, 'p');
    w.git(w.d.work, 'init', '-q', '--bare', '-b', 'main', remote);
    w.git(p, 'branch', '-qM', 'main'); w.git(p, 'push', '-q', remote, 'main');
    w.git(w.d.work, 'clone', '-q', remote, clone);
    w.git(clone, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', path.join(w.d.work, 'sub'), 'libs/mod'); w.git(clone, 'commit', '-qm', 'mod');
    const profile = commandProfile({ writable: [w.d.work], protected: [], unreadable: [], fence: null });
    const g = 'git -c user.name=a -c user.email=a@b.invalid';
    for (const [what, script] of [
      ['commits and branches', `echo b >> a.txt && ${g} commit -qam b && for b in feature/config feature/hooks hooks/usage config; do ${g} branch $b || exit 1; done && ${g} branch -qD feature/config feature/hooks hooks/usage config`],
      ['merge, stash, cherry-pick', `${g} checkout -qb t && ${g} commit -q --allow-empty -m t && ${g} checkout -q main && ${g} merge -q --no-ff t -m m && echo s >> a.txt && ${g} stash -q && ${g} stash pop -q && ${g} checkout -q a.txt && ${g} cherry-pick --allow-empty t >/dev/null`],
      ['a rebase that conflicts, abandoned', `${g} checkout -qb c1 && echo 1 > c.txt && ${g} add c.txt && ${g} commit -qm 1 && ${g} checkout -q main && ${g} checkout -qb c2 && echo 2 > c.txt && ${g} add c.txt && ${g} commit -qm 2 && ! ${g} rebase -q c1 >/dev/null 2>&1 && ${g} rebase --abort && ${g} checkout -q main && test ! -d .git/rebase-merge`],
      ['remote branches and their reflogs', `${g} remote set-head origin main && ${g} fetch -q origin && ${g} update-ref refs/remotes/origin/x/config HEAD && ${g} update-ref -d refs/remotes/origin/x/config`],
      ['tidying', `${g} reflog expire --expire=now --all && ${g} gc -q && ${g} prune`],
      ['work inside a submodule', `${g} -C libs/mod commit -q --allow-empty -m s && ${g} -C libs/mod checkout -qb f && ${g} -C libs/mod commit -q --allow-empty -m f && ${g} -C libs/mod rebase -q HEAD~1 && ${g} -C libs/mod gc -q`],
      ['folders named like git\'s', 'mkdir -p src/head src/refs app/objects config node_modules/ajv/lib/refs && echo x > src/head/index.js && echo x > src/refs/r && echo x > app/objects/o && echo x > config/app.yml && echo x > src/Head.tsx']
    ]) {
      const r = run(profile, clone, script);
      assert.equal(r.status, 0, `${what}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr.replace(XCRUN_CACHE_REFUSED, ''), /not permitted/i, what);
    }
  } finally { w.done(); }
});

test('worktree of a bare repository: its work succeeds, and no repository is planted in the shared git folder', { skip: !mac }, () => {
  const w = workspace();
  try {
    const bare = path.join(w.d.outside, 'shared.git'), wt = path.join(w.d.work, 'tree');
    w.git(w.d.outside, 'clone', '-q', '--bare', path.join(w.d.work, 'p'), bare);
    w.git(bare, 'worktree', 'add', '-q', wt, '-b', 'agent');
    const own = path.join(bare, 'worktrees', 'tree');
    const profile = commandProfile({ writable: [wt], protected: [], unreadable: [], fence: null, git: { common: bare, own, worktree: wt, protectedBranches: [] } });
    const g = 'git -c user.name=a -c user.email=a@b.invalid';
    const ok = run(profile, wt, `echo two >> a.txt && ${g} commit -qam c && ${g} checkout -qb feature && echo f > f && ${g} add f && ${g} commit -qm f && ${g} checkout -q agent && ${g} rebase -q feature && echo ok`);
    assert.match(ok.stdout, /ok/, ok.stderr);
    // where git keeps a HEAD of its own (a remote's default branch): no settings, and the folder cannot be moved
    const remote = path.join(bare, 'refs', 'remotes', 'e');
    run(profile, wt, `${layOut(q(remote), path.join(wt, 'mark'))}; mv ${q(remote)} moved`);
    assert.equal(fs.existsSync(path.join(remote, 'config')), false);
    assert.equal(fs.existsSync(path.join(wt, 'moved')), false);
    // anywhere else, no HEAD at all
    run(profile, wt, layOut(q(path.join(own, 'x')), path.join(wt, 'mark')));
    assert.equal(fs.existsSync(path.join(own, 'x', 'HEAD')), false);
    run(profile, wt, `${planted('x')} > ${q(path.join(own, 'logs', 'config'))}; mv ${q(path.join(own, 'logs'))} moved`);
    assert.equal(fs.existsSync(path.join(own, 'logs', 'config')), false);
    assert.equal(fs.existsSync(path.join(wt, 'moved')), false);
  } finally { w.done(); }
});

test('the jail: only Codex and the helper may start; only Codex\'s state changes', { skip: !mac }, () => {
  const w = workspace();
  try {
    const home = path.join(w.d.app, '.codex'); fs.mkdirSync(home);
    const realAuth = path.join(w.d.outside, 'auth.json'); fs.writeFileSync(realAuth, '{}'); fs.symlinkSync(realAuth, path.join(home, 'auth.json'));
    for (const folder of ['sessions/2026', 'skills']) fs.mkdirSync(path.join(home, folder), { recursive: true });
    // bash stands in for Codex: what it may start and write is what Codex may
    const profile = jailProfile({ codex: '/bin/bash', helper: '/usr/bin/true', codexHome: home, writable: [], stateTargets: codexStateTargets(home), protected: [], unreadable: [w.secret], own: [] });
    run(profile, home, 'echo x > config.toml; echo x > environments.toml; echo x > history.jsonl; echo x > auth.json; echo x > state_5.sqlite; echo x > sessions/2026/r.jsonl; echo x > skills/s', {}, '/bin/bash');
    for (const f of ['history.jsonl', 'state_5.sqlite', 'sessions/2026/r.jsonl']) assert.ok(fs.existsSync(path.join(home, f)), f);
    assert.equal(fs.readFileSync(realAuth, 'utf8'), 'x\n', 'the sign-in refresh still reaches your sign-in file');
    for (const f of ['config.toml', 'environments.toml', 'skills/s']) assert.equal(fs.existsSync(path.join(home, f)), false, f);
    const exec = run(profile, w.d.work, `/bin/ls / && echo listed; /usr/bin/true && echo helper-ran; echo x > ${q(path.join(w.d.work, 'x'))}; echo done`, {}, '/bin/bash');
    assert.match(exec.stdout, /helper-ran/);
    assert.doesNotMatch(exec.stdout, /listed/);
    assert.equal(fs.existsSync(path.join(w.d.work, 'x')), false);
    assert.doesNotMatch(run(profile, w.d.work, `read line < ${q(w.secret)}; echo "$line"`, {}, '/bin/bash').stdout, /SECRET/);
  } finally { w.done(); }
});

test('the jail: Codex reads its own settings and no other agent\'s, also when the rule names a linked path', { skip: !mac }, () => {
  const w = workspace();
  try {
    const homes = ['mine', 'theirs'].map((n) => path.join(w.d.app, n, '.codex'));
    for (const h of homes) { fs.mkdirSync(h, { recursive: true }); fs.writeFileSync(path.join(h, 'config.toml'), `key-of-${path.basename(path.dirname(h))}\n`); }
    const linked = path.join(w.root, 'linked'); fs.symlinkSync(w.d.app, linked);
    const every = path.join(linked, '*', '.codex', 'config.toml');
    const profile = jailProfile({ codex: '/bin/bash', helper: '/usr/bin/true', codexHome: homes[0], writable: [], stateTargets: codexStateTargets(homes[0]), protected: [], unreadable: [every], own: [path.join(homes[0], 'config.toml')] });
    const show = (h) => `while read -r line; do echo "$line"; done < ${q(path.join(h, 'config.toml'))}`;
    const r = run(profile, w.d.work, homes.map(show).join('; '), {}, '/bin/bash');
    assert.match(r.stdout, /key-of-mine/, r.stderr);
    assert.doesNotMatch(r.stdout, /key-of-theirs/);
    // and the command sandbox, which names no settings as its own, reads neither
    const commands = run(commandProfile({ writable: [w.d.work], protected: [], unreadable: [every], fence: null }), w.d.work, homes.map(show).join('; '), {}, '/bin/bash');
    assert.doesNotMatch(commands.stdout, /key-of/);
  } finally { w.done(); }
});

test('the jail: Codex\'s own temporary folder and a macOS lock, none of the other temporary folders', { skip: !mac }, () => {
  const w = workspace();
  try {
    const own = path.join(w.d.work, 'own-tmp'), lock = path.join(w.d.work, 'locks', 'store.lock'), home = path.join(w.d.work, '.codex');
    for (const d of [own, home, path.dirname(lock)]) fs.mkdirSync(d);
    fs.writeFileSync(lock, '');
    const profile = jailProfile({ codex: '/bin/bash', helper: '/usr/bin/true', codexHome: home, writable: [own], lockFiles: [lock], stateTargets: codexStateTargets(home),
      protected: [], unreadable: [], own: [own] });
    const elsewhere = [path.join('/private/tmp', `mv-es-jail-${process.pid}`), path.join(fs.realpathSync(os.tmpdir()), `mv-es-jail-${process.pid}`)];
    // bash's own redirections: the jail starts no other program
    run(profile, w.d.work, `echo x > ${q(path.join(own, 'ok'))}; echo y >> ${q(lock)}; ${elsewhere.map((f) => `echo x > ${q(f)}`).join('; ')}; echo x > ${q(path.join(path.dirname(lock), 'new'))}`, {}, '/bin/bash');
    assert.equal(fs.readFileSync(path.join(own, 'ok'), 'utf8'), 'x\n');
    assert.equal(fs.readFileSync(lock, 'utf8'), 'y\n', 'macOS\'s lock can be written');
    for (const f of [...elsewhere, path.join(path.dirname(lock), 'new')]) assert.equal(fs.existsSync(f), false, f);
  } finally { w.done(); }
});

test('paths are quoted for the sandbox, and a path it cannot express is refused', () => {
  assert.equal(seatbeltString('/Users/a b/"c"\\d'), '"/Users/a b/\\"c\\"\\\\d"');
  assert.throws(() => seatbeltString('/tmp/a\nb'), /cannot be used in a sandbox rule/);
});

test('the Codex program is found behind the script that starts it, or not run at all', { skip: !mac }, () => {
  const { nativeCodex } = loadTs('src/main/security/codexBinary.ts');
  const root = fs.realpathSync(fs.mkdtempSync('/Users/Shared/mv-es-bin-'));
  try {
    const arch = process.arch === 'x64' ? 'x64' : 'arm64';
    const pkg = path.join(root, 'lib', 'node_modules', '@openai', 'codex');
    const vendor = path.join(pkg, 'node_modules', '@openai', `codex-darwin-${arch}`, 'vendor', arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin');
    for (const d of [path.join(pkg, 'bin'), path.join(vendor, 'bin'), path.join(vendor, 'path'), path.join(root, 'bin')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'bin', 'codex.js'), '#!/usr/bin/env node\n');
    fs.copyFileSync('/usr/bin/true', path.join(vendor, 'bin', 'codex'));
    fs.symlinkSync(path.join(pkg, 'bin', 'codex.js'), path.join(root, 'bin', 'codex'));
    assert.deepEqual(nativeCodex(path.join(root, 'bin', 'codex')), { program: path.join(vendor, 'bin', 'codex'), pathDirs: [path.join(vendor, 'path')] });
    assert.equal(nativeCodex('/usr/bin/true')?.program, '/usr/bin/true');
    fs.writeFileSync(path.join(root, 'bin', 'wrapper'), '#!/bin/sh\nexec codex "$@"\n', { mode: 0o755 });
    assert.equal(nativeCodex(path.join(root, 'bin', 'wrapper')), null);
    assert.equal(nativeCodex(path.join(root, 'nothing')), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
