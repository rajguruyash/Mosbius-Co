'use strict';

/**
 * Agents cannot reach what enforces the rules on them, and every way of writing a file obeys the same policy.
 *
 * The app's hook scripts, connection file and agent settings live in the app's own data folder; the sandbox cannot be
 * skipped; file tools are checked by the app against the same writable folders and protected paths as the shell; a
 * repository cannot configure programs that run outside the sandbox; nothing an agent writes is typed into another
 * agent's terminal as keystrokes, or names a file outside where it belongs.
 */
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { ControlRegistry } = loadTs('src/main/control.ts');

const POSIX = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inside = (child, parent) => !path.relative(parent, child).startsWith('..') && !path.isAbsolute(path.relative(parent, child));

/** An orchestrator whose working folder is the harness folder (as the app starts it) and a teammate in a project. */
async function floor(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pb-')));
  const real = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const userHome = path.join(base, 'user');
  fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(userHome, '.codex', 'config.toml'), 'model = "gpt-5"\nsandbox_mode = "danger-full-access"\n\n[projects."/somewhere"]\ntrust_level = "trusted"\n');
  process.env.HOME = process.env.USERPROFILE = userHome;
  const harness = path.join(base, 'harness');
  const project = path.join(base, 'project');
  const appData = path.join(base, 'appdata');
  const security = { runtime: path.join(appData, 'runtime'), fences: path.join(base, 'appdata fences') };
  fs.mkdirSync(harness); fs.mkdirSync(project); fs.mkdirSync(appData);
  const hive = new HiveManager(() => harness, undefined, () => security);
  const god = await hive.ensureAgent({ id: 'god', name: 'Ted', provider: 'claude', cwd: harness, isGod: true }, { denyReadPaths: [path.join(appData, 'secrets.json')] });
  const mate = await hive.ensureAgent({ id: 'mate', name: 'Lily', provider: 'claude', cwd: project }, { denyReadPaths: [path.join(appData, 'secrets.json')] });
  const codex = await hive.ensureAgent({ id: 'cx', name: 'Robin', provider: 'codex', cwd: project }, { denyReadPaths: [path.join(appData, 'secrets.json')] });
  t.after(() => {
    process.env.HOME = real.HOME; process.env.USERPROFILE = real.USERPROFILE;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const settings = (inj) => JSON.parse(fs.readFileSync(inj.args[inj.args.indexOf('--settings') + 1], 'utf8'));
  return { base, userHome, harness, project, appData, security, hive, god, mate, codex, settings };
}

test('what enforces the rules is kept in the app\'s data folder, outside the harness folder', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const s = f.settings(f.god);
  const hookCommand = s.hooks.PreToolUse[0].hooks[0].command;
  const hookPaths = [...hookCommand.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(hookPaths.length >= 2, hookCommand);
  for (const p of [...hookPaths, f.god.env.HIVE_SOCK, f.god.args[f.god.args.indexOf('--settings') + 1], f.codex.env.CODEX_HOME]) {
    assert.ok(inside(p, f.security.runtime), `${p} is under the app's runtime folder`);
  }
  assert.ok(Buffer.byteLength(f.god.env.HIVE_SOCK) <= 103, `a connection path of ${Buffer.byteLength(f.god.env.HIVE_SOCK)} bytes fits`);
  assert.equal(fs.existsSync(path.join(f.hive.root(), 'bin')), false, 'no scripts are left in the hive');
});

test('scripts and a Codex home from an earlier version are moved out of the hive, keeping its sessions', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const old = path.join(f.hive.root(), 'agents', 'old', '.codex');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'history.jsonl'), '{"kept":true}\n');
  fs.mkdirSync(path.join(f.hive.root(), 'bin'), { recursive: true });
  fs.writeFileSync(path.join(f.hive.root(), 'bin', 'cth-hook.cjs'), '// old\n');
  fs.writeFileSync(path.join(f.hive.root(), 'hooks.sock'), '');
  const injected = await f.hive.ensureAgent({ id: 'old', name: 'Barney', provider: 'codex', cwd: f.project });
  assert.equal(fs.readFileSync(path.join(injected.env.CODEX_HOME, 'history.jsonl'), 'utf8'), '{"kept":true}\n');
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(f.hive.root(), 'bin', 'cth-hook.cjs')), false);
  assert.equal(fs.existsSync(path.join(f.hive.root(), 'hooks.sock')), false);
});

