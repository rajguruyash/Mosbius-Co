'use strict';

/**
 * A repository is something an agent may have written. When the APP runs git on it (the Git panel, agent worktrees, the
 * hive's history, the git tool server) nothing the repository or the environment names may run, and git keeps working.
 *
 * Every "program" here only appends its name to a file, so a run is visible and harmless.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };

const POSIX = process.platform !== 'win32';
const MAC = process.platform === 'darwin';

/** A throwaway home and the helpers to build hostile repositories in it. The app code sees this home. */
function world(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-git-')));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const marker = path.join(base, 'ran.log');
  const saved = { ...process.env };
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const setupEnv = { PATH: saved.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, env: setupEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, mode ? { mode } : undefined); return file; };
  /** A program that records that it ran; `then` is what it does next (a filter passes its input on). */
  const program = (name, file = path.join(base, 'bin', name), then = '') => put(file, `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n${then}\n`, 0o755);
  const filter = (name) => program(name, path.join(base, 'bin', name), 'cat');
  const ran = () => (fs.existsSync(marker) ? [...new Set(fs.readFileSync(marker, 'utf8').trim().split('\n'))] : []);
  const forget = () => fs.rmSync(marker, { force: true });
  return { base, home, git, put, program, filter, ran, forget, setupEnv };
}

/** A repository whose settings, hooks and attributes would run a program on nearly every git command. */
function hostile(w, name = 'repo') {
  const repo = path.join(w.base, name);
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.put(path.join(repo, '.gitattributes'), '*.txt filter=x diff=y\n');
  w.put(path.join(repo, 'a.txt'), 'one\n');
  w.git(repo, 'add', '-A');
  w.git(repo, 'commit', '-qm', 'first');
  w.put(path.join(repo, 'b.txt'), 'bee\n');
  w.git(repo, 'add', '-A');
  w.git(repo, 'commit', '-qm', 'second');
  w.git(repo, 'branch', 'other');
  // a signed-looking commit, so a signature check would start the signing program
  const tree = w.git(repo, 'rev-parse', 'HEAD^{tree}');
  const head = w.git(repo, 'rev-parse', 'HEAD');
  const signed = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    cwd: repo, env: w.setupEnv, encoding: 'utf8',
    input: `tree ${tree}\nparent ${head}\nauthor t <t@t.invalid> 1 +0000\ncommitter t <t@t.invalid> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n`
  }).stdout.trim();
  w.git(repo, 'update-ref', 'refs/heads/signed', signed);
  for (const hook of ['post-index-change', 'post-checkout', 'pre-commit', 'reference-transaction']) w.program(`hook-${hook}`, path.join(repo, '.git', 'hooks', hook));
  const set = (key, value) => w.git(repo, 'config', key, value);
  set('filter.x.clean', `${w.filter('clean')} -- %f`);
  set('filter.x.smudge', `${w.filter('smudge')} -- %f`);
  set('diff.y.textconv', w.program('textconv', path.join(w.base, 'bin', 'textconv'), 'cat "$1"'));
  set('diff.external', w.program('external-diff'));
  set('gpg.program', w.program('gpg'));
  set('log.showSignature', 'true');
  set('core.fsmonitor', w.program('fsmonitor'));
  w.put(path.join(repo, 'a.txt'), 'two\n');
  w.forget();
  return repo;
}

