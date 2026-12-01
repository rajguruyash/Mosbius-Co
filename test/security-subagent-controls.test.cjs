'use strict';

/**
 * Operator controls reach an agent's own subagents, at any depth.
 *
 * Claude Code and Codex send a subagent's id in `agent_id`. The app's controls (block, Pause, Halt, the loop breaker)
 * are keyed by the id the app gave the process, so the hook script must label every event with that id. And a
 * subagent's events must not be mistaken for the agent's own turn: its session id, steer notes, "finished" and idle.
 *
 * Runs the hook script the app really writes, against the real hook server and controls. No CLI is needed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
const banners = [];
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { constructor(o) { this.o = o; } show() { banners.push(this.o); } static isSupported() { return true; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { ControlRegistry } = loadTs('src/main/control.ts');
const { CircuitBreaker } = loadTs('src/main/breaker.ts');
const hookEvents = loadTs('src/shared/hookEvents.ts');

async function rig(t, { provider = 'claude' } = {}) {
  // a short folder: a unix socket path may only be about 100 characters
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sub-')));
  const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home; // the provider setup must not read or write the real home folder
  const hive = new HiveManager(() => home);
  const injected = await hive.ensureAgent({ id: 'boss', name: 'Ted', provider, cwd: home, isGod: true });
  const control = new ControlRegistry();
  const breaker = new CircuitBreaker(() => ({ enabled: true, repeatedToolLimit: 3 }));
  const observed = [];
  const emitted = [];
  const server = new HookServer(hive, () => ({ send: (channel, payload) => emitted.push([channel, payload]) }), () => ({ notifications: true }), control, breaker, (id) => (id === 'boss' ? 'keep the standing goal' : null));
  server.setObserver((id, h) => observed.push([id, h.event]));
  server.start();
  for (let i = 0; i < 60 && !server.health().listening; i++) await new Promise((r) => setTimeout(r, 50));
  t.after(() => {
    server.stop();
    process.env.HOME = realHome.HOME; process.env.USERPROFILE = realHome.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });
  // where the app wrote the hook script, taken from the command it configured, so the test follows the app
  const command = provider === 'claude'
    ? JSON.parse(fs.readFileSync(injected.args[injected.args.indexOf('--settings') + 1], 'utf8')).hooks.PreToolUse[0].hooks[0].command
    : JSON.parse(/command = (".*cth-hook\.cjs.*")\n/.exec(fs.readFileSync(path.join(injected.env.CODEX_HOME, 'config.toml'), 'utf8'))[1]);
  const shim = (/"([^"]*cth-hook\.cjs)"/.exec(command) ?? /(\S*cth-hook\.cjs)/.exec(command))[1];
  const sock = injected.env.HIVE_SOCK;
  /** Run the app's real hook script the way a CLI does, and return its parsed answer. */
  const hook = (payload) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shim], { env: { PATH: process.env.PATH, AGENT_ID: 'boss', HIVE_SOCK: sock } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => { try { resolve(out.trim() ? JSON.parse(out) : {}); } catch (e) { reject(new Error(`unreadable hook answer: ${out}`)); } });
    child.stdin.end(JSON.stringify(payload));
  });
  const sub = (extra, depth = 'sub-1') => hook({ agent_id: depth, agent_type: 'general-purpose', session_id: provider === 'codex' ? `thread-${depth}` : 'main-session', cwd: home, ...extra });
  const main = (extra) => hook({ session_id: 'main-session', cwd: home, ...extra });
  return { home, hive, control, breaker, server, observed, emitted, hook, sub, main };
}
const denied = (answer) => answer?.hookSpecificOutput?.permissionDecision === 'deny';

for (const provider of ['claude', 'codex']) {
  test(`${provider}: a tool block applies to a subagent and to a subagent's subagent`, async (t) => {
    const r = await rig(t, { provider });
    r.control.gateTool('boss', 'Bash', true);
    assert.equal(denied(await r.main({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } })), true, 'the agent itself');
    assert.equal(denied(await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } })), true, 'its subagent');
    assert.equal(denied(await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, 'sub-of-sub')), true, 'a nested subagent');
    assert.equal(denied(await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/x' } })), false, 'a tool that is not blocked still runs');
  });

  test(`${provider}: Pause refuses a subagent's tool calls until Resume`, async (t) => {
    const r = await rig(t, { provider });
    r.control.pause('boss', true);
    assert.equal(denied(await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} })), true);
    r.control.resume('boss');
    assert.equal(denied(await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} })), false);
  });
}