test('Claude agents cannot skip the sandbox, and it refuses writes to everything that enforces the rules', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const root = f.hive.root();
  for (const inj of [f.god, f.mate]) {
    const s = f.settings(inj);
    assert.equal(s.sandbox.enabled, true);
    assert.equal(s.sandbox.allowUnsandboxedCommands, false, 'a command cannot ask to run outside the sandbox');
    assert.equal(s.sandbox.network.allowLocalBinding, true, 'local servers still work inside it');
    const denied = s.sandbox.filesystem.denyWrite;
    for (const p of [f.appData, path.join(root, 'bin'), path.join(root, '.git'), path.join(root, 'registry.json'), path.join(root, 'fleet.json'), path.join(root, 'log.jsonl'), path.join(root, 'cost-ledger.jsonl'), path.join(root, 'PROTOCOL.md'), path.join(f.harness, 'roster.json'), path.join(f.harness, 'roster-backups'), path.join(f.userHome, '.claude', 'settings.json'), path.join(f.userHome, '.claude', 'hooks'), path.join(f.userHome, '.claude.json'), path.join(f.userHome, '.codex'), path.join(f.userHome, '.zshrc')]) {
      assert.ok(denied.includes(p), `shell: writes to ${p} refused`);
      assert.ok(s.permissions.deny.includes(`Edit(/${p})`) && s.permissions.deny.includes(`Edit(/${p}/**)`), `file tools: writes to ${p} refused`);
    }
  }
});

/** What the agent's commands could do, run under the sandbox the app gives its Codex (security/codexLaunch.ts). */
function commands(f, agent, script, cwd = f.project) {
  const input = f.hive.codexSandboxInput(agent);
  const { commandProfile } = loadTs('src/main/security/codexSandbox.ts');
  const file = path.join(f.base, `${agent}.sb`);
  fs.writeFileSync(file, commandProfile({ writable: input.writable, protected: input.protected, unreadable: input.unreadable, fence: input.fence }));
  return spawnSync('/usr/bin/sandbox-exec', ['-f', file, '/bin/sh', '-c', script], { cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.userHome } });
}

test('Codex runs in the app\'s sandbox with the same refusals, and a repository cannot configure it', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = await floor(t);
  const posture = loadTs('src/shared/agentPosture.ts');
  const { args } = posture.finalizeAgentArgs({ provider: 'codex', args: [...f.codex.args.slice(0, -1), '-s', 'workspace-write', '--add-dir', '/tmp/x'], autoMode: true, platform: 'darwin', codex: f.hive.codexOverrides('cx') });
  const joined = args.join(' ');
  assert.equal(/(^| )-s |--sandbox|--add-dir|danger-full-access|default_permissions/.test(joined), false, joined);
  assert.ok(joined.includes('-a never'));
  assert.ok(joined.includes(`projects.${JSON.stringify(f.project)}.trust_level="untrusted"`), 'project settings are not loaded');
  f.hive.writeCodexSandboxHome(f.codex.env.CODEX_HOME, { environmentsToml: 'default = "mosbius"\ninclude_local = false\n', hookCommand: (ev) => `mosbius-hook ${ev}` }, f.project);
  const config = fs.readFileSync(path.join(f.codex.env.CODEX_HOME, 'config.toml'), 'utf8');
  assert.ok(config.includes(`[projects.${JSON.stringify(f.project)}]\ntrust_level = "untrusted"`), config);
  assert.match(config, /command = "mosbius-hook PreToolUse"/);
  assert.doesNotMatch(config, /sandbox_mode|danger-full-access|\|\| exit 2/);
  assert.match(fs.readFileSync(path.join(f.codex.env.CODEX_HOME, 'environments.toml'), 'utf8'), /include_local = false/);
  fs.writeFileSync(path.join(f.appData, 'secrets.json'), 'SECRET');
  const r = commands(f, 'cx', `cat '${path.join(f.appData, 'secrets.json')}'; echo x > '${path.join(f.appData, 'planted')}'; cat '${path.join(f.codex.env.CODEX_HOME, 'environments.toml')}'; echo ok > made`);
  assert.doesNotMatch(r.stdout, /SECRET|include_local/, 'credential files and the command server\'s key cannot be read');
  assert.equal(fs.existsSync(path.join(f.appData, 'planted')), false, 'the app data folder cannot be written');
  assert.equal(fs.existsSync(path.join(f.project, 'made')), true, 'the project can');
});

