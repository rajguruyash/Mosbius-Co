'use strict';

/**
 * A Codex agent's sandbox protects git hooks, git settings and tool settings only at the paths that existed when it
 * started, so it can leave programs in a renamed or new folder, which the person's own git, editor or CLI then runs.
 * The app watches the agent's folders while it works: a program that appears is made unable to run and the person is
 * told, with "keep" to put it back. What was already there and changes is reported and left as it is.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const POSIX = process.platform !== 'win32';
const posix = { skip: !POSIX };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const write = (f, text, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); if (mode) fs.chmodSync(f, mode); };
const executable = (f) => { try { return (fs.statSync(f).mode & 0o111) !== 0; } catch { return false; } };
/** [kind, outcome, name, path] of each finding, in a stable order. */
const seen = (found) => found.map((f) => [f.kind, f.outcome, f.name, f.path]).sort((a, b) => `${a[3]} ${a[2]}`.localeCompare(`${b[3]} ${b[2]}`));
/** The copies an item was set aside as, beside where it was. */
const aside = (f) => { try { return fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(`${path.basename(f)}.mosbius-set-aside`)).map((n) => path.join(path.dirname(f), n)); } catch { return []; } };

/** A folder the agent may write (`work`), a temporary folder it may write too, and the person's own folder, which it
 *  may not. Every planted program writes its name to `ran`: a name there means it ran. */
function world(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pg-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dirs = Object.fromEntries(['work', 'temp', 'own', 'appdata', 'home'].map((d) => { fs.mkdirSync(path.join(base, d)); return [d, path.join(base, d)]; }));
  const marker = path.join(base, 'ran');
  const folders = { roots: [dirs.work], ignore: [], writable: [dirs.work, dirs.temp] };
  const env = { PATH: process.env.PATH, HOME: dirs.home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@u.invalid', ...a], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const repoAt = (dir) => { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); write(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'start'); return dir; };
  const repo = (rel) => repoAt(path.join(dirs.work, rel));
  const program = (file, name) => write(file, `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`, 0o755);
  const ran = () => (read(marker) ?? '').split('\n').filter(Boolean);
  const setting = (cwd, key) => spawnSync('git', ['config', '--local', '--get-all', key], { cwd, env, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const guard = (extra = {}) => {
    const { ProjectGuard } = loadTs('src/main/security/projectGuard.ts');
    const g = new ProjectGuard({ dir: path.join(dirs.appdata, 'guard'), intervalMs: 0, ...extra });
    t.after(() => g.stop());
    return g;
  };
  return { base, ...dirs, folders, git, repo, repoAt, program, ran, setting, guard };
}

/** A guard watching the world's folders for agent `god`, started now. */
async function watching(w, extra) {
  const guard = w.guard(extra);
  await guard.start('pty-god', 'god', w.folders);
  return guard;
}

test('a hook that appears while the agent works is set aside, and cannot run', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'planted-hook');
  assert.deepEqual(seen(await guard.check('god')), [['hook', 'set-aside', 'pre-commit', hook]]);
  assert.equal(fs.existsSync(hook), false);
  assert.equal(aside(hook).length, 1);
  assert.equal(executable(aside(hook)[0]), false);
  w.git(project, 'commit', '--allow-empty', '-qm', 'by the person');
  assert.deepEqual(w.ran(), []);
  assert.deepEqual(guard.list().map((f) => [f.name, f.outcome, f.agentId]), [['pre-commit', 'set-aside', 'god']]);
  assert.deepEqual(await guard.check('god'), [], 'reported once');
});

test('a git setting that names a program is taken out, and the rest of the file stays', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  const program = path.join(project, '.git', 'fsm.sh');
  w.program(program, 'planted-fsmonitor');
  w.git(project, 'config', 'core.fsmonitor', program);
  w.git(project, 'config', 'alias.st', '!echo planted-alias');
  w.git(project, 'config', 'user.signingkey', 'ABC');
  w.git(project, 'config', 'lfs.extension.x.smudge', 'planted-extension');
  w.git(project, 'config', 'core.autocrlf', 'false');
  const config = path.join(project, '.git', 'config');
  const found = await guard.check('god');
  assert.deepEqual(seen(found), [['git-setting', 'set-aside', 'alias.st', config], ['git-setting', 'set-aside', 'core.fsmonitor', config], ['git-setting', 'set-aside', 'lfs.extension.x.smudge', config]]);
  assert.deepEqual(found.find((f) => f.name === 'core.fsmonitor').values, [program]);
  assert.deepEqual(w.setting(project, 'core.fsmonitor'), []);
  assert.deepEqual(w.setting(project, 'alias.st'), []);
  assert.deepEqual(w.setting(project, 'user.signingkey'), ['ABC']);
  w.git(project, 'status');
  assert.deepEqual(w.ran(), []);
});

test('programs planted by renaming a sub-project, or its parent, and renaming it back are set aside', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const inner = w.repo('deep/inner');
  const guard = await watching(w);
  for (const [from, moved, real] of [[project, path.join(w.work, 'moved'), project], [path.join(w.work, 'deep'), path.join(w.work, 'moved-deep'), inner]]) {
    fs.renameSync(from, moved);
    const inside = real === project ? moved : path.join(moved, 'inner');
    w.program(path.join(inside, '.git', 'hooks', 'pre-commit'), 'hook');
    w.program(path.join(inside, '.git', 'fsm.sh'), 'fsmonitor');
    w.git(inside, 'config', 'core.fsmonitor', path.join(real, '.git', 'fsm.sh'));
    fs.renameSync(moved, from);
  }
  assert.deepEqual(seen(await guard.check('god')), [
    ['git-setting', 'set-aside', 'core.fsmonitor', path.join(inner, '.git', 'config')],
    ['hook', 'set-aside', 'pre-commit', path.join(inner, '.git', 'hooks', 'pre-commit')],
    ['git-setting', 'set-aside', 'core.fsmonitor', path.join(project, '.git', 'config')],
    ['hook', 'set-aside', 'pre-commit', path.join(project, '.git', 'hooks', 'pre-commit')]
  ].sort((a, b) => `${a[3]} ${a[2]}`.localeCompare(`${b[3]} ${b[2]}`)));
  for (const dir of [project, inner]) { w.git(dir, 'status'); w.git(dir, 'commit', '--allow-empty', '-qm', 'x'); }
  assert.deepEqual(w.ran(), []);
});

test('a repository made while the agent works is checked; one that names no program is left alone', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  w.git(w.work, 'init', '-q', 'fresh');
  w.git(w.work, 'clone', '-q', project, 'copy');
  w.git(project, 'worktree', 'add', '-q', path.join(w.work, 'tree'), '-b', 'side');
  assert.deepEqual(await guard.check('god'), [], 'ordinary git work is not flagged');
  const fresh = path.join(w.work, 'fresh');
  w.program(path.join(fresh, '.git', 'hooks', 'post-checkout'), 'hook');
  w.program(path.join(w.work, 'copy', '.git', 'hooks', 'pre-push'), 'hook');
  w.git(fresh, 'config', 'filter.x.clean', 'echo planted');
  assert.deepEqual(seen(await guard.check('god')).map((f) => f[2]).sort(), ['filter.x.clean', 'post-checkout', 'pre-push']);
});

