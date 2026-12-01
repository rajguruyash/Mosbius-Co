'use strict';

/**
 * Halt and Pause are enforced by the app, not requested of the model.
 *
 * Halt: every tool check is refused (in the form each CLI honours), the broker and the message router refuse the agent,
 * and every process the agent has is killed — its terminal's tree and anything its sandbox started that detached
 * itself. Pause: the same processes are frozen until Resume. The hook script refuses a tool call it cannot check.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { buildProcguard } = require('../tools/build-native.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { ControlRegistry } = loadTs('src/main/control.ts');

const POSIX = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => JSON.stringify(s);
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const growing = async (f, ms = 600) => { const a = size(f); await sleep(ms); return size(f) > a; };
const naming = (text) => spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(text)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((p) => p !== process.pid);

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-hp-')));
  t.after(() => {
    // only processes that name this test's own folder
    for (const p of naming(dir)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

let helper = null;
function procguard(dir) {
  if (process.platform !== 'darwin') return null;
  helper ??= buildProcguard(path.join(os.tmpdir(), `md-procguard-${process.pid}`), { arches: [process.arch === 'arm64' ? 'arm64' : 'x86_64'] });
  return helper;
}

const processesModule = () => loadTs('src/main/security/agentProcesses.ts');

/** A test's own worker: its own process group, ended with the test however it ends. */
function worker(t, script) {
  const root = spawn('/bin/sh', ['-c', script], { stdio: 'ignore', detached: true });
  t.after(() => { try { process.kill(-root.pid, 'SIGKILL'); } catch { /* gone */ } });
  return root;
}

test('freeze stops a whole process tree, thaw resumes it, kill ends it', { skip: !POSIX }, async (t) => {
  const dir = tmp(t);
  const beat = path.join(dir, 'beat');
  const root = worker(t, `(while :; do echo x >> ${q(beat)}; sleep 0.05; done) & wait`);
  const { AgentProcessControl } = processesModule();
  const processes = new AgentProcessControl({ target: () => ({ rootPid: root.pid }) });
  assert.equal(await growing(beat), true, 'the work is running');
  processes.freeze('a');
  assert.equal(await growing(beat), false, 'nothing runs while frozen');
  processes.thaw('a');
  assert.equal(await growing(beat), true, 'and it carries on after');
  const report = processes.kill('a');
  assert.deepEqual(report.survivors, []);
  assert.equal(await growing(beat), false);
  assert.deepEqual(naming(dir), []);
});

