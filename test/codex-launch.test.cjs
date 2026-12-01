'use strict';

/** A Codex launch on macOS is either sandboxed in full or refused (security/codexLaunch.ts). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { sandboxCodex, codexNotSetUp } = loadTs('src/main/security/codexLaunch.ts');
const mac = process.platform === 'darwin';

const made = [];
test.after(() => { for (const folder of made) fs.rmSync(folder, { recursive: true, force: true }); });

function deps(over = {}) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/mv-es-launch-'));
  made.push(root);
  for (const d of ['home', 'agent', 'work']) fs.mkdirSync(path.join(root, d));
  const seen = {};
  const d = {
    helper: () => '/app/helper', resolve: (c) => `/bin/${c}`, native: () => ({ program: '/opt/codex/bin/codex', pathDirs: ['/opt/codex/path'] }),
    trusted: async () => ({ ok: true }),
    policy: () => ({ cwd: path.join(root, 'work'), agentDir: path.join(root, 'agent'), writable: [path.join(root, 'work'), path.join(root, 'agent')], protected: ['/app/data'], unreadable: ['/app/secrets'], fence: { allow: path.join(root, 'allow'), deny: path.join(root, 'deny'), since: 1 } }),
    environment: (env) => ({ PATH: '/usr/bin', OPENAI_API_KEY: 'k', MOSBIUS_MCP_TOKEN_X: 't', AGENT_ID: 'dev', ...env }),
    worktree: async () => null,
    runtime: { homeInUse: () => false, privatePaths: () => ['/app/rt'], prepare: async (spec) => { seen.spec = spec; return { jail: '/app/rt/x.jail.sb', temporary: '/private/tmp/mosbius-codex-tmp-x', environmentsToml: 't', hookCommand: () => 'h' }; } },
    writeHome: (home, prepared, cwd) => { seen.wrote = { home, cwd, prepared }; },
    userShell: () => '/bin/zsh',
    ...over
  };
  return { root, d, seen, request: { agentId: 'dev', command: 'codex', args: ['-a', 'never', 'hello'], env: { CODEX_HOME: path.join(root, 'home'), AGENT_ID: 'dev' }, autoMode: true } };
}

test('a sandboxed launch: the jail around Codex, its own sandbox off, commands without credentials', { skip: !mac }, async () => {
  const a = deps();
  const r = await sandboxCodex(a.d, a.request);
  assert.equal(r.ok, true);
  assert.equal(r.command, '/usr/bin/sandbox-exec');
  assert.deepEqual(r.args, ['-f', '/app/rt/x.jail.sb', '/opt/codex/bin/codex', '-s', 'danger-full-access', '-c', 'features.shell_snapshot=false', '-c', 'features.hooks=true', '-a', 'never', 'hello']);
  assert.equal(r.env.SHELL, '/app/helper', 'Codex runs its hooks through the helper');
  const { spec, wrote } = a.seen;
  assert.equal(spec.serverEnv.SHELL, '/bin/zsh');
  assert.equal(spec.serverEnv.OPENAI_API_KEY, undefined);
  assert.equal(spec.serverEnv.MOSBIUS_MCP_TOKEN_X, undefined);
  assert.equal(spec.serverEnv.PATH, '/opt/codex/path:/usr/bin');
  assert.equal(spec.serverEnv.CODEX_HOME, path.join(a.root, 'agent', 'codex-exec'));
  assert.match(spec.commandProfile, /deny default/);
  assert.match(spec.commandProfile, /auth\.json/, 'commands cannot read the sign-in');
  const jail = spec.jailProfile({ socketDir: '/tmp/s', temporary: '/tmp/t' });
  assert.match(jail, /deny process-exec/);
  assert.equal(wrote.cwd, path.join(a.root, 'work'));
  // Codex writes its own temporary folder and macOS's certificate lock, none of the system's temporary folders
  assert.equal(r.env.TMPDIR, '/private/tmp/mosbius-codex-tmp-x');
  assert.equal(spec.serverEnv.TMPDIR, undefined, 'commands keep the system\'s');
  const writes = jail.split('\n').filter((line) => line.startsWith('(allow file-write')).join('\n');
  assert.match(writes, /\(subpath "\/private\/tmp\/t"\)/);
  assert.doesNotMatch(writes, /\(subpath "\/private\/tmp"\)|\(subpath "\/private\/var\/folders[^"]*"\)/);
  assert.match(writes, /\(allow file-write-data file-write-create \(literal "\/private\/var\/folders\/[^"]+\/C\/mds\/mds\.lock"\)\)/);
});

test('with automatic mode off Codex asks; a worktree is protected and not cleaned up', { skip: !mac }, async () => {
  const a = deps({ worktree: async () => ({ common: '/repo/.git', own: '/repo/.git/worktrees/w', worktree: '/w', protectedBranches: ['main'] }) });
  const r = await sandboxCodex(a.d, { ...a.request, args: ['hello'], autoMode: false });
  assert.deepEqual(r.args.slice(-3), ['-a', 'untrusted', 'hello']);
  assert.match(a.seen.spec.commandProfile, /refs\/heads\/main/);
  assert.equal(a.seen.spec.serverEnv.GIT_CONFIG_KEY_0, 'gc.auto');
});

test('anything missing means Codex is not started at all', { skip: !mac }, async () => {
  const cases = [
    [{ helper: () => null }, /helper for Codex is missing/],
    [{ native: () => null }, /only sandbox the Codex program itself/],
    [{ trusted: async () => ({ ok: false, why: 'a local environment is offered' }) }, /did not pass the app's safety test: a local environment is offered/],
    [{ policy: () => null }, /file rules are not set up/],
    [{ runtime: { homeInUse: () => true, privatePaths: () => [], prepare: async () => assert.fail('prepared') } }, /another running agent/]
  ];
  for (const [over, why] of cases) {
    const a = deps(over);
    const r = await sandboxCodex(a.d, a.request);
    assert.equal(r.ok, false);
    assert.match(r.error, why);
    assert.match(r.error, /Nothing runs without the app's sandbox/);
    assert.equal(a.seen.wrote, undefined);
  }
  const remote = deps();
  assert.match((await sandboxCodex(remote.d, { ...remote.request, args: ['--remote', 'ws://127.0.0.1:1', 'hello'] })).error, /remote Codex server.*Nothing runs without the app's sandbox/);
  assert.equal(remote.seen.wrote, undefined);
  const noHome = deps();
  assert.match((await sandboxCodex(noHome.d, { ...noHome.request, env: {} })).error, /no Codex folder/);
});

test('a Codex agent the app could not set up is not started either', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  assert.match(index, /const codexAgent = opts\.hive && provider === 'codex' && process\.platform === 'darwin' \? opts\.hive\.id : null;/, 'chosen whether or not it was set up');
  assert.match(index, /const launch = !prepared \? codexNotSetUp\(setupError\) : await sandboxCodex\(/);
  assert.match(codexNotSetUp('disk full').error, /failed \(disk full\)\. Nothing runs without the app's sandbox\./);
  assert.match(codexNotSetUp().error, /choose a harness folder first/);
});