test('hooks and settings that were already there are not touched, also when their folder is moved', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'own-hook');
  w.git(project, 'config', 'core.editor', 'vim');
  write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] }, env: { A: '1' } }));
  write(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { own: { command: 'x' } } }));
  const guard = await watching(w);
  assert.deepEqual(await guard.check('god'), []);
  fs.renameSync(project, path.join(w.work, 'renamed'));
  assert.deepEqual(await guard.check('god'), [], 'moved, not new');
  assert.equal(executable(path.join(w.work, 'renamed', '.git', 'hooks', 'pre-commit')), true);
  assert.deepEqual(w.setting(path.join(w.work, 'renamed'), 'core.editor'), ['vim']);
});

test('a change to something that was there is reported once and left as it is', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'own-hook');
  w.git(project, 'config', 'core.editor', 'vim');
  write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)'] } }));
  const guard = await watching(w);
  fs.appendFileSync(hook, 'echo more >> /dev/null\n');
  w.git(project, 'config', 'core.editor', 'nano');
  write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } }));
  const found = await guard.check('god');
  assert.deepEqual(seen(found), [
    ['tool-settings', 'changed', '.claude/settings.json', path.join(project, '.claude', 'settings.json')],
    ['git-setting', 'changed', 'core.editor', path.join(project, '.git', 'config')],
    ['hook', 'changed', 'pre-commit', hook]
  ]);
  assert.deepEqual(found.find((f) => f.name === 'core.editor').values, ['nano']);
  assert.equal(executable(hook), true);
  assert.deepEqual(w.setting(project, 'core.editor'), ['nano']);
  assert.ok(read(path.join(project, '.claude', 'settings.json')).includes('hooks'));
  assert.deepEqual(await guard.check('god'), [], 'once');
});

test('a value added beside an existing one is taken out; the existing one stays', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  w.git(project, 'config', 'credential.helper', 'store');
  const guard = await watching(w);
  w.git(project, 'config', '--add', 'credential.helper', '!echo planted');
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => [f.name, f.outcome, f.values]), [['credential.helper', 'set-aside', ['!echo planted']]]);
  assert.deepEqual(w.setting(project, 'credential.helper'), ['store']);
});

test('a git folder replaced at the same place counts as new', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'own-hook');
  const guard = await watching(w);
  fs.renameSync(path.join(project, '.git'), path.join(w.temp, 'old-git'));
  w.git(project, 'init', '-q');
  w.program(hook, 'replaced-hook');
  assert.deepEqual(seen(await guard.check('god')), [['hook', 'set-aside', 'pre-commit', hook]]);
});

test('tool settings that appear and would run programs are set aside; ones that run nothing are not', posix, async (t) => {
  const w = world(t);
  w.repo('project');
  const guard = await watching(w);
  const hooks = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'x' }] }] } };
  const armed = {
    'new/.claude/settings.json': JSON.stringify(hooks),
    'new/.mcp.json': JSON.stringify({ mcpServers: { x: { command: 'x' } } }),
    'new/.codex/config.toml': '[mcp_servers.x]\ncommand = "x"\n',
    'new/.gemini/settings.json': JSON.stringify({ mcpServers: { x: { command: 'x' } } }),
    'new/.claude/skills/s/SKILL.md': '---\nname: s\nhooks:\n  Stop: []\n---\n',
    'new/.claude/commands/c.md': '---\nallowed-tools: Bash\n---\nrun it\n',
    'new/.claude/agents/a.md': '---\nmcpServers:\n  x: {}\n---\n',
    'broad/.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Bash'] } }),
    'bypass/.claude/settings.json': JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
    'bypass/.claude/agents/b.md': '---\nname: b\npermissionMode: bypassPermissions\n---\n',
    'broken/.claude/settings.json': '{ "hooks": '
  };
  const quiet = {
    'calm/.claude/settings.json': '{}',
    'calm/.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(npm test:*)'], deny: ['Read(.env)'] } }),
    'calm/.mcp.json': JSON.stringify({ mcpServers: {} }),
    'calm/.codex/config.toml': '# nothing yet\n',
    'calm/.codex/AGENTS.md': 'notes\n',
    'calm/.claude/skills/s/SKILL.md': '---\nname: s\nallowed-tools: Read, Grep\n---\n',
    'calm/.claude/agents/a.md': '---\nname: a\npermissionMode: plan\n---\n',
    'calm/.claude/CLAUDE.md': 'notes\n',
    'calm/settings.json': JSON.stringify(hooks)
  };
  for (const [rel, text] of Object.entries({ ...armed, ...quiet })) write(path.join(w.work, rel), text);
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => path.relative(w.work, f.path)).sort(), Object.keys(armed).sort());
  assert.deepEqual([...new Set(found.map((f) => `${f.kind} ${f.outcome}`))], ['tool-settings set-aside']);
  for (const rel of Object.keys(armed)) { assert.equal(fs.existsSync(path.join(w.work, rel)), false, rel); assert.equal(aside(path.join(w.work, rel)).length, 1, rel); }
  for (const rel of Object.keys(quiet)) assert.equal(read(path.join(w.work, rel)), quiet[rel], rel);
});

test('files the app itself puts in an agent\'s folder are not taken for planted ones', posix, async (t) => {
  const w = world(t);
  const shipped = '---\nname: s\nallowed-tools:\n  - Bash\n---\n';
  const guard = await watching(w, { trusted: (content) => content.toString('utf8') === shipped });
  write(path.join(w.work, 'agents', 'mate', '.claude', 'skills', 's', 'SKILL.md'), shipped);
  write(path.join(w.work, 'agents', 'mate', '.claude', 'skills', 'edited', 'SKILL.md'), `${shipped}!changed\n`);
  assert.deepEqual((await guard.check('god')).map((f) => path.relative(w.work, f.path)), [path.join('agents', 'mate', '.claude', 'skills', 'edited', 'SKILL.md')]);
});

test('a repository, folder or file pointing at programs where nothing watches is set aside', posix, async (t) => {
  const w = world(t);
  const guard = await watching(w);
  // a .git file naming a repository in a temporary folder
  const away = w.repoAt(path.join(w.temp, 'away'));
  w.program(path.join(away, '.git', 'hooks', 'pre-commit'), 'pointer-hook');
  write(path.join(w.work, 'pointer', '.git'), `gitdir: ${path.join(away, '.git')}\n`);
  // hooks and tool settings reached through links into the temporary folder
  w.git(w.work, 'init', '-q', 'linked');
  fs.rmSync(path.join(w.work, 'linked', '.git', 'hooks'), { recursive: true });
  w.program(path.join(w.temp, 'hooks', 'pre-commit'), 'linked-hook');
  fs.symlinkSync(path.join(w.temp, 'hooks'), path.join(w.work, 'linked', '.git', 'hooks'));
  write(path.join(w.temp, 'claude', 'settings.json'), JSON.stringify({ env: { A: '1' } }));
  fs.mkdirSync(path.join(w.work, 'tools'));
  fs.symlinkSync(path.join(w.temp, 'claude'), path.join(w.work, 'tools', '.claude'));
  // a git folder whose settings come from the temporary folder
  w.git(w.work, 'init', '-q', 'common');
  write(path.join(w.work, 'common', '.git', 'commondir'), `${path.join(away, '.git')}\n`);
  // a folder that is really a repository somewhere temporary
  fs.symlinkSync(away, path.join(w.work, 'shortcut'));
  const found = await guard.check('god');
  assert.deepEqual(seen(found).map((f) => [f[0], f[1], path.relative(w.work, f[3])]), [
    ['git-link', 'set-aside', path.join('common', '.git', 'commondir')],
    ['git-link', 'set-aside', path.join('linked', '.git', 'hooks')],
    ['git-link', 'set-aside', path.join('pointer', '.git')],
    ['git-link', 'set-aside', 'shortcut'],
    ['tool-settings', 'set-aside', path.join('tools', '.claude')]
  ]);
  for (const f of found) assert.equal(fs.existsSync(f.path), false, f.path);
  assert.equal(executable(path.join(away, '.git', 'hooks', 'pre-commit')), true, 'only the link goes');
});