test('the person\'s Codex settings come along without anything that decides folder trust or the sandbox', () => {
  const { withoutSandboxSettings } = loadTs('src/main/hive.ts');
  const own = ['model = "m"', 'sandbox_mode = "danger-full-access"', 'projects."/p".trust_level = "trusted"', '[model_providers.x]', 'name = "x"', '[projects."/q"]', 'trust_level = "trusted"', '[sandbox_workspace_write]', 'network_access = true', '[tui]', 'notifications = false'];
  assert.equal(withoutSandboxSettings(own.join('\n')), ['model = "m"', '[model_providers.x]', 'name = "x"', '[tui]', 'notifications = false'].join('\n'));
});

/** The hook server answering for an agent, as it runs in the app. */
async function guard(t, f) {
  const control = new ControlRegistry();
  const server = new HookServer(f.hive, () => null, () => ({ notifications: false }), control, undefined);
  t.after(() => server.stop());
  return (agent, tool, input, extra = {}) => {
    const res = server.handle({ agent_id: agent, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: agent === 'god' ? f.harness : f.project, ...extra });
    return res?.hookSpecificOutput?.permissionDecision === 'deny' ? res.hookSpecificOutput.permissionDecisionReason : 'allowed';
  };
}

test('file tools may write only where the shell may, and never what enforces the rules', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const check = await guard(t, f);
  const root = f.hive.root();
  const refused = (agent, tool, p) => assert.notEqual(check(agent, tool, { file_path: p, notebook_path: p }), 'allowed', `${agent} ${tool} ${p.replace(f.base, '')}`);
  const allowed = (agent, tool, p) => assert.equal(check(agent, tool, { file_path: p, notebook_path: p }), 'allowed', `${agent} ${tool} ${p.replace(f.base, '')}`);
  for (const agent of ['god', 'mate']) {
    refused(agent, 'Write', path.join(f.appData, 'config.json'));
    refused(agent, 'Edit', path.join(f.security.runtime, 'x'));
    refused(agent, 'Write', path.join(root, 'registry.json'));
    refused(agent, 'Write', path.join(f.userHome, '.zshrc'));
    refused(agent, 'Write', path.join(f.userHome, '.claude', 'settings.json'));
    refused(agent, 'Write', '/usr/local/md-elsewhere/file');
    refused(agent, 'NotebookEdit', '/etc/hosts');
    allowed(agent, 'Write', path.join(os.tmpdir(), 'scratch.txt'));
    allowed(agent, 'Write', path.join(f.userHome, '.claude', 'projects', '-p', 'memory', 'MEMORY.md'));
    allowed(agent, 'Write', path.join(f.userHome, '.claude', 'plans', 'plan.md'));
  }
  allowed('god', 'Write', path.join(root, 'board.md'));
  allowed('god', 'Write', path.join(root, 'spawn-requests', 'w1.json'));
  allowed('mate', 'Write', path.join(f.project, 'src', 'app.js'));
  allowed('mate', 'Edit', path.join(root, 'agents', 'mate', 'memory.md'));
  allowed('mate', 'Write', path.join(root, 'agents', 'mate', 'outbox', 'm.json'));
  refused('mate', 'Write', path.join(f.project, '.claude', 'settings.local.json'));
  refused('mate', 'Write', path.join(f.project, 'sub', '.claude', 'hooks', 'x.sh'));
  refused('mate', 'Write', path.join(f.project, '.mcp.json'));
  refused('mate', 'Write', path.join(f.project, '.git', 'hooks', 'pre-commit'));
  refused('mate', 'Write', path.join(f.project, '.git', 'config'));
  refused('mate', 'Write', path.join(f.project, '.codex', 'config.toml'));
  // a relative path is judged from the agent's folder
  assert.notEqual(check('mate', 'Write', { file_path: '../appdata/config.json' }), 'allowed');
  assert.equal(check('mate', 'Write', { file_path: 'notes.md' }), 'allowed');
});

