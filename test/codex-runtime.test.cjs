'use strict';

/**
 * The app's side of a sandboxed Codex agent (security/codexRuntime.ts), with the real helper, the real macOS sandbox and
 * the real process helper; a shell script stands in for Codex's command server.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { buildCodexHelper, buildProcguard } = require('../tools/build-native.cjs');

const mac = process.platform === 'darwin';
const { CodexRuntime } = loadTs('src/main/security/codexRuntime.ts');
const { commandProfile } = loadTs('src/main/security/codexSandbox.ts');
const root = mac ? fs.realpathSync(fs.mkdtempSync('/Users/Shared/mv-es-rt-')) : null;
const arch = { arches: [process.arch === 'x64' ? 'x86_64' : 'arm64'] };
const helper = mac ? buildCodexHelper(path.join(root, 'helper'), arch) : null;
const procguard = mac ? buildProcguard(path.join(root, 'procguard'), arch) : null;
const codex = mac ? path.join(root, 'codex') : null;
if (mac) fs.writeFileSync(codex, '#!/bin/sh\nexec /bin/cat\n', { mode: 0o755 });   // a command server that echoes
test.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); } return fn(); };

function setup({ boxed = true, graceMs = 4000, dir } = {}) {
  const d = fs.mkdtempSync(path.join(root, 'a-'));
  const fence = { allow: path.join(d, 'fence'), deny: path.join(d, 'fence.deny'), since: Math.floor(Date.now() / 1000) - 2 };
  fs.mkdirSync(fence.allow); fs.mkdirSync(fence.deny); fs.mkdirSync(path.join(d, 'work'));
  const failures = [], hooks = [];
  let held = false;
  const runtime = new CodexRuntime({
    dir: dir ?? path.join(d, 'rt'),
    sandboxed: (f) => { const r = spawnSync(procguard, [f.allow, f.deny, String(f.since)], { encoding: 'utf8' }); return { checked: r.status === 0, pids: r.stdout.split('\n').map(Number).filter(Boolean) }; },
    hook: async (payload) => { hooks.push(payload); return { seen: true }; },
    failed: (id, why) => failures.push(why),
    held: () => held,
    graceMs, pollMs: 100
  });
  const spec = { agentId: 'dev', codex, helper, workdir: path.join(d, 'work'), serverEnv: { PATH: '/usr/bin:/bin' }, fence,
    commandProfile: boxed ? commandProfile({ writable: [path.join(d, 'work'), fence.allow], protected: [], unreadable: [], fence }) : '(version 1)\n(allow default)\n',
    jailProfile: ({ socketDir }) => `(version 1)\n(allow default)\n; ${socketDir}\n` };
  return { d, runtime, spec, failures, hooks, hold: (v) => { held = v; } };
}
/** Codex's side of the bridge: the helper, as Codex starts it from environments.toml. */
function connect(toml) {
  const program = JSON.parse(/program = (".*")/.exec(toml)[1]);
  const args = JSON.parse(/args = (\[.*\])/.exec(toml)[1]);
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  return { child, out: () => out, send: (t) => child.stdin.write(t), end: () => child.kill('SIGKILL') };
}
const hook = (command, input) => new Promise((resolve) => {
  const child = spawn(helper, ['-lc', command], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('close', (code) => resolve({ code, out }));
  child.stdin.end(JSON.stringify(input));
});

test('the agent\'s Codex home may only send commands to the app\'s server', { skip: !mac }, async () => {
  const a = setup();
  const prepared = await a.runtime.prepare(a.spec);
  assert.match(prepared.environmentsToml, /^default = "mosbius"\ninclude_local = false\n/);
  assert.match(prepared.hookCommand('PreToolUse'), /^mosbius-hook [0-9a-f]{48} PreToolUse \/.*\.sock$/);
  assert.match(fs.readFileSync(prepared.jail, 'utf8'), /version 1/);
  assert.equal(a.runtime.refusal('dev'), 'no command server is connected, so nothing may run');
  a.runtime.stop('dev');
  assert.equal(fs.existsSync(prepared.jail), false);
});

test('a sandboxed server joins Codex, and tool calls may go on', { skip: !mac }, async () => {
  const a = setup();
  const prepared = await a.runtime.prepare(a.spec);
  a.runtime.started('dev');
  const c = connect(prepared.environmentsToml);
  c.send('hello\n');
  assert.ok(await until(() => c.out() === 'hello\n'), c.out());
  assert.equal(a.runtime.refusal('dev'), null);
  const second = connect(prepared.environmentsToml);
  assert.ok(await until(() => second.child.exitCode !== null), 'only one command connection at a time');
  const answer = await hook(prepared.hookCommand('PreToolUse'), { hook_event_name: 'PreToolUse', agent_id: 'sub-1', tool_name: 'Bash' });
  assert.equal(answer.out, '{"seen":true}');
  assert.deepEqual([a.hooks[0].agent_id, a.hooks[0].subagent_id], ['dev', 'sub-1']);
  await sleep(400);
  assert.deepEqual(a.failures, []);
  c.end();
  assert.ok(await until(() => a.failures.length), 'an agent whose server goes is stopped');
  assert.deepEqual(a.failures, ['its command server stopped']);
  assert.equal(a.runtime.has('dev'), false);
});

test('a server outside the sandbox: every call refused, and the agent stopped', { skip: !mac }, async () => {
  const a = setup({ boxed: false });
  const prepared = await a.runtime.prepare(a.spec);
  const c = connect(prepared.environmentsToml);
  c.send('x\n');
  await until(() => c.out());
  const answer = await hook(prepared.hookCommand('PreToolUse'), { hook_event_name: 'PreToolUse' });
  assert.match(answer.out, /"permissionDecision":"deny".*not in this agent's sandbox/);
  a.runtime.started('dev');
  assert.ok(await until(() => a.failures.length));
  assert.deepEqual(a.failures, ['its command server is not in its sandbox']);
  c.end();
});

test('no server in time: the agent is stopped, unless the person is holding it', { skip: !mac }, async () => {
  const a = setup({ graceMs: 600 });
  const prepared = await a.runtime.prepare(a.spec);
  a.hold(true);
  a.runtime.started('dev');
  await sleep(1000);
  assert.deepEqual(a.failures, []);
  a.hold(false);
  assert.ok(await until(() => a.failures.length));
  assert.deepEqual(a.failures, ['its command server did not start']);
  const late = await hook(prepared.hookCommand('PreToolUse'), { hook_event_name: 'PreToolUse' });
  assert.equal(late.code, 2, 'with the agent gone, its hooks refuse');
});

test('each agent\'s Codex gets a temporary folder of its own, private to every agent and removed with it', { skip: !mac }, async () => {
  const a = setup();
  const first = await a.runtime.prepare(a.spec);
  assert.match(first.temporary, /^\/private\/tmp\/mosbius-codex-tmp-[^/]+$/);
  assert.equal(fs.statSync(first.temporary).mode & 0o777, 0o700);
  assert.ok(a.runtime.privatePaths().includes('/private/tmp/mosbius-codex-tmp-*'));
  fs.writeFileSync(path.join(first.temporary, 'left'), 'x');
  const again = await a.runtime.prepare(a.spec);
  assert.notEqual(again.temporary, first.temporary);
  assert.equal(fs.existsSync(first.temporary), false);
  a.runtime.stopAll();
  assert.equal(fs.existsSync(again.temporary), false);
});

test('a wrong token gets nothing', { skip: !mac }, async () => {
  const a = setup();
  const prepared = await a.runtime.prepare(a.spec);
  const sock = JSON.parse(/args = (\[.*\])/.exec(prepared.environmentsToml)[1])[1];
  const answered = await new Promise((resolve) => { let got = ''; const c = net.createConnection(sock, () => c.write(`hook ${'0'.repeat(48)} PreToolUse\n{}`)); c.on('data', (d) => { got += d; }); c.on('close', () => resolve(got)); });
  assert.equal(answered, '');
  assert.deepEqual(a.hooks, []);
  a.runtime.stopAll();
});

test('a socket path too long for macOS moves to a private temporary folder', { skip: !mac }, async () => {
  const long = path.join(root, 'x'.repeat(90));
  const a = setup({ dir: long });
  const prepared = await a.runtime.prepare(a.spec);
  const sock = JSON.parse(/args = (\[.*\])/.exec(prepared.environmentsToml)[1])[1];
  assert.match(sock, /^\/tmp\/mosbius-codex-/);
  assert.equal(fs.statSync(path.dirname(sock)).mode & 0o777, 0o700);
  assert.ok(a.runtime.privatePaths().includes(path.dirname(sock)));
  a.runtime.stop('dev');
  assert.equal(fs.existsSync(path.dirname(sock)), false);
});