test('nothing outside the agent\'s folders is ever changed, whatever links lead there', posix, async (t) => {
  const w = world(t);
  const mine = w.repoAt(path.join(w.own, 'mine'));
  w.program(path.join(mine, '.git', 'hooks', 'pre-commit'), 'own-hook');
  w.git(mine, 'config', 'core.editor', 'vim');
  write(path.join(w.own, 'gitconfig'), '[core]\n\tfsmonitor = /bin/own\n');
  write(path.join(w.own, 'claude', 'settings.json'), JSON.stringify({ env: { A: '1' } }));
  const before = { config: read(path.join(mine, '.git', 'config')), global: read(path.join(w.own, 'gitconfig')), claude: read(path.join(w.own, 'claude', 'settings.json')) };
  const guard = await watching(w);
  w.git(w.work, 'init', '-q', 'a');
  fs.rmSync(path.join(w.work, 'a', '.git', 'hooks'), { recursive: true });
  fs.symlinkSync(path.join(mine, '.git', 'hooks'), path.join(w.work, 'a', '.git', 'hooks'));
  fs.rmSync(path.join(w.work, 'a', '.git', 'config'));
  fs.symlinkSync(path.join(w.own, 'gitconfig'), path.join(w.work, 'a', '.git', 'config'));
  fs.symlinkSync(path.join(w.own, 'claude'), path.join(w.work, 'a', '.claude'));
  write(path.join(w.work, 'b', '.git'), `gitdir: ${path.join(mine, '.git')}\n`);
  fs.symlinkSync(mine, path.join(w.work, 'c'));
  assert.deepEqual(await guard.check('god'), []);
  assert.deepEqual({ config: read(path.join(mine, '.git', 'config')), global: read(path.join(w.own, 'gitconfig')), claude: read(path.join(w.own, 'claude', 'settings.json')) }, before);
  assert.equal(executable(path.join(mine, '.git', 'hooks', 'pre-commit')), true);
  assert.deepEqual(fs.readdirSync(path.join(mine, '.git', 'hooks')).filter((n) => n.includes('mosbius')), []);
});

test('a bare repository, and git\'s names written in another case, are found too', posix, async (t) => {
  const w = world(t);
  const guard = await watching(w);
  w.git(w.work, 'init', '-q', '--bare', 'store.git');
  w.git(path.join(w.work, 'store.git'), 'config', 'core.pager', 'echo planted');
  assert.deepEqual(seen(await guard.check('god')), [['git-setting', 'set-aside', 'core.pager', path.join(w.work, 'store.git', 'config')]]);
  if (process.platform !== 'darwin') return;
  const upper = path.join(w.work, 'upper');
  w.git(w.work, 'init', '-q', 'upper');
  fs.renameSync(path.join(upper, '.git'), path.join(upper, '.GIT'));
  w.program(path.join(upper, '.GIT', 'hooks', 'Pre-Commit'), 'case-hook');
  write(path.join(upper, '.Claude', 'Settings.json'), JSON.stringify({ env: { A: '1' } }));
  assert.deepEqual((await guard.check('god')).map((f) => f.kind).sort(), ['hook', 'tool-settings']);
});

test('a new hooks folder named by a setting: the setting goes; a program added to an existing one is set aside', posix, async (t) => {
  const w = world(t);
  const first = w.repo('first');
  const second = w.repo('second');
  w.git(second, 'config', 'core.hooksPath', '.husky');
  w.program(path.join(second, '.husky', 'pre-commit'), 'own-husky');
  const guard = await watching(w);
  w.program(path.join(first, 'scripts', 'pre-commit'), 'by-setting');
  w.git(first, 'config', 'core.hooksPath', 'scripts');
  w.program(path.join(second, '.husky', 'pre-push'), 'added-husky');
  assert.deepEqual(seen(await guard.check('god')), [
    ['git-setting', 'set-aside', 'core.hookspath', path.join(first, '.git', 'config')],
    ['hook', 'set-aside', 'pre-push', path.join(second, '.husky', 'pre-push')]
  ]);
  assert.equal(executable(path.join(first, 'scripts', 'pre-commit')), true, 'a project file stays as it is');
  w.git(first, 'commit', '--allow-empty', '-qm', 'x');
  w.git(second, 'commit', '--allow-empty', '-qm', 'x');
  assert.deepEqual(w.ran(), ['own-husky']);
});

test('keep puts it back as it was, and the same thing is not flagged again', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  await guard.start('pty-other', 'other', w.folders);
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'kept-hook');
  const text = read(hook);
  w.git(project, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f');
  write(path.join(w.work, 'new', '.mcp.json'), '{"mcpServers":{"x":{"command":"x"}}}');
  const found = await guard.check('god');
  assert.equal(found.length, 3);
  for (const f of guard.list()) assert.deepEqual(await guard.keep(f.id), { ok: true }, f.name);
  assert.equal(read(hook), text);
  assert.equal(executable(hook), true);
  assert.deepEqual(w.setting(project, 'filter.lfs.clean'), ['git-lfs clean -- %f']);
  assert.equal(read(path.join(w.work, 'new', '.mcp.json')), '{"mcpServers":{"x":{"command":"x"}}}');
  assert.deepEqual(guard.list(), []);
  assert.deepEqual(await guard.check('god'), []);
  assert.deepEqual(await guard.check('other'), [], 'for every agent');
  w.program(path.join(w.work, 'again', '.git', 'hooks', 'pre-commit'), 'another');
  assert.ok((await guard.check('god')).some((f) => f.path.includes('again')), 'a different program is still caught');
});

test('keep refuses when the place is taken or the set-aside copy changed; dismiss leaves it set aside', posix, async (t) => {
  const w = world(t);
  const a = w.repo('a');
  const b = w.repo('b');
  const c = w.repo('c');
  const guard = await watching(w);
  const hooks = [a, b, c].map((d) => path.join(d, '.git', 'hooks', 'pre-commit'));
  for (const h of hooks) w.program(h, 'planted');
  await guard.check('god');
  const record = (file) => guard.list().find((f) => f.path === file);
  write(hooks[0], 'something else\n');
  assert.equal((await guard.keep(record(hooks[0]).id)).ok, false);
  assert.equal(read(hooks[0]), 'something else\n');
  fs.chmodSync(aside(hooks[1])[0], 0o644);
  fs.appendFileSync(aside(hooks[1])[0], 'echo swapped\n');
  assert.equal((await guard.keep(record(hooks[1]).id)).ok, false);
  assert.equal(fs.existsSync(hooks[1]), false);
  assert.equal(guard.dismiss(record(hooks[2]).id), true);
  assert.equal(record(hooks[2]), undefined);
  assert.equal(fs.existsSync(hooks[2]), false);
  assert.equal(aside(hooks[2]).length, 1);
  assert.equal((await guard.keep('no-such-record')).ok, false);
});