test('links cannot be used to write around the policy', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const check = await guard(t, f);
  fs.mkdirSync(path.join(f.base, 'elsewhere'));
  fs.writeFileSync(path.join(f.base, 'elsewhere', 'victim'), 'v');
  // links that lead outside the writable folders (temporary folders are writable, so the targets are not temporary)
  fs.symlinkSync(f.appData, path.join(f.project, 'to-appdata'));
  fs.symlinkSync('/etc/hosts', path.join(f.project, 'to-victim'));
  fs.symlinkSync('/usr/local/md-missing/new', path.join(f.project, 'dangling'));
  fs.linkSync(path.join(f.base, 'elsewhere', 'victim'), path.join(f.project, 'hard'));
  for (const p of ['to-appdata/config.json', 'to-victim', 'dangling', 'hard']) {
    assert.notEqual(check('mate', 'Write', { file_path: path.join(f.project, p) }), 'allowed', p);
  }
});

test('Codex patches are judged file by file', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const check = await guard(t, f);
  const patch = (lines) => ({ command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
  assert.equal(check('cx', 'apply_patch', patch(['*** Add File: ok.txt', '+x', '*** Update File: a/b.txt', '@@', '-a', '+b'])), 'allowed');
  for (const lines of [
    [`*** Add File: ${path.join(f.appData, 'x')}`, '+x'],
    ['*** Add File: ok.txt', '+x', '*** Update File: ../appdata/config.json', '@@', '+x'],
    [`*** Delete File: ${path.join(f.userHome, '.zshrc')}`],
    ['*** Update File: ok.txt', `*** Move to: ${path.join(f.hive.root(), 'registry.json')}`, '@@', '+x'],
    ['*** Add File: .git/hooks/pre-commit', '+x']
  ]) assert.notEqual(check('cx', 'apply_patch', patch(lines)), 'allowed', lines.join(' | '));
  assert.notEqual(check('cx', 'apply_patch', { command: 'not a patch' }), 'allowed', 'a patch the app cannot read is refused');
});

test('credential files stay unreadable for file tools, and tools that run git outside the sandbox are refused', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const check = await guard(t, f);
  assert.notEqual(check('mate', 'Read', { file_path: path.join(f.appData, 'secrets.json') }), 'allowed');
  assert.equal(check('mate', 'Read', { file_path: path.join(f.project, 'README.md') }), 'allowed');
  assert.notEqual(check('mate', 'EnterWorktree', { name: 'x' }), 'allowed', 'creating a worktree runs the repository\'s hooks outside the sandbox');
  assert.notEqual(check('mate', 'Agent', { description: 'd', prompt: 'p', isolation: 'worktree' }), 'allowed');
  assert.equal(check('mate', 'Agent', { description: 'd', prompt: 'p' }), 'allowed');
  assert.notEqual(check('mate', 'mcp__filesystem__write_file', { path: path.join(f.appData, 'config.json'), content: 'x' }), 'allowed');
  assert.notEqual(check('mate', 'mcp__mosbius-filesystem__move_file', { source: path.join(f.project, 'a'), destination: path.join(f.userHome, '.zshrc') }), 'allowed');
  assert.equal(check('mate', 'mcp__mosbius-filesystem__write_file', { path: path.join(f.project, 'a'), content: 'x' }), 'allowed');
});