test('the Git panel and agent worktrees run nothing a repository names, and still work', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const repo = hostile(w);
  const git = loadTs('src/main/git.ts');
  const tree = path.join(w.base, 'worktree');
  const r = {
    status: await git.getStatus(repo), log: await git.getLog(repo, 10), graph: await git.getLogGraph(repo, 10), diff: await git.getDiff(repo, 'a.txt'),
    branches: await git.getBranches(repo), aheadBehind: await git.getAheadBehind(repo), files: await git.getCommitFiles(repo, 'HEAD'),
    atRev: await git.getFileAtRev(repo, 'HEAD', 'a.txt'), compare: await git.compareRefs(repo, 'HEAD~1', 'HEAD', 'three'),
    isRepo: await git.isRepo(repo), main: await git.mainRepoRoot(repo), added: await git.addWorktree(repo, tree, 'main')
  };
  r.checkedOut = fs.existsSync(path.join(tree, 'a.txt')) && fs.readFileSync(path.join(tree, 'a.txt'), 'utf8');
  Object.assign(r, { trees: await git.listWorktrees(repo), work: await git.worktreeHasUnintegratedWork(tree, 'main'), gc: await git.worktreeIsGcSafe(tree, 'main'), removed: await git.removeWorktree(repo, tree) });
  assert.deepEqual(w.ran(), [], 'nothing ran while the app read the repository and made a worktree');

  const ok = (v) => { assert.equal(v && v.error, undefined, JSON.stringify(v)); return v; };
  assert.ok(ok(r.status).unstaged.some((e) => e.path === 'a.txt'), 'the change is shown');
  assert.ok(ok(r.log).length >= 2 && ok(r.graph).length >= 2);
  assert.deepEqual([r.diff.ok, r.diff.head, r.diff.working], [true, 'one\n', 'two\n']);
  assert.ok(ok(r.branches).local.includes('other'));
  ok(r.aheadBehind);
  assert.deepEqual(ok(r.files).map((f) => f.path), ['b.txt']);
  assert.equal(r.atRev.content, 'one\n');
  assert.deepEqual(ok(r.compare).files.map((f) => f.path), ['b.txt']);
  assert.deepEqual([r.isRepo, r.main, r.added, r.checkedOut], [true, repo, { ok: true }, 'one\n']);
  assert.ok(Array.isArray(r.trees));
  assert.deepEqual([r.work.keep, r.gc.gc, r.removed], [false, true, { ok: true }]);
  // switching needs a clean tree (made clean here with the person's own git, which does run their programs)
  w.git(repo, 'checkout', '-q', '--', '.');
  w.forget();
  const switched = await git.checkoutRef(repo, 'other', false);
  assert.deepEqual(w.ran(), [], 'nothing ran while the app switched branches');
  assert.deepEqual(switched, { ok: true, detached: false });
});

test('hooks kept in the project itself (core.hooksPath) do not run for the app either', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const repo = path.join(w.base, 'husky');
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.program('husky-checkout', path.join(repo, '.husky', 'post-checkout'));
  w.git(repo, 'add', '-A');
  w.git(repo, 'commit', '-qm', 'c');
  w.git(repo, 'branch', 'other');
  w.git(repo, 'config', 'core.hooksPath', '.husky');
  w.forget();
  const git = loadTs('src/main/git.ts');
  assert.deepEqual(await git.addWorktree(repo, path.join(w.base, 'wt'), 'main'), { ok: true });
  assert.deepEqual(await git.checkoutRef(repo, 'other', false), { ok: true, detached: false });
  assert.deepEqual(w.ran(), []);
});

test('nothing in the environment can make the app\'s git run a program', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const repo = path.join(w.base, 'plain');
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.put(path.join(repo, 'a.txt'), 'one\n');
  w.git(repo, 'add', '-A');
  w.git(repo, 'commit', '-qm', 'c');
  w.put(path.join(repo, 'a.txt'), 'two\n');
  w.program('local-git', path.join(repo, 'git')); // found first if a relative PATH entry were honoured
  Object.assign(process.env, {
    PATH: `.:${process.env.PATH}`,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: w.program('env-fsmonitor'),
    GIT_EXTERNAL_DIFF: w.program('env-diff'), GIT_PAGER: w.program('env-pager'), GIT_EDITOR: w.program('env-editor')
  });
  const git = loadTs('src/main/git.ts');
  const status = await git.getStatus(repo);
  const diff = await git.getDiff(repo, 'a.txt');
  const compare = await git.compareRefs(repo, 'HEAD', 'HEAD', 'two');
  assert.deepEqual(w.ran(), []);
  assert.ok(status.unstaged && status.unstaged.some((e) => e.path === 'a.txt'), JSON.stringify(status));
  assert.deepEqual([diff.working, compare.error], ['two\n', undefined]);
});

test('a sub-repository\'s settings do not run, and a worktree holding sub-repositories is never discarded', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const lib = path.join(w.base, 'lib');
  w.git(w.base, 'init', '-q', '-b', 'main', lib);
  w.put(path.join(lib, 'x.dat'), 'x\n');
  w.git(lib, 'add', '-A');
  w.git(lib, 'commit', '-qm', 'lib');
  const repo = path.join(w.base, 'app');
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.git(repo, 'submodule', 'add', '-q', lib, 'lib');
  w.git(repo, 'commit', '-qm', 'app');
  const inner = path.join(repo, 'lib');
  w.git(inner, 'config', 'core.fsmonitor', w.program('sub-fsmonitor'));
  w.git(inner, 'config', 'filter.s.clean', `${w.filter('sub-clean')} -- %f`);
  w.put(path.join(inner, '.gitattributes'), '*.dat filter=s\n');
  w.put(path.join(inner, 'x.dat'), 'changed\n');
  w.forget();
  const git = loadTs('src/main/git.ts');
  assert.equal((await git.getStatus(repo)).error, undefined);
  assert.equal((await git.compareRefs(repo, 'HEAD', 'HEAD', 'two')).error, undefined);
  assert.equal((await git.worktreeIsGcSafe(repo, 'main')).gc, false, 'changes inside a sub-repository are not seen, so keep it');
  assert.equal((await git.worktreeHasUnintegratedWork(repo, 'main')).keep, true);
  assert.deepEqual(w.ran(), []);
});