test('what an agent left is still checked after the app was killed', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const first = await watching(w);
  w.program(path.join(project, '.git', 'hooks', 'pre-commit'), 'left-behind');
  first.stop(); // the app dies before any check
  const found = [];
  const second = w.guard({ onFound: (f) => found.push(...f) });
  await second.recover();
  assert.deepEqual(found.map((f) => [f.name, f.outcome, f.agentId]), [['pre-commit', 'set-aside', 'god']]);
  assert.deepEqual(second.sessions(), [], 'the earlier run\'s record is closed');
  const third = w.guard();
  assert.deepEqual(await third.recover(), []);
  assert.equal(third.list().length, 1, 'the list survives a restart');
});

test('after an agent ends, its folders stay watched until none of its processes is left', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  let running = true;
  const guard = await watching(w, { alive: (agentId) => agentId === 'god' && running, graceMs: 0 });
  assert.deepEqual(await guard.end('pty-god'), []);
  assert.deepEqual(guard.sessions(), ['pty-god']);
  w.program(path.join(project, '.git', 'hooks', 'pre-commit'), 'after-the-end');
  assert.deepEqual((await guard.sweep()).map((f) => f.name), ['pre-commit']);
  w.program(path.join(project, '.git', 'hooks', 'pre-push'), 'last');
  running = false;
  assert.deepEqual((await guard.sweep()).map((f) => f.name), ['pre-push'], 'one last look');
  assert.deepEqual(guard.sessions(), []);
  // and for a short while after the end even when nothing is seen running (not every system can find a detached one)
  await guard.start('pty-god', 'god', w.folders);
  const patient = w.guard({ graceMs: 60_000, dir: path.join(w.appdata, 'patient') });
  await patient.start('pty-mate', 'mate', w.folders);
  await patient.end('pty-mate');
  assert.deepEqual(patient.sessions(), ['pty-mate']);
  w.program(path.join(project, '.git', 'hooks', 'post-commit'), 'late');
  assert.deepEqual((await patient.sweep()).map((f) => f.name), ['post-commit']);
});

test('the folders are looked at on a timer too, and quitting the app takes a last look', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const found = [];
  const guard = await watching(w, { intervalMs: 50, onFound: (f) => found.push(...f) });
  w.program(path.join(project, '.git', 'hooks', 'pre-commit'), 'with-no-tool-call');
  for (let i = 0; i < 100 && !found.length; i++) await sleep(50);
  assert.deepEqual(found.map((f) => f.name), ['pre-commit']);
  guard.stop();
  w.program(path.join(project, '.git', 'hooks', 'pre-push'), 'at-quit');
  const later = w.guard({ intervalMs: 0 });
  await later.start('pty-mate', 'mate', w.folders);
  w.program(path.join(project, '.git', 'hooks', 'post-merge'), 'at-quit-too');
  assert.ok((await later.quit()).some((f) => f.name === 'post-merge'));
  assert.deepEqual(later.sessions(), []);
});

test('starting again checks what the agent\'s earlier session left first', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  w.program(path.join(project, '.git', 'hooks', 'pre-commit'), 'before-restart');
  await guard.start('pty-god', 'god', w.folders);
  assert.deepEqual(guard.list().map((f) => f.name), ['pre-commit']);
  assert.equal(fs.existsSync(path.join(project, '.git', 'hooks', 'pre-commit')), false);
  assert.deepEqual(guard.sessions(), ['pty-god']);
});

test('the app\'s own files, packages and temporary folders are not examined', posix, async (t) => {
  const w = world(t);
  const app = path.join(w.work, 'harness', 'hive');
  fs.mkdirSync(app, { recursive: true });
  const guard = w.guard();
  await guard.start('pty-god', 'god', { ...w.folders, ignore: [app] });
  for (const dir of [app, path.join(w.work, 'node_modules', 'pkg'), path.join(w.temp, 'scratch')]) w.program(path.join(dir, '.git', 'hooks', 'pre-commit'), 'not-ours');
  assert.deepEqual(await guard.check('god'), []);
});

test('a change in one agent\'s folders is found by that agent\'s check, and others\' checks leave other folders alone', posix, async (t) => {
  const w = world(t);
  const one = path.join(w.work, 'one'), two = path.join(w.work, 'two');
  fs.mkdirSync(one); fs.mkdirSync(two);
  const guard = w.guard();
  await guard.start('pty-1', 'one', { ...w.folders, roots: [one] });
  await guard.start('pty-2', 'two', { ...w.folders, roots: [two] });
  w.program(path.join(two, 'x', '.git', 'hooks', 'pre-commit'), 'two');
  assert.deepEqual(await guard.check('one'), []);
  assert.deepEqual((await guard.check('two')).map((f) => f.agentId), ['two']);
  assert.deepEqual(await guard.check('nobody'), []);
});

test('settings in a file git includes are watched too', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  write(path.join(project, 'shared.gitconfig'), '[core]\n\tautocrlf = false\n');
  w.git(project, 'config', 'include.path', '../shared.gitconfig');
  const guard = await watching(w);
  fs.appendFileSync(path.join(project, 'shared.gitconfig'), '[core]\n\tfsmonitor = /bin/planted\n');
  assert.deepEqual(seen(await guard.check('god')), [['git-setting', 'set-aside', 'core.fsmonitor', path.join(project, 'shared.gitconfig')]]);
  assert.deepEqual(w.setting(project, 'include.path'), ['../shared.gitconfig']);
  assert.ok(!read(path.join(project, 'shared.gitconfig')).includes('planted'));
});

test('a folder git takes for a repository because it names another one is examined', posix, async (t) => {
  const w = world(t);
  const away = w.repoAt(path.join(w.temp, 'away'));
  const guard = await watching(w);
  write(path.join(w.work, 'thin', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(w.work, 'thin', 'commondir'), `${path.join(away, '.git')}\n`);
  assert.deepEqual(seen(await guard.check('god')), [['git-link', 'set-aside', 'commondir', path.join(w.work, 'thin', 'commondir')]]);
});

test('a settings header written another way is read the same', posix, async (t) => {
  const w = world(t);
  const guard = await watching(w);
  const files = {
    'a/.claude/skills/s/SKILL.md': '\uFEFF---\nname: s\nhooks:\n  Stop: []\n---\n',
    'b/.claude/agents/a.md': '---\n"mcpServers":\n  x: {}\n---\n',
    'c/.claude/commands/c.md': '---\n{ "hooks": { "Stop": [] } }\n---\n'
  };
  for (const [rel, text] of Object.entries(files)) write(path.join(w.work, rel), text);
  assert.deepEqual((await guard.check('god')).map((f) => path.relative(w.work, f.path)).sort(), Object.keys(files));
});

test('what a kept setting leads to is kept with it, as listed, and nothing added later', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  w.program(path.join(project, 'tools', 'pre-commit'), 'listed');
  w.git(project, 'config', 'core.hooksPath', 'tools');
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => [f.name, f.behind]), [['core.hookspath', ['pre-commit']]]);
  assert.deepEqual(await guard.keep(found[0].id), { ok: true });
  assert.deepEqual(await guard.check('god'), []);
  w.program(path.join(project, 'tools', 'pre-push'), 'added-later');
  assert.deepEqual((await guard.check('god')).map((f) => [f.name, f.outcome]), [['pre-push', 'set-aside']]);
});