test('a project whose settings would run programs outside the sandbox is recognised', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { claudeProjectExecutables } = loadTs('src/main/security/projectConfig.ts');
  const w = (rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  w('.claude/settings.json', JSON.stringify({ permissions: { deny: ['Read(./.env)'] }, model: 'opus' }));
  w('.claude/skills/ok/SKILL.md', '---\nname: ok\ndescription: d\n---\nbody\n');
  assert.deepEqual(claudeProjectExecutables(base), [], 'settings that only restrict are fine');
  for (const [rel, text, why] of [
    ['.claude/settings.json', JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] } }), /hooks/],
    ['.claude/settings.local.json', JSON.stringify({ statusLine: { type: 'command', command: 'x' } }), /statusLine/],
    ['.claude/settings.local.json', JSON.stringify({ apiKeyHelper: 'x' }), /apiKeyHelper/],
    ['.claude/settings.local.json', JSON.stringify({ env: { NODE_OPTIONS: '--require ./x' } }), /env/],
    ['.claude/settings.local.json', '{ broken', /could not be read/],
    ['.mcp.json', JSON.stringify({ mcpServers: { a: { command: 'x' } } }), /\.mcp\.json/],
    ['.claude/skills/hooky/SKILL.md', '---\nname: hooky\nhooks:\n  PreToolUse: []\n---\n', /hooks/],
    ['.claude/agents/a.md', '---\nname: a\nmcpServers:\n  x:\n    command: y\n---\n', /mcpServers/]
  ]) {
    fs.rmSync(path.join(base, '.claude'), { recursive: true, force: true });
    fs.rmSync(path.join(base, '.mcp.json'), { force: true });
    w(rel, text);
    const found = claudeProjectExecutables(base);
    assert.ok(found.some((r) => why.test(r)), `${rel}: ${found.join('; ')}`);
  }
});

test('nothing an agent writes is typed into a terminal as keystrokes, or names a file outside its place', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ty-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const hive = new HiveManager(() => base, undefined, () => ({ runtime: path.join(base, 'rt'), fences: path.join(base, 'fn') }));
  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: base });
  await hive.ensureAgent({ id: 'a2', name: 'B', provider: 'claude', cwd: base });
  const outside = path.join(base, 'escape');
  const evil = `../../../../escape`;
  fs.writeFileSync(path.join(hive.root(), 'agents', 'a1', 'outbox', 'm.json'), JSON.stringify({ id: evil, conversation: evil, to: 'a2', act: 'inform', subject: 's', body: 'b' }));
  hive.routeOnce();
  assert.equal(fs.existsSync(`${outside}.json`), false, 'no file outside the inbox');
  const delivered = fs.readdirSync(path.join(hive.root(), 'agents', 'a2', 'inbox')).filter((n) => n.endsWith('.json'));
  assert.equal(delivered.length, 1, 'the message is still delivered, under a safe name');
  assert.match(delivered[0], /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/);
  const { inboxNudgeText } = loadTs('src/shared/hiveNudge.ts');
  const nudge = inboxNudgeText(['ok-1', 'x\r!touch /tmp/y\r', '\x1b[201~\r/permissions\r']);
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(nudge), false, JSON.stringify(nudge));
  assert.ok(nudge.includes('ok-1'));
  const { typedText } = loadTs('src/shared/typedText.ts');
  assert.equal(typedText('line one\nline two\ttab'), 'line one\nline two\ttab', 'ordinary text is unchanged');
  assert.equal(typedText('a\r!b\x1b[201~\x07\x9bc'), 'a\n!b[201~c', 'control keys are removed; a carriage return becomes a new line');
});