test('a process that detached itself with an empty environment is found by its sandbox, and no other agent\'s is touched', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = tmp(t);
  const since = Math.floor(Date.now() / 1000) - 1;
  const agent = (name) => {
    const work = path.join(dir, name);
    const fence = { allow: path.join(dir, `fence-${name}`, 'a'), deny: path.join(dir, `fence-${name}`, 'd'), since };
    for (const d of [work, fence.allow, fence.deny]) fs.mkdirSync(d, { recursive: true });
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${q(work)}) (subpath ${q(fence.allow)}) (subpath "/dev"))`;
    const beat = path.join(work, 'beat');
    // double fork into a new session with no environment: nothing but its sandbox ties it to the agent
    const script = `require('child_process').spawn('/usr/bin/env', ['-i', '/bin/sh', '-c', 'while :; do echo x >> ${beat}; /bin/sleep 0.05; done'], { detached: true, stdio: 'ignore' }).unref()`;
    assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', script]).status, 0);
    return { fence, beat };
  };
  const a = agent('a'), b = agent('b');
  const { AgentProcessControl } = processesModule();
  const processes = new AgentProcessControl({ target: (id) => ({ fence: id === 'a' ? a.fence : b.fence }), helper: () => procguard() });
  await sleep(400);
  assert.ok(processes.find('a').length >= 1, 'the detached process is found');
  assert.ok(processes.find('a').every((p) => !processes.find('b').includes(p)), 'each agent finds only its own');
  processes.freeze('a');
  assert.equal(await growing(a.beat), false, 'frozen');
  assert.equal(await growing(b.beat), true, 'the other agent keeps working');
  processes.thaw('a');
  assert.equal(await growing(a.beat), true);
  const report = processes.kill('a');
  assert.equal(report.sandboxChecked, true);
  assert.deepEqual(report.survivors, []);
  assert.equal(await growing(a.beat), false, 'dead');
  assert.equal(await growing(b.beat), true, 'the other agent still runs');
});

test('the controls drive the processes: Pause freezes, Resume thaws, Halt kills', { skip: !POSIX }, async (t) => {
  const dir = tmp(t);
  const beat = path.join(dir, 'beat');
  const root = worker(t, `while :; do echo x >> ${q(beat)}; sleep 0.05; done`);
  const { AgentProcessControl, enforceControls } = processesModule();
  const control = new ControlRegistry();
  const reports = [];
  enforceControls(control, new AgentProcessControl({ target: () => ({ rootPid: root.pid }) }), (id, change, report) => reports.push([id, change, report]));
  await sleep(300);
  control.pause('a', true);
  assert.equal(await growing(beat), false, 'Pause');
  control.pause('a', false);
  assert.equal(await growing(beat), true, 'Resume from the pause button');
  control.pause('a', true);
  control.resume('a');
  assert.equal(await growing(beat), true, 'Resume');
  control.halt('a');
  assert.equal(await growing(beat), false, 'Halt');
  assert.deepEqual(naming(dir), []);
  assert.deepEqual(reports.map(([, c]) => c), ['pause', 'resume', 'pause', 'resume', 'halt']);
});

/** The hook script the app writes for one provider, and a way to run it against a socket. */
async function hookRig(t, provider, { server = true } = {}) {
  const dir = tmp(t);
  const real = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = dir;
  t.after(() => { process.env.HOME = real.HOME; process.env.USERPROFILE = real.USERPROFILE; });
  const hive = new HiveManager(() => dir);
  const injected = await hive.ensureAgent({ id: 'a1', name: 'Barney', provider, cwd: dir });
  const commandFor = (event) => (provider === 'claude'
    ? JSON.parse(fs.readFileSync(injected.args[injected.args.indexOf('--settings') + 1], 'utf8')).hooks[event][0].hooks[0].command
    : JSON.parse(new RegExp(`\\[\\[hooks\\.${event}\\.hooks\\]\\]\\ntype = "command"\\ncommand = (".*")\\n`).exec(fs.readFileSync(path.join(injected.env.CODEX_HOME, 'config.toml'), 'utf8'))[1]));
  const command = commandFor('PreToolUse');
  const control = new ControlRegistry();
  let hooks = null;
  if (server) {
    hooks = new HookServer(hive, () => null, () => ({ notifications: false }), control, undefined);
    hooks.start();
    for (let i = 0; i < 60 && !hooks.health().listening; i++) await sleep(50);
    t.after(() => hooks.stop());
  }
  /** Run the exact command string the CLI would run for this event, through the shell the CLI uses. */
  const run = (payload, sock = injected.env.HIVE_SOCK) => new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', commandFor(payload.hook_event_name)], { env: { PATH: process.env.PATH, AGENT_ID: 'a1', HIVE_SOCK: sock } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => { let json = null; try { json = out.trim() ? JSON.parse(out) : null; } catch { /* not JSON */ } resolve({ code, json }); });
    child.stdin.end(JSON.stringify(payload));
  });
  const refused = (r) => r.code === 2 || r.json?.hookSpecificOutput?.permissionDecision === 'deny';
  return { dir, hive, control, hooks, run, refused, command };
}
const preTool = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's' };

for (const provider of ['claude', 'codex']) {
  test(`${provider}: after Halt every tool check is refused in the form this CLI honours`, { skip: !POSIX }, async (t) => {
    const r = await hookRig(t, provider);
    assert.equal(r.refused(await r.run(preTool)), false, 'allowed before');
    r.control.halt('a1');
    for (const payload of [preTool, { ...preTool, agent_id: 'sub-1' }]) {
      const answer = await r.run(payload);
      assert.equal(answer.json.hookSpecificOutput.permissionDecision, 'deny');
      // Codex ignores a whole answer that carries continue:false on a tool check, so the call would run.
      assert.equal(answer.json.continue, provider === 'claude' ? false : undefined);
    }
    const stop = await r.run({ hook_event_name: 'Stop', session_id: 's' });
    assert.equal(stop.json.continue, false);
  });

  test(`${provider}: a tool call the hook script cannot check is refused`, { skip: !POSIX }, async (t) => {
    const r = await hookRig(t, provider, { server: false });
    assert.equal(r.refused(await r.run(preTool, path.join(r.dir, 'no.sock'))), true, 'nothing is listening');
    const sock = path.join(r.dir, 's.sock');
    for (const [label, behave] of [['silent', () => {}], ['garbled', (c) => c.end('not json')], ['empty', (c) => c.end('')], ['hangs up', (c) => c.destroy()]]) {
      try { fs.rmSync(sock); } catch { /* first */ }
      const server = net.createServer((c) => c.once('data', () => behave(c)));
      await new Promise((res) => server.listen(sock, res));
      assert.equal(r.refused(await r.run(preTool, sock)), true, label);
      server.close();
    }
    // other events are not tool checks: they never block the agent
    const other = await r.run({ hook_event_name: 'Stop', session_id: 's' }, path.join(r.dir, 'no.sock'));
    assert.equal(other.code, 0);
    assert.equal(other.json, null);
  });
}

test('a hook script that cannot even start refuses the tool call', { skip: !POSIX }, async (t) => {
  const r = await hookRig(t, 'claude');
  const script = /"([^"]*cth-hook\.cjs)"/.exec(r.command)[1];
  fs.chmodSync(path.dirname(script), 0o755);
  fs.rmSync(script);
  assert.equal((await r.run(preTool)).code, 2);
});

test('if the app fails while checking a tool call, the call is refused', { skip: !POSIX }, async (t) => {
  const r = await hookRig(t, 'claude');
  r.control.toolDecision = () => { throw new Error('boom'); };
  assert.equal(r.refused(await r.run(preTool)), true);
});

test('while an agent is held, the broker refuses it, and cuts what it was doing', async (t) => {
  const { IntegrationBroker } = loadTs('src/main/integrationBroker.ts');
  let upstreamHits = 0;
  const upstream = http.createServer((q_, res) => { upstreamHits++; if (!q_.url.includes('slow')) res.end('ok'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const held = new Set();
  const record = { id: 'i1', label: 'i1', kind: 'custom-rest', baseUrl: `http://127.0.0.1:${upstream.address().port}`, authType: 'bearer', secretRef: 'int:i1', enabled: true, createdAt: 1, updatedAt: 1 };
  const broker = new IntegrationBroker({ getRecord: () => record, getSecret: () => 'made-up-test-value' }, { held: (agentId) => held.has(agentId) });
  assert.equal((await broker.start()).ok, true);
  t.after(() => broker.stop());
  const token = broker.grant('a1', ['i1']);
  const call = (p) => fetch(`${broker.url()}/i/i1/${p}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }).then((r) => r.status, (e) => `cut: ${e.name}`);
  assert.equal(await call('ok'), 200);
  const slow = call('slow');
  await sleep(300);
  held.add('a1');
  broker.stopRequests('a1');
  assert.notEqual(await slow, 200, 'the request in flight was cut');
  assert.equal(await call('ok'), 403);
  const hits = upstreamHits;
  await call('ok');
  assert.equal(upstreamHits, hits, 'nothing reaches the integration');
  held.delete('a1');
  assert.equal(await call('ok'), 200);
});

test('a held agent\'s messages wait until it is resumed', async (t) => {
  const dir = tmp(t);
  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'a1', name: 'Barney', provider: 'claude', cwd: dir });
  await hive.ensureAgent({ id: 'a2', name: 'Lily', provider: 'claude', cwd: dir });
  const held = new Set(['a1']);
  hive.setHeldCheck((id) => held.has(id));
  const outbox = path.join(hive.root(), 'agents', 'a1', 'outbox', 'm1.json');
  fs.writeFileSync(outbox, JSON.stringify({ to: 'a2', act: 'inform', subject: 's', body: 'b' }));
  assert.equal(hive.routeOnce(), 0);
  assert.equal(fs.existsSync(outbox), true, 'kept, not dropped');
  held.clear();
  assert.equal(hive.routeOnce(), 1);
});

test('held state survives a restart of the app, and only an explicit Resume clears it', (t) => {
  const dir = tmp(t);
  const { loadHeld, saveHeld } = loadTs('src/main/security/controlState.ts');
  const control = new ControlRegistry();
  control.pause('a1', true);
  control.halt('a2');
  const file = path.join(dir, 'control.json');
  saveHeld(file, control.heldAgents());
  const next = new ControlRegistry();
  next.restoreHeld(loadHeld(file));
  assert.equal(next.holdReason('a1'), 'paused');
  assert.equal(next.holdReason('a2'), 'halted');
  assert.equal(next.holdReason('a3'), null);
  next.resume('a2');
  assert.equal(next.holdReason('a2'), null);
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(loadHeld(file), {}, 'an unreadable file holds nobody back by mistake, and is reported by the caller');
});

/** The app's own Halt wiring and terminal clean-up, taken from src/main/index.ts as they are. What else they call is a
 *  stand-in that does nothing, except git: a worktree is really removed, or really kept. */
function appTeardown(control, maps) {
  const ts = require('typescript');
  const file = ts.createSourceFile('index.ts', fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8'), ts.ScriptTarget.ES2022, true);
  const functions = new Map();
  const wiring = [];
  const walk = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) functions.set(n.name.text, n.getText());
    if (ts.isCallExpression(n)) {
      const called = n.expression.getText();
      if (called === 'enforceControls') wiring.push(n.getText());
    }
    ts.forEachChild(n, walk);
  };
  walk(file);
  assert.ok(wiring.some((w) => w.startsWith('enforceControls')) && functions.has('teardownPty'), 'enforceControls and teardownPty not found in src/main/index.ts');
  const source = [functions.get('teardownPty'), ...wiring.map((w) => `${w};`)].join('\n');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nothing = new Proxy(function () {}, { get: () => nothing, apply: () => undefined });
  const none = () => ({ pids: [], survivors: [], sandboxChecked: true });
  const finalized = [];
  const names = {
    enforceControls: processesModule().enforceControls, control, processControl: { freeze: none, thaw: none, kill: none },
    removeWorktree: loadTs('src/main/git.ts').removeWorktree, finalizeWorkerWorktree: async (tree) => { finalized.push(tree); },
    mcpVault: nothing, integrationBroker: nothing, mcpCapabilityOwner: new Map(), recordAudit: nothing, agentCwds: new Map(), projectGuard: { end: async () => [] },
    huddle: undefined, workerWake: nothing, breaker: nothing, telemetry: nothing, grokLedgerGate: nothing, hive: nothing, codexOwner: new Map(), codexRuntime: nothing,
    liveWebContents: () => null, syncKeepAwake: nothing, breakerToast: nothing, ...maps
  };
  const teardown = new Function(...Object.keys(names), `${code}\nreturn teardownPty;`)(...Object.values(names));
  return { teardown, finalized };
}

test('a Codex agent\'s command server is taken down by the end of the terminal that holds it, and by no other', () => {
  const stopped = [];
  const codexOwner = new Map([['cx', 'pty-new']]);
  const maps = { ptyToAgent: new Map([['pty-old', 'cx'], ['pty-new', 'cx']]), worktreePaths: new Map(), worktreeOrigins: new Map(), liveWorkers: new Map() };
  const { teardown } = appTeardown(new ControlRegistry(), { ...maps, codexOwner, codexRuntime: { stop: (agent) => stopped.push(agent) } });
  teardown('pty-old'); // a late end of the terminal a restart replaced
  assert.deepEqual(stopped, []);
  teardown('pty-new');
  assert.deepEqual(stopped, ['cx']);
  assert.equal(codexOwner.size, 0);
});

test('Halt, like every end of a terminal, keeps what an agent has not committed, also when Resume starts it again', { skip: !POSIX }, async (t) => {
  const dir = tmp(t);
  const repo = path.join(dir, 'repo');
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } }).status, 0, a.join(' '));
  git('init', '-q', '-b', 'main', repo);
  git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'start');
  const names = ['halted', 'other', 'worker'];
  const trees = Object.fromEntries(names.map((name) => {
    const tree = path.join(dir, name);
    git('-C', repo, 'worktree', 'add', '-q', tree, '-b', `agent/${name}`);
    fs.writeFileSync(path.join(tree, 'not-committed.txt'), 'work\n');
    return [name, tree];
  }));
  const maps = {
    ptyToAgent: new Map(names.map((n) => [`pty-${n}`, n])), worktreePaths: new Map(names.map((n) => [`pty-${n}`, trees[n]])),
    worktreeOrigins: new Map(names.map((n) => [`pty-${n}`, repo])), liveWorkers: new Map([['pty-worker', { workerId: 'worker' }]])
  };
  const control = new ControlRegistry();
  const { teardown, finalized } = appTeardown(control, maps);
  control.halt('halted');
  teardown('pty-halted'); // the halted terminal exits
  teardown('pty-halted'); // Resume starts the agent again, which first ends whatever holds its terminal
  control.halt('worker');
  teardown('pty-worker');
  teardown('pty-other'); // not halted
  await sleep(1500);
  assert.equal(fs.existsSync(path.join(trees.halted, 'not-committed.txt')), true, 'the halted agent\'s uncommitted work is still there');
  assert.equal(fs.existsSync(path.join(trees.other, 'not-committed.txt')), true, 'as is that of an agent that was not halted');
  assert.deepEqual(finalized, [trees.worker], 'a halted worker\'s end is recorded by the worker clean-up, which removes nothing itself');
});