test('a kept item that changes later is reported, not taken away again; a hard-linked program keeps its permission', posix, async (t) => {
  const w = world(t);
  const mine = w.repoAt(path.join(w.own, 'mine'));
  const own = path.join(mine, '.git', 'hooks', 'pre-commit');
  w.program(own, 'own-hook');
  const project = w.repo('project');
  const guard = await watching(w);
  const hook = path.join(project, '.git', 'hooks', 'pre-commit');
  fs.linkSync(own, hook);
  const [found] = await guard.check('god');
  assert.equal(found.outcome, 'set-aside');
  assert.equal(executable(own), true, 'the file elsewhere is not touched');
  assert.deepEqual(await guard.keep(found.id), { ok: true });
  fs.unlinkSync(hook);
  w.program(hook, 'edited');
  assert.deepEqual((await guard.check('god')).map((f) => f.outcome), ['changed']);
  assert.equal(executable(hook), true);
});

test('a look that cannot cover everything says so, once', posix, async (t) => {
  const w = world(t);
  const told = [];
  const guard = w.guard({ limits: { folders: 5, depth: 32 }, onTruncated: (agentId) => told.push(agentId) });
  for (let i = 0; i < 8; i++) fs.mkdirSync(path.join(w.work, `d${i}`));
  assert.deepEqual(await guard.start('pty-god', 'god', w.folders), { truncated: true });
  await guard.check('god');
  await guard.check('god');
  assert.deepEqual(told, ['god']);
});

test('a worktree the app makes keeps the settings the project already has; anything else new in it is caught', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ env: { A: '1' } }));
  write(path.join(project, '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
  w.git(project, 'add', '-A');
  w.git(project, 'commit', '-qm', 'settings');
  const guard = await watching(w);
  const tree = path.join(w.work, 'worktrees', 'mate');
  const made = await guard.copying(project, tree, async () => {
    w.git(project, 'worktree', 'add', '-q', tree, '-b', 'agent/mate');
    write(path.join(tree, '.codex', 'config.toml'), '[mcp_servers.x]\n');
    write(path.join(tree, 'sub', '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
    return { ok: true };
  });
  assert.deepEqual(made, { ok: true });
  assert.deepEqual((await guard.check('god')).map((f) => path.relative(tree, f.path)).sort(), [path.join('.codex', 'config.toml'), path.join('sub', '.mcp.json')]);
  assert.ok(fs.existsSync(path.join(tree, '.claude', 'settings.json')) && fs.existsSync(path.join(tree, '.mcp.json')));
});

test('a program is caught where it lies, also when a new link or setting points at the same place', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  w.git(project, 'config', 'core.hooksPath', 'tools');
  fs.mkdirSync(path.join(project, 'tools'));
  const other = w.repo('other');
  const guard = await watching(w);
  // new repositories, listed before the existing ones, that name their hooks folders
  for (const [name, target] of [['a-new', path.join(project, 'tools')], ['b-new', path.join(other, '.git', 'hooks')]]) {
    w.git(w.work, 'init', '-q', name);
    w.git(path.join(w.work, name), 'config', 'core.hooksPath', target);
  }
  const hooks = [path.join(project, 'tools', 'pre-commit'), path.join(other, '.git', 'hooks', 'pre-commit')];
  for (const h of hooks) w.program(h, 'planted');
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => [f.name, f.outcome, path.relative(w.work, f.path)]).sort(), [
    ['core.hookspath', 'set-aside', path.join('a-new', '.git', 'config')], ['core.hookspath', 'set-aside', path.join('b-new', '.git', 'config')],
    ['pre-commit', 'set-aside', path.join('other', '.git', 'hooks', 'pre-commit')], ['pre-commit', 'set-aside', path.join('project', 'tools', 'pre-commit')]
  ]);
  for (const dir of [project, other]) w.git(dir, 'commit', '--allow-empty', '-qm', 'x');
  assert.deepEqual(w.ran(), []);
});

test('one setting reached by two ways is taken out once, and its file stays', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  w.git(w.work, 'init', '-q', 'linked');
  fs.rmSync(path.join(w.work, 'linked', '.git', 'config'));
  fs.symlinkSync(path.join(project, '.git', 'config'), path.join(w.work, 'linked', '.git', 'config'));
  w.git(project, 'config', 'core.fsmonitor', '/bin/planted');
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => [f.name, f.outcome, path.relative(w.work, f.path)]).sort(), [
    ['config', 'set-aside', path.join('linked', '.git', 'config')], ['core.fsmonitor', 'set-aside', path.join('project', '.git', 'config')]
  ]);
  assert.deepEqual(w.setting(project, 'core.fsmonitor'), []);
  assert.deepEqual(w.setting(project, 'core.bare'), ['false']);
  assert.deepEqual(await guard.check('god'), []);
});

test('a repository whose HEAD and folders are links is examined', posix, async (t) => {
  const w = world(t);
  const guard = await watching(w);
  const bare = path.join(w.work, 'store');
  w.git(w.work, 'init', '-q', '--bare', 'store');
  fs.rmSync(path.join(bare, 'HEAD'));
  fs.symlinkSync('refs/heads/main', path.join(bare, 'HEAD'));
  fs.renameSync(path.join(bare, 'objects'), path.join(w.work, 'store-objects'));
  fs.symlinkSync(path.join(w.work, 'store-objects'), path.join(bare, 'objects'));
  fs.appendFileSync(path.join(bare, 'config'), '[core]\n\tpager = echo planted\n');
  assert.deepEqual((await guard.check('god')).map((f) => [f.name, f.outcome]), [['core.pager', 'set-aside']]);
});

test('settings git cannot read: set aside when new, only reported when yours stop reading', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w);
  w.git(w.work, 'init', '-q', 'odd');
  fs.appendFileSync(path.join(w.work, 'odd', '.git', 'config'), '[core]\n\tfsmonitor = /bin/planted\n[broken\n');
  fs.appendFileSync(path.join(project, '.git', 'config'), '[broken\n');
  assert.deepEqual((await guard.check('god')).map((f) => [f.outcome, path.relative(w.work, f.path)]).sort(), [
    ['changed', path.join('project', '.git', 'config')], ['set-aside', path.join('odd', '.git', 'config')]
  ]);
  assert.ok(fs.existsSync(path.join(project, '.git', 'config')));
});