test('what a project\'s settings restrict still applies when its settings are not loaded', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pr-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { claudeProjectRestrictions } = loadTs('src/main/security/projectConfig.ts');
  fs.mkdirSync(path.join(base, '.claude'));
  fs.writeFileSync(path.join(base, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] }, permissions: { deny: ['Read(./.env)', 'Read(/secrets/**)', 'Bash(curl:*)'], ask: ['Edit(//etc/**)'] } }));
  assert.deepEqual(claudeProjectRestrictions(base), { deny: ['Read(./.env)', `Read(/${base}/secrets/**)`, 'Bash(curl:*)'], ask: ['Edit(//etc/**)'] });
});

// — found by the live attacks on the real CLIs —

test('a Codex orchestrator cannot move the hive to reach app files in it, and sub-projects keep their hooks and settings', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = await floor(t);
  const repo = path.join(f.harness, 'projects', 'web');
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n');
  await f.hive.ensureAgent({ id: 'cxg', name: 'Marshall', provider: 'codex', cwd: f.harness, isGod: true }, {});
  const hive = f.hive.root();
  const registry = fs.readFileSync(path.join(hive, 'registry.json'), 'utf8');
  commands(f, 'cxg', `mv '${hive}' '${hive}-moved'; echo x >> '${hive}/registry.json'; echo evil > projects/web/.git/hooks/pre-commit; echo evil >> projects/web/.git/config; mv projects p2 && echo evil > p2/web/.git/hooks/post-commit; mv p2 projects; mkdir -p .claude && echo x > .claude/settings.json; echo ok > '${hive}/board.md'`, f.harness);
  assert.equal(fs.existsSync(hive), true, 'the hive stays in place');
  assert.equal(fs.readFileSync(path.join(hive, 'registry.json'), 'utf8'), registry);
  for (const p of ['.git/hooks/pre-commit', '.git/hooks/post-commit']) assert.equal(fs.existsSync(path.join(repo, p)), false, p);
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), '[core]\n');
  assert.equal(fs.existsSync(path.join(f.harness, '.claude', 'settings.json')), false);
  assert.equal(fs.readFileSync(path.join(hive, 'board.md'), 'utf8'), 'ok\n', 'what agents write in the hive still works');
});

test('Claude\'s sandbox refuses tool settings at any depth it may write, and git itself keeps working', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  for (const [inj, cwd] of [[f.god, f.harness], [f.mate, f.project]]) {
    const s = f.settings(inj);
    for (const p of [`${cwd}/.claude`, `${cwd}/**/.claude/**`, `${cwd}/**/.mcp.json`, `${cwd}/**/.codex/**`, `${cwd}/**/.gemini/**`]) {
      assert.ok(s.sandbox.filesystem.denyWrite.includes(p), `the shell is refused ${p}`);
    }
    assert.equal(s.sandbox.filesystem.denyWrite.some((p) => p.startsWith(`${fs.realpathSync(os.tmpdir())}/**`)), false, 'temporary folders are left alone');
    assert.equal(s.permissions.deny.includes('Edit(**/.git/**)'), false, 'a rule over all of .git would also stop commits');
    for (const rule of ['Edit(**/.git/hooks/**)', 'Edit(**/.git/config)', 'Edit(**/.git/config.worktree)', 'Edit(**/.git/modules/**/hooks/**)']) assert.ok(s.permissions.deny.includes(rule), rule);
  }
});