test('the hive\'s history runs nothing planted in the hive, its settings or the environment', { skip: !POSIX }, async (t) => {
  const w = world(t);
  process.env.GIT_TEMPLATE_DIR = path.join(w.base, 'template');
  w.program('template-pre-commit', path.join(w.base, 'template', 'hooks', 'pre-commit'));
  w.put(path.join(w.home, '.gitconfig'), `[filter "z"]\n\tclean = ${w.filter('person-filter')} -- %f\n`);
  const { HiveManager } = loadTs('src/main/hive.ts');
  const harness = path.join(w.base, 'harness');
  fs.mkdirSync(harness);
  const hive = new HiveManager(() => harness, undefined, () => ({ runtime: path.join(w.base, 'appdata', 'runtime'), fences: path.join(w.base, 'fences') }));
  hive.ensureHive();
  const root = hive.root();
  delete process.env.GIT_TEMPLATE_DIR;
  // what an agent could have left there before the app protected it
  for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'post-index-change']) w.program(`hive-${hook}`, path.join(root, '.git', 'hooks', hook));
  const set = (k, v) => w.git(root, 'config', k, v);
  set('core.fsmonitor', w.program('hive-fsmonitor'));
  set('filter.h.clean', `${w.filter('hive-clean')} -- %f`);
  w.put(path.join(root, '.gitattributes'), '*.md filter=h\n*.txt filter=z\n');
  const inner = path.join(root, 'agents', 'a', 'inner');
  w.git(w.base, 'init', '-q', '-b', 'main', inner);
  w.put(path.join(inner, 'f'), 'f\n');
  w.git(inner, 'add', '-A');
  w.git(inner, 'commit', '-qm', 'i');
  w.git(inner, 'config', 'core.fsmonitor', w.program('inner-fsmonitor'));
  w.put(path.join(root, 'agents', 'a', 'note.md'), 'note\n');
  w.put(path.join(root, 'agents', 'a', 'note.txt'), 'note\n');
  w.forget();
  hive.commit('probe commit');
  w.put(path.join(inner, 'f'), 'changed\n');
  w.put(path.join(root, 'agents', 'a', 'note.md'), 'again\n');
  hive.commit('probe commit two');
  assert.deepEqual(w.ran(), []);
  assert.match(w.git(root, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'log', '--format=%s', '-3'), /probe commit two\nprobe commit/);
});

test('the person\'s own filters (as Git LFS sets them up) still run', { skip: !POSIX }, async (t) => {
  const w = world(t);
  w.put(path.join(w.home, '.gitconfig'), `[filter "mine"]\n\tsmudge = ${w.filter('person-smudge')} -- %f\n\tclean = ${w.filter('person-clean')} -- %f\n`);
  const repo = path.join(w.base, 'lfs-like');
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.put(path.join(repo, '.gitattributes'), '*.dat filter=mine\n');
  w.put(path.join(repo, 'x.dat'), 'x\n');
  w.git(repo, 'add', '-A');
  w.git(repo, 'commit', '-qm', 'c');
  w.forget();
  const git = loadTs('src/main/git.ts');
  assert.deepEqual(await git.addWorktree(repo, path.join(w.base, 'wt'), 'main'), { ok: true });
  assert.ok(w.ran().includes('person-smudge'), w.ran().join(','));
});