test('a subagent\'s events do not become the agent\'s own: resume id, steer note, standing goal, "finished"', async (t) => {
  const r = await rig(t, { provider: 'codex' }); // Codex subagents have their own session id
  await r.main({ hook_event_name: 'SessionStart', transcript_path: '/tmp/main.jsonl' });
  assert.equal(r.hive.lastSession('boss'), 'main-session');
  r.control.steer('boss', 'a note for the agent itself');
  banners.length = 0; r.observed.length = 0;
  const answers = [];
  answers.push(await r.sub({ hook_event_name: 'SessionStart', transcript_path: '/tmp/child.jsonl' }));
  answers.push(await r.sub({ hook_event_name: 'UserPromptSubmit', prompt: 'task for the helper' }));
  answers.push(await r.sub({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }));
  answers.push(await r.sub({ hook_event_name: 'SubagentStop' }));
  answers.push(await r.sub({ hook_event_name: 'Stop' }));
  assert.equal(r.hive.lastSession('boss'), 'main-session', 'the session to resume is still the agent\'s');
  assert.equal(JSON.stringify(answers).includes('a note for the agent itself'), false, 'the steer note was not handed to the helper');
  assert.equal(JSON.stringify(answers).includes('keep the standing goal'), false, 'nor the standing goal');
  assert.equal(r.control.snapshot('boss').pendingSteers, 1, 'the note is still waiting for the agent');
  assert.deepEqual(banners, [], 'a helper finishing is not announced as the agent finishing');
  assert.deepEqual([...new Set(r.observed.map(([, e]) => e))].sort(), ['PostToolUse', 'SubagentStop'], 'only the helper\'s activity is observed, never its turn boundaries');
  assert.ok(r.observed.every(([id]) => id === 'boss'), 'and it is attributed to the agent');
});

test('the interface is told which events came from a subagent, and only the agent\'s own Stop ends its turn', async (t) => {
  const r = await rig(t);
  await r.sub({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} });
  await r.sub({ hook_event_name: 'SubagentStop' });
  const events = r.emitted.filter(([c]) => c === 'hive:hookEvent').map(([, p]) => p);
  assert.deepEqual(events.map((e) => [e.agentId, e.event, e.subagent === true]), [['boss', 'PreToolUse', true], ['boss', 'SubagentStop', true]]);
  assert.ok(events.every((e) => hookEvents.validateHookEvent(e)));
  assert.equal(hookEvents.endsAgentTurn({ event: 'Stop' }), true);
  assert.equal(hookEvents.endsAgentTurn({ event: 'Stop', subagent: true }), false);
  assert.equal(hookEvents.endsAgentTurn({ event: 'SubagentStop', subagent: true }), false);
  assert.equal(hookEvents.endsAgentTurn({ event: 'SubagentStop' }), true, 'a bridge that reports it as the agent\'s own keeps its behaviour');
});

test('the loop breaker counts each thread by itself, and counts a subagent\'s loop against the agent', async (t) => {
  const r = await rig(t);
  const read = (depth) => r.sub({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/same' } }, depth);
  const beat = () => r.breaker.tick([{ agentId: 'boss', sample: null, progressing: true }], Date.now())[0].state;
  // three helpers each reading the same file once is not a loop
  await read('sub-a'); await read('sub-b'); await read('sub-c');
  assert.doesNotMatch(beat().reason, /looping/);
  // one helper repeating itself is, even while another does something else in between
  await read('sub-a'); await r.sub({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, 'sub-b'); await read('sub-a');
  assert.match(beat().reason, /looping/);
});

test('a block holds under the name another CLI gives the same tool', () => {
  const control = new ControlRegistry();
  control.gateTool('a', 'Bash', true);
  control.gateTool('b', 'Edit', true);
  assert.equal(control.toolDecision('a', 'run_shell_command').deny, true);
  assert.equal(control.toolDecision('a', 'read_file').deny, false);
  assert.equal(control.toolDecision('b', 'apply_patch').deny, true);
  assert.equal(control.toolDecision('b', 'replace').deny, true);
  assert.equal(control.toolDecision('b', 'Read').deny, false);
});