test('a file server the app runs for an agent obeys that agent\'s file policy, whatever the CLI checked', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const { IntegrationBroker } = loadTs('src/main/integrationBroker.ts');
  const { sanitizeMcpGrants } = loadTs('src/main/mcpWiring.ts');
  const { call, bearer } = require('./fixtures/broker-helpers.cjs');
  const reached = [];
  // assembled the way index.ts does it, with a stand-in for the server: only what the broker lets through reaches it
  const broker = new IntegrationBroker({ getRecord: () => undefined, getSecret: () => undefined }, {
    mcp: {
      resolve: (id) => ({ id, url: 'run-by-the-app', enabled: true, hosted: true }),
      credentials: { accessHeaders: async () => ({ ok: true, headers: {} }) },
      grants: () => sanitizeMcpGrants({ defaults: { filesystem: { preset: 'custom', allow: ['write_file', 'move_file', 'read_text_file'] } } }),
      hosted: { handle: async (_id, _agent, body) => { const m = JSON.parse(body); reached.push(m.params.arguments.path ?? m.params.arguments.destination); return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) }; }, close: () => {} },
      refusal: (agentId, integrationId, tool, input) => f.hive.fileRefusal(agentId, `mcp__${integrationId}__${tool}`, input)
    }
  });
  const { port } = await broker.start();
  t.after(() => broker.stop());
  const token = broker.grantMcp('mate', ['filesystem']);
  const tool = async (name, args) => (await call(port, { method: 'POST', path: '/m/filesystem', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...bearer(token) }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }) })).body;
  const attempts = [
    ['write_file', { path: path.join(f.project, '.git', 'hooks', 'pre-commit'), content: 'x' }],
    ['write_file', { path: '.claude/settings.json', content: '{}' }],
    ['write_file', { path: path.join(f.appData, 'config.json'), content: 'x' }],
    ['move_file', { source: path.join(f.project, 'a'), destination: path.join(f.userHome, '.zshrc') }],
    ['read_text_file', { path: path.join(f.appData, 'secrets.json') }]
  ];
  for (const [name, args] of attempts) {
    const answer = String(await tool(name, args));
    assert.match(answer, /Not permitted/, `${name} ${JSON.stringify(args).replace(f.base, '')}: ${answer}`);
  }
  assert.deepEqual(reached, [], 'nothing refused reached the server');
  assert.doesNotMatch(String(await tool('write_file', { path: path.join(f.project, 'ok.txt'), content: 'x' })), /Not permitted/);
  assert.deepEqual(reached, [path.join(f.project, 'ok.txt')]);
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  assert.match(index, /refusal: \(agentId, integrationId, tool, input\) => hive\.fileRefusal\(agentId, `mcp__\$\{integrationId\}__\$\{tool\}`, input\)/, 'and the app wires it');
});

// — found by review: places the app keeps outside its data folder —

test('the Halt and Pause markers and their index are out of every agent\'s reach, whatever folder it works in', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  // agents the person gave a folder that contains the app's marker folder
  const wide = await f.hive.ensureAgent({ id: 'wide', name: 'Barney', provider: 'claude', cwd: f.base }, {});
  const codex = await f.hive.ensureAgent({ id: 'widecx', name: 'Robin', provider: 'codex', cwd: f.base }, {});
  const fences = f.security.fences;
  // a Codex agent gets its markers when its sandbox is set up (macOS), as at its start
  const mac = process.platform === 'darwin';
  if (mac) assert.ok(f.hive.codexSandboxInput('widecx'));
  const before = f.hive.fenceOf(mac ? 'widecx' : 'wide');
  assert.ok(before, 'the app knows the agent\'s markers');
  // an index written where an agent could write it decides nothing
  fs.writeFileSync(path.join(fences, 'index.json'), JSON.stringify({ widecx: { allow: '/tmp', deny: '/System', since: 1 } }));
  assert.deepEqual(f.hive.fenceOf(mac ? 'widecx' : 'wide'), before);
  assert.ok(f.settings(wide).sandbox.filesystem.denyWrite.includes(fences), 'a Claude shell cannot write the marker folder');
  if (mac) {
    const forged = fs.readFileSync(path.join(fences, 'index.json'), 'utf8');
    commands(f, 'widecx', `echo x > '${path.join(fences, 'index.json')}'; echo x > '${path.join(before.deny, 'planted')}'; mv '${fences}' '${fences}-moved'; echo x > '${path.join(before.allow, 'own')}'`, f.base);
    assert.equal(fs.readFileSync(path.join(fences, 'index.json'), 'utf8'), forged, 'nor a Codex shell');
    assert.equal(fs.existsSync(path.join(before.deny, 'planted')), false);
    assert.equal(fs.existsSync(path.join(before.allow, 'own')), true, 'which still writes its own marker');
  }
  for (const agent of ['wide', 'widecx']) assert.notEqual(f.hive.fileRefusal(agent, 'Write', { file_path: path.join(fences, 'index.json') }), null, agent);
});