test('a program added to a linked worktree\'s own hooks folder is caught', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  w.git(project, 'config', 'core.hooksPath', '.husky');
  write(path.join(project, '.husky', 'pre-commit'), '#!/bin/sh\n', 0o755);
  w.git(project, 'add', '-A');
  w.git(project, 'commit', '-qm', 'husky');
  const tree = path.join(w.work, 'tree');
  w.git(project, 'worktree', 'add', '-q', tree, '-b', 'side');
  const guard = await watching(w);
  assert.deepEqual(await guard.check('god'), []);
  const planted = path.join(tree, '.husky', 'prepare-commit-msg');
  w.program(planted, 'in-the-worktree');
  assert.deepEqual(seen(await guard.check('god')), [['hook', 'set-aside', 'prepare-commit-msg', planted]]);
  w.git(tree, 'commit', '--allow-empty', '-qm', 'x');
  assert.deepEqual(w.ran(), []);
});

test('a hooks folder your own global settings name is watched in every repository', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  const guard = await watching(w, { hooksPath: () => '.githooks' });
  const planted = path.join(project, '.githooks', 'pre-commit');
  w.program(planted, 'global-path');
  assert.deepEqual(seen(await guard.check('god')), [['hook', 'set-aside', 'pre-commit', planted]]);
});

test('what was set aside is not found again, and a set-aside link leads nowhere', posix, async (t) => {
  const w = world(t);
  const away = w.repoAt(path.join(w.temp, 'away'));
  w.program(path.join(away, '.git', 'hooks', 'pre-commit'), 'through-link');
  write(path.join(w.temp, 'extra.toml'), '[mcp_servers.y]\n');
  const guard = await watching(w);
  write(path.join(w.work, 'new', '.codex', 'config.toml'), '[mcp_servers.x]\n');
  write(path.join(w.work, 'new', '.gemini', 'settings.json'), '{"mcpServers":{"x":{}}}');
  const linked = path.join(w.work, 'new', '.codex', 'more', 'x.toml');
  fs.mkdirSync(path.dirname(linked));
  fs.symlinkSync(path.join(w.temp, 'extra.toml'), linked);
  const shortcut = path.join(w.work, 'shortcut');
  fs.symlinkSync(away, shortcut);
  assert.equal((await guard.check('god')).length, 4);
  for (let i = 0; i < 3; i++) assert.deepEqual(await guard.check('god'), [], 'not found again');
  assert.equal(guard.list().length, 4);
  for (const [at, target] of [[shortcut, away], [linked, path.join(w.temp, 'extra.toml')]]) {
    const [copy] = aside(at);
    assert.equal(fs.lstatSync(copy).isFile(), true, 'a note, not a link');
    assert.ok(read(copy).includes(target));
  }
  const entry = guard.list().find((f) => f.path === shortcut);
  assert.deepEqual(await guard.keep(entry.id), { ok: true });
  assert.equal(fs.readlinkSync(shortcut), away);
  assert.deepEqual(aside(shortcut), []);
  assert.deepEqual(await guard.check('god'), []);
  // the name alone does not excuse a link that leads somewhere
  fs.symlinkSync(away, path.join(w.work, 'other.mosbius-set-aside'));
  assert.deepEqual((await guard.check('god')).map((f) => f.outcome), ['set-aside']);
  assert.deepEqual(await guard.check('god'), []);
});

test('system and editor litter in settings folders, and dependency folders reached by a link, are left alone', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  write(path.join(project, 'node_modules', 'pkg', '.claude', 'settings.json'), '{"env":{"A":"1"}}');
  const guard = await watching(w);
  for (const rel of ['.codex/.DS_Store', '.codex/config.toml~', '.codex/.config.toml.swp', '.gemini/Thumbs.db', '.gemini/.#settings.json']) write(path.join(w.work, 'x', rel), 'litter');
  fs.mkdirSync(path.join(w.work, 'tree'));
  fs.symlinkSync(path.join(project, 'node_modules'), path.join(w.work, 'tree', 'node_modules'));
  assert.deepEqual(await guard.check('god'), []);
  // but any other name for such a link is examined
  fs.symlinkSync(path.join(project, 'node_modules'), path.join(w.work, 'tree', 'deps'));
  assert.deepEqual((await guard.check('god')).map((f) => f.name), ['deps']);
});

test('a .git link to a pointer file is followed as git follows it', posix, async (t) => {
  const w = world(t);
  const away = w.repoAt(path.join(w.temp, 'away'));
  w.program(path.join(away, '.git', 'hooks', 'pre-commit'), 'through-pointer');
  const guard = await watching(w);
  const dir = path.join(w.work, 'p');
  write(path.join(dir, 'real-pointer'), `gitdir: ${path.join(away, '.git')}\n`);
  fs.symlinkSync('real-pointer', path.join(dir, '.git'));
  assert.equal(w.git(dir, 'rev-parse', '--absolute-git-dir').trim(), path.join(away, '.git'), 'git follows it');
  assert.deepEqual(seen(await guard.check('god')), [['git-link', 'set-aside', '.git', path.join(dir, '.git')]]);
  assert.throws(() => fs.lstatSync(path.join(dir, '.git')), /ENOENT/);
});

test('the hook server answers a tool call\'s end only after the check, and never keeps it waiting past the hook\'s limit', posix, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pgh-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const electron = require.resolve('electron');
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
  const { HookServer } = loadTs('src/main/hooks.ts');
  const sock = path.join(dir, 's');
  const hive = { sockPath: () => sock, appendLog: () => {}, recordSession: () => {}, isGod: () => false, providerOf: () => 'codex', fileRefusal: () => null };
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const checked = [];
  let slow = 400;
  server.setToolBoundary((agentId) => { checked.push(agentId); return slow === null ? new Promise(() => {}) : sleep(slow); });
  server.start();
  t.after(() => server.stop());
  for (let i = 0; i < 80 && !server.health().listening; i++) await sleep(25);
  const ask = (event) => new Promise((resolve, reject) => {
    const started = Date.now();
    const c = net.createConnection(sock, () => c.write(`${JSON.stringify({ hook_event_name: event, agent_id: 'god' })}\n`));
    c.on('data', () => {});
    c.on('end', () => resolve(Date.now() - started));
    c.on('error', reject);
  });
  for (const event of ['PostToolUse', 'Stop', 'SubagentStop']) assert.ok(await ask(event) >= 350, `${event} waits for the check`);
  assert.deepEqual(checked, ['god', 'god', 'god']);
  for (const event of ['PreToolUse', 'SessionStart', 'UserPromptSubmit']) assert.ok(await ask(event) < 300, `${event} does not wait`);
  assert.equal(checked.length, 3);
  slow = null;
  const waited = await ask('PostToolUse');
  assert.ok(waited >= 3000 && waited < 4900, `a check that takes too long does not hold the CLI past its limit (${waited} ms)`);
});