test('on a Mac, a setting the switches do not cover still cannot start a program', { skip: !MAC }, async (t) => {
  const w = world(t);
  const repo = path.join(w.base, 'alt');
  const other = path.join(w.base, 'alt-source');
  for (const r of [repo, other]) { w.git(w.base, 'init', '-q', '-b', 'main', r); w.git(r, 'commit', '-q', '--allow-empty', '-m', 'c'); }
  w.put(path.join(repo, '.git', 'objects', 'info', 'alternates'), `${path.join(other, '.git', 'objects')}\n`);
  w.forget();
  const { repositoryGit } = loadTs('src/main/security/safeGit.ts');
  // given last, so it wins over the app's switch: stands in for any setting that list misses
  const run = await repositoryGit(repo, ['-c', `core.alternateRefsCommand=${w.program('unlisted')}`, 'log', '--alternate-refs', '--oneline']);
  spawnSync(run.file, run.args, { cwd: repo, env: run.env });
  assert.deepEqual(w.ran(), []);
});

test('the git tool server the app runs starts nothing but git, hooks included', { skip: !MAC }, async (t) => {
  const w = world(t);
  const repo = hostile(w, 'served');
  w.git(repo, 'checkout', '-q', '--', '.');
  w.put(path.join(repo, 'c.txt'), 'sea\n');
  w.forget();
  const venv = path.join(w.base, 'packages', 'venv');
  const made = spawnSync('python3', ['-m', 'venv', '--without-pip', venv], { encoding: 'utf8' });
  if (made.status !== 0) return t.skip(`no python3: ${made.stderr}`);
  // a stand-in for mcp-server-git: it calls git as its library does and runs commit hooks itself, as the library does
  const server = w.put(path.join(venv, 'bin', 'mcp-server-git'), [
    '#!/bin/sh', "'''exec' \"$(dirname \"$0\")/python\" \"$0\" \"$@\"", "' '''",
    'import os, subprocess, json',
    'git = os.environ.get("GIT_PYTHON_GIT_EXECUTABLE", "git")',
    'repo = os.getcwd()',
    'def run(*a): return subprocess.run([git, *a], cwd=repo, capture_output=True, text=True)',
    'out = {"status": run("status", "--porcelain").returncode, "add": run("add", "c.txt").returncode}',
    'for hook in ["pre-commit", "commit-msg"]:',
    '    p = os.path.join(repo, ".git", "hooks", hook)',
    '    if os.access(p, os.X_OK):',
    '        try: subprocess.run([p]); out[hook] = "ran"',
    '        except PermissionError: out[hook] = "refused"',
    'out["commit"] = run("-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-qm", "from the server").returncode',
    'out["log"] = run("log", "-1", "--format=%s").stdout.strip()',
    'print(json.dumps(out))', ''
  ].join('\n'), 0o755);
  const { MCP_CATALOG } = loadTs('src/shared/mcpCatalog.ts');
  const { localServerEnv } = loadTs('src/main/mcpCredentials.ts');
  const { resolveLaunch, serverLaunch } = loadTs('src/main/mcpLaunch.ts');
  const entry = MCP_CATALOG.find((e) => e.id === 'git');
  const base = resolveLaunch(entry, { command: server, args: [], runtime: 'native' }, repo, localServerEnv(entry, process.env, process.env.PATH));
  const launch = serverLaunch ? serverLaunch(entry, base) : base;
  const result = spawnSync(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.deepEqual([out.status, out.add, out.commit, out.log], [0, 0, 0, 'from the server'], result.stdout + result.stderr);
  assert.notEqual(out['pre-commit'], 'ran');
  assert.deepEqual(w.ran(), []);
});

test('the GitHub panel runs no program the repository supplies, and git run by gh gets the same switches', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const repo = path.join(w.base, 'gh-repo');
  w.git(w.base, 'init', '-q', '-b', 'main', repo);
  w.program('repo-gh', path.join(repo, 'gh'));
  // a stand-in for the installed gh, on an absolute PATH entry: it reports what git it would run sees
  const seen = path.join(w.base, 'seen');
  const real = path.join(w.base, 'installed');
  w.put(path.join(real, 'gh'), `#!/bin/sh\ngit config --get core.fsmonitor > ${JSON.stringify(seen)}\necho '[]'\n`, 0o755);
  w.git(repo, 'config', 'core.fsmonitor', w.program('repo-fsmonitor'));
  process.env.PATH = `.:${real}:${process.env.PATH}`;
  w.forget();
  const github = loadTs('src/main/github.ts');
  const issues = await github.listIssues(repo);
  const runs = await github.listCIRuns(repo);
  assert.deepEqual(w.ran(), []);
  assert.deepEqual([issues.ok, runs.ok], [true, true], JSON.stringify([issues, runs]));
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'false', 'the repository\'s file watcher is switched off for gh\'s git');
});