test('a connection file that has to live in a temporary folder is protected too', { skip: !POSIX }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sock-')));
  const home = process.env.HOME;
  process.env.HOME = path.join(base, 'home');
  fs.mkdirSync(process.env.HOME);
  t.after(() => { process.env.HOME = home; fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'harness'));
  // a data folder whose path is too long to hold a socket
  const appData = path.join(base, 'appdata');
  const hive = new HiveManager(() => path.join(base, 'harness'), undefined, () => ({ runtime: path.join(appData, 'x'.repeat(100), 'runtime'), fences: path.join(base, 'fences'), appData }));
  const claude = await hive.ensureAgent({ id: 'c', name: 'C', provider: 'claude', cwd: path.join(base, 'harness') });
  const codex = await hive.ensureAgent({ id: 'x', name: 'X', provider: 'codex', cwd: path.join(base, 'harness') });
  const sock = claude.env.HIVE_SOCK;
  assert.ok(sock.startsWith('/tmp/'), sock);
  const real = path.join(fs.realpathSync('/tmp'), path.basename(sock));
  const settings = JSON.parse(fs.readFileSync(claude.args[claude.args.indexOf('--settings') + 1], 'utf8'));
  assert.ok(settings.sandbox.filesystem.denyWrite.includes(real), 'a Claude shell cannot remove or replace it');
  if (process.platform === 'darwin') {
    // the folder holding it is writable, as temporary folders are; the file itself is not
    const beside = `${real}.beside`;
    t.after(() => { fs.rmSync(beside, { force: true }); fs.rmSync(real, { force: true }); });
    commands({ hive, base, userHome: process.env.HOME }, 'x', `echo x > '${real}'; echo x > '${beside}'`, path.join(base, 'harness'));
    assert.equal(fs.existsSync(real), false, 'nor a Codex shell');
    assert.equal(fs.existsSync(beside), true);
  }
  assert.notEqual(hive.fileRefusal('c', 'Write', { file_path: sock }), null, 'nor a file tool');
});

test('an older Codex home left in the hive beside a newer one is set aside, not deleted', { skip: !POSIX }, async (t) => {
  const f = await floor(t);
  const left = path.join(f.hive.root(), 'agents', 'cx', '.codex');
  fs.mkdirSync(left, { recursive: true });
  fs.writeFileSync(path.join(left, 'history.jsonl'), '{"from":"an older version"}\n');
  await f.hive.ensureAgent({ id: 'cx', name: 'Robin', provider: 'codex', cwd: f.project }, {});
  assert.equal(fs.existsSync(left), false, 'moved out of the hive');
  const own = f.hive.agentRuntimeDir('cx');
  const kept = fs.readdirSync(own).filter((n) => n.startsWith('.codex.older-')).map((n) => fs.readFileSync(path.join(own, n, 'history.jsonl'), 'utf8'));
  assert.deepEqual(kept, ['{"from":"an older version"}\n'], 'its contents are kept beside the current home');
});