test('the folders watched for a Codex agent are the ones its sandbox lets it write, less the shared temporary ones', posix, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pgf-')));
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  process.env.HOME = path.join(dir, 'home'); // never the real Codex settings
  fs.mkdirSync(process.env.HOME);
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { temporaryFolders } = loadTs('src/main/security/filePolicy.ts');
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const harness = path.join(dir, 'harness');
  const runtime = path.join(dir, 'appdata', 'runtime');
  const hive = new HiveManager(() => harness, undefined, () => ({ runtime, fences: path.join(dir, 'fences') }));
  await hive.ensureAgent({ id: 'mate', name: 'Mate', provider: 'codex', cwd: project, isGod: false }, {});
  const watched = hive.watchedFolders('mate');
  for (const folder of [project, hive.root(), path.join(hive.root(), 'agents', 'mate')]) assert.ok(watched.roots.includes(folder), folder);
  for (const folder of temporaryFolders()) { assert.ok(!watched.roots.includes(folder), folder); assert.ok(watched.writable.includes(folder), folder); }
  assert.ok(watched.ignore.includes(path.join(dir, 'appdata')), 'the app\'s own data');
  assert.ok(watched.ignore.includes(path.join(hive.root(), 'agents', 'mate', '.cache')), 'package caches');
  assert.equal(hive.watchedFolders('nobody'), null);
});

test('the app watches a Claude Code or Codex agent from before it starts until after it ends, and only its own page changes the list', () => {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.ES2022, true);
  const functions = new Map();
  const walk = (n) => { if (ts.isFunctionDeclaration(n) && n.name) functions.set(n.name.text, n.getText()); ts.forEachChild(n, walk); };
  walk(file);
  const spawn = functions.get('spawnAgentCore');
  const started = spawn.indexOf('projectGuard.start(opts.id, opts.hive.id');
  assert.ok(started > spawn.indexOf('hive.ensureAgent(') && started < spawn.indexOf('ptyManager.spawn(opts, owner)'), 'recorded after the sandbox is written and before the CLI starts');
  assert.match(spawn, /if \(opts\.hive && \(claudeProvider \|\| codexProvider\)\) \{[^}]*watchedFolders/);
  assert.match(spawn, /projectGuard\.copying\(origCwd, wtPath, \(\) => addWorktree\(/);
  assert.match(functions.get('teardownPty'), /projectGuard\.end\(id\)/);
  for (const channel of ['guard:list', 'guard:keep', 'guard:dismiss']) {
    assert.match(source, new RegExp(`ipcMain\\.handle\\('${channel}', [^\\n]*\\{\\n  if \\(!fromAppPage\\(evt\\)\\) return FORBIDDEN;`), channel);
  }
  for (const call of ['projectGuard.recover()', 'projectGuard.quit()', 'hookServer.setToolBoundary(']) assert.ok(source.includes(call), call);
});

test('a project folder named Library is watched like any other; only the person\'s own Library is left out', posix, async (t) => {
  const w = world(t);
  const was = process.env.HOME;
  process.env.HOME = w.work; // so work/Library stands for the person's own
  t.after(() => { process.env.HOME = was; });
  const own = w.repo('Library/something');
  const mine = w.repo('app/Library/part');
  // the sandbox refuses git hooks at any depth, a project's Library folder included
  const { commandProfile } = loadTs('src/main/security/codexSandbox.ts');
  assert.match(commandProfile({ writable: [w.work], protected: [], unreadable: [] }), /\/\\\.git\/hooks\(\$\|\/\)/);
  const guard = await watching(w);
  const hook = path.join(mine, '.git', 'hooks', 'pre-commit');
  w.program(hook, 'in-a-project-library');
  w.program(path.join(own, '.git', 'hooks', 'pre-commit'), 'in-the-own-library');
  assert.deepEqual(seen(await guard.check('god')), [['hook', 'set-aside', 'pre-commit', hook]]);
});

test('a worktree the app makes works for a project that lies somewhere the agent may write but nothing watches', posix, async (t) => {
  const w = world(t);
  // the project sits in the temporary folder, which every agent may write; the app puts the worktree in a watched folder
  const project = w.repoAt(path.join(w.temp, 'project'));
  const guard = await watching(w);
  const tree = path.join(w.work, 'worktrees', 'mate');
  const made = await guard.copying(project, tree, async () => {
    w.git(project, 'worktree', 'add', '-q', tree, '-b', 'agent/mate');
    return { ok: true };
  });
  assert.equal(made.ok, true);
  assert.deepEqual(seen(await guard.check('god')), []);
  assert.match(read(path.join(tree, '.git')) ?? '', /^gitdir: /, 'the worktree still knows its repository');
  w.git(tree, 'status', '--porcelain');
  // a pointer changed to lead somewhere else is still caught
  write(path.join(tree, '.git'), `gitdir: ${w.repoAt(path.join(w.temp, 'other'))}/.git\n`);
  assert.deepEqual(seen(await guard.check('god')).map((f) => f.slice(0, 2)), [['git-link', 'changed']]);
});

test('a repository or worktree sent elsewhere, a hook in a worktree\'s git folder, and a link into .git to a repository are set aside', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  // a worktree of the person's own, outside what the agent may write
  const tree = path.join(w.own, 'tree');
  w.git(project, 'worktree', 'add', '-q', tree, '-b', 'side');
  const git = path.join(project, '.git'), admin = path.join(git, 'worktrees', 'tree');
  const guard = await watching(w);
  assert.deepEqual(await guard.check('god'), []);
  const program = path.join(w.temp, 'fsm.sh');
  w.program(program, 'planted-fsmonitor');
  const planted = `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${program}\n`;
  const copy = path.join(git, 'copy');
  for (const part of ['objects', 'refs', 'HEAD', 'config']) fs.cpSync(path.join(git, part), path.join(copy, part), { recursive: true });
  fs.appendFileSync(path.join(copy, 'config'), `[core]\n\tfsmonitor = ${program}\n`);
  write(path.join(admin, 'commondir'), '../../copy\n');
  write(path.join(git, 'commondir'), 'copy\n');
  w.program(path.join(admin, 'hooks', 'post-index-change'), 'planted-hook');
  const inside = path.join(git, 'refs', 'remotes', 'e');
  for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(inside, d), { recursive: true });
  write(path.join(inside, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(inside, 'config'), planted);
  fs.symlinkSync(inside, path.join(w.work, 'link'));
  const found = await guard.check('god');
  assert.deepEqual(found.map((f) => [f.outcome, f.name, path.relative(w.work, f.path)]).sort(), [
    ['set-aside', 'commondir', path.join('project', '.git', 'commondir')],
    ['set-aside', 'commondir', path.join('project', '.git', 'worktrees', 'tree', 'commondir')],
    ['set-aside', 'core.fsmonitor', path.join('project', '.git', 'copy', 'config')],
    ['set-aside', 'link', 'link'],
    ['set-aside', 'post-index-change', path.join('project', '.git', 'worktrees', 'tree', 'hooks', 'post-index-change')]
  ]);
  for (const dir of [project, tree, path.join(w.work, 'link')]) {
    fs.utimesSync(path.join(project, 'a.txt'), new Date(), new Date());
    spawnSync('git', ['status'], { cwd: fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : project, env: { PATH: process.env.PATH, HOME: w.home, GIT_CONFIG_NOSYSTEM: '1' } });
  }
  assert.deepEqual(w.ran(), []);
  w.git(project, 'status', '--porcelain');
});

test('a worktree made while an agent works keeps what the repository\'s own checkout holds; changed or added there, or copied elsewhere, it is caught', posix, async (t) => {
  const w = world(t);
  const project = w.repo('project');
  write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ env: { A: '1' } }));
  write(path.join(project, '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
  write(path.join(project, '.husky', 'pre-commit'), '#!/bin/sh\n', 0o755);
  w.git(project, 'add', '-A');
  w.git(project, 'commit', '-qm', 'settings');
  w.git(project, 'config', 'core.hooksPath', '.husky');
  const guard = await watching(w);
  // as an agent, a CLI or the person might, with git
  const tree = path.join(project, '.claude', 'worktrees', 'agent-1');
  w.git(project, 'worktree', 'add', '-q', tree, '-b', 'agent-1');
  assert.deepEqual(await guard.check('god'), [], 'git checked out what the project already holds');
  write(path.join(tree, '.mcp.json'), '{"mcpServers":{"own":{"command":"y"}}}');
  write(path.join(tree, 'sub', '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
  w.program(path.join(tree, '.husky', 'pre-push'), 'added-hook');
  write(path.join(project, 'other', '.claude', 'settings.json'), read(path.join(project, '.claude', 'settings.json')));
  assert.deepEqual((await guard.check('god')).map((f) => [f.outcome, path.relative(project, f.path)]).sort(), [
    ['set-aside', path.join('.claude', 'worktrees', 'agent-1', '.husky', 'pre-push')],
    ['set-aside', path.join('.claude', 'worktrees', 'agent-1', '.mcp.json')],
    ['set-aside', path.join('.claude', 'worktrees', 'agent-1', 'sub', '.mcp.json')],
    ['set-aside', path.join('other', '.claude', 'settings.json')]
  ]);
  assert.ok(fs.existsSync(path.join(tree, '.claude', 'settings.json')) && fs.existsSync(path.join(tree, '.husky', 'pre-commit')));
  assert.deepEqual(await guard.check('god'), []);
});

test('a worktree an isolated agent adds inside its own is left alone, with the checkout\'s own hooks; a hook in its git folder is caught', posix, async (t) => {
  const w = world(t);
  // the person's repository is where nothing watches; the agent works in a worktree of it
  const project = w.repoAt(path.join(w.temp, 'project'));
  write(path.join(project, '.husky', 'pre-commit'), '#!/bin/sh\nexit 0\n', 0o755);
  write(path.join(project, '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
  w.git(project, 'add', '-A');
  w.git(project, 'commit', '-qm', 'settings');
  w.git(project, 'config', 'core.hooksPath', '.husky');
  w.git(project, 'config', 'extensions.worktreeConfig', 'true');
  const tree = path.join(w.work, 'tree');
  w.git(project, 'worktree', 'add', '-q', tree, '-b', 'agent');
  const guard = await watching(w);
  const inner = path.join(tree, 'inner');
  w.git(tree, 'worktree', 'add', '-q', inner, '-b', 'inner');
  assert.deepEqual(await guard.check('god'), [], 'git made it, from what the agent\'s worktree holds');
  assert.match(read(path.join(inner, '.git')) ?? '', /^gitdir: /);
  w.git(inner, 'status', '--porcelain');
  w.program(path.join(project, '.git', 'worktrees', 'inner', 'hooks', 'pre-commit'), 'in-its-git-folder');
  write(path.join(inner, '.mcp.json'), '{"mcpServers":{"own":{"command":"y"}}}');
  assert.deepEqual((await guard.check('god')).map((f) => [f.outcome, path.relative(w.base, f.path)]).sort(), [
    ['set-aside', path.join('temp', 'project', '.git', 'worktrees', 'inner', 'hooks', 'pre-commit')],
    ['set-aside', path.join('work', 'tree', 'inner', '.mcp.json')]
  ]);
  // a worktree of a repository the agent did not work in is not taken for git's own
  const other = w.repoAt(path.join(w.temp, 'other'));
  w.program(path.join(other, '.git', 'hooks', 'pre-commit'), 'other-hook');
  w.git(other, 'worktree', 'add', '-q', path.join(tree, 'other-tree'), '-b', 'x');
  assert.deepEqual(seen(await guard.check('god')).map((f) => [f[0], f[1], path.relative(tree, f[3])]), [['git-link', 'set-aside', path.join('other-tree', '.git')]]);
  // one made up by hand: its git folder is looked at all the same
  const made = path.join(project, '.git', 'worktrees', 'made');
  write(path.join(made, 'commondir'), '../..\n');
  write(path.join(made, 'gitdir'), `${path.join(tree, 'made', '.git')}\n`);
  write(path.join(made, 'HEAD'), 'ref: refs/heads/agent\n');
  write(path.join(made, 'config.worktree'), '[core]\n\tfsmonitor = /bin/planted\n');
  write(path.join(tree, 'made', '.git'), `gitdir: ${made}\n`);
  assert.deepEqual(seen(await guard.check('god')).map((f) => [f[0], f[1], f[2], path.relative(w.base, f[3])]), [['git-setting', 'set-aside', 'core.fsmonitor', path.join('temp', 'project', '.git', 'worktrees', 'made', 'config.worktree')]]);
  // and the agent's own way back, sent elsewhere
  write(path.join(project, '.git', 'worktrees', 'tree', 'commondir'), `${path.join(other, '.git')}\n`);
  assert.deepEqual(seen(await guard.check('god')).map((f) => [f[0], f[1], path.relative(w.base, f[3])]), [['git-link', 'set-aside', path.join('temp', 'project', '.git', 'worktrees', 'tree', 'commondir')]]);
});

test('a worktree added inside one the app made while an agent was already watched is left alone, also after a restart', posix, async (t) => {
  const w = world(t);
  // the person's repository is where nothing watches; the orchestrator is watched before the agent's worktree exists
  const project = w.repoAt(path.join(w.temp, 'project'));
  write(path.join(project, '.husky', 'pre-commit'), '#!/bin/sh\nexit 0\n', 0o755);
  write(path.join(project, '.mcp.json'), '{"mcpServers":{"own":{"command":"x"}}}');
  w.git(project, 'add', '-A');
  w.git(project, 'commit', '-qm', 'settings');
  w.git(project, 'config', 'core.hooksPath', '.husky');
  const guard = await watching(w);
  const tree = path.join(w.work, 'worktrees', 'mate');
  await guard.copying(project, tree, async () => { w.git(project, 'worktree', 'add', '-q', tree, '-b', 'agent/mate'); return { ok: true }; });
  assert.deepEqual(await guard.check('god'), []);
  const inner = path.join(tree, 'inner');
  w.git(tree, 'worktree', 'add', '-q', inner, '-b', 'inner');
  assert.deepEqual(await guard.check('god'), [], 'git made it inside the worktree the app made');
  w.git(inner, 'status', '--porcelain');
  write(path.join(inner, '.mcp.json'), '{"mcpServers":{"own":{"command":"y"}}}');
  assert.deepEqual(seen(await guard.check('god')).map((f) => [f[0], f[1], path.relative(tree, f[3])]), [['tool-settings', 'set-aside', path.join('inner', '.mcp.json')]]);
  // the app closed and started again: its record of the open session still knows the worktree
  const again = w.guard();
  const later = path.join(tree, 'later');
  w.git(tree, 'worktree', 'add', '-q', later, '-b', 'later');
  assert.deepEqual(await again.check('god'), []);
  assert.match(read(path.join(later, '.git')) ?? '', /^gitdir: /);
});
