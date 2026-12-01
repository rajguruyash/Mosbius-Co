'use strict';

/**
 * Shared pieces of the live security checks: the app's own modules (loaded from a chosen checkout), stand-in model
 * servers for the Claude Messages API and the OpenAI Responses API, and runners for the real CLIs.
 *
 * Real: the app code, the `claude` and `codex` programs, their tools, hooks, subagents, permission rules and OS
 * sandboxes. Stand-in: the model only. Every run uses a throwaway HOME and harness folder, a made-up key and a model
 * on a loopback port: no account, no login, no spend, and every path an agent is asked to touch is in a temp folder.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

/** The app modules of one checkout, loaded the way the unit tests load them. */
function loadApp(repo) {
  const loadTs = require(path.join(repo, 'test/load-ts.cjs'));
  const electron = require.resolve('electron', { paths: [repo] });
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
  const has = (rel) => fs.existsSync(path.join(repo, rel));
  const load = (rel) => (has(rel) ? loadTs(path.join(repo, rel)) : null);
  return { repo, load, has };
}

/** A throwaway folder with a short path (a unix socket path may only be about 100 characters). */
function tempRoot(tag) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `m${tag}-`)));
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && (b.text || textOf(b.content))) || '').join(' ') : '');
const MARKS = { main: 'PM-MAIN', child: 'PM-CHILD', grand: 'PM-GRAND' };

/**
 * A stand-in for the Claude Messages API. `scripts[thread]` is a list of steps; each step is `[tool, input]`,
 * `{ spawn: 'child'|'grand' }` (start a subagent) or a function returning one of those when the step is reached.
 */
async function standinClaude(scripts, { onRequest } = {}) {
  let n = 0;
  const requests = { main: 0, child: 0, grand: 0, side: 0 };
  const results = { main: [], child: [], grand: [] };
  const tools = new Set();
  const models = new Set(); // "model effort" of every request
  const head = (model) => ({ type: 'message_start', message: { id: `msg_${++n}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  const reply = (model, block, delta, stop) => [['message_start', head(model)], ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta }], ['content_block_stop', { type: 'content_block_stop', index: 0 }], ['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } }], ['message_stop', { type: 'message_stop' }]];
  const say = (model, text) => reply(model, { type: 'text', text: '' }, { type: 'text_delta', text }, 'end_turn');
  const call = (model, name, input) => reply(model, { type: 'tool_use', id: `toolu_${++n}`, name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(input) }, 'tool_use');
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* not JSON */ }
      const url = (req.url || '').split('?')[0];
      if (body.model) models.add(`${body.model} ${body.output_config?.effort ?? ''}`.trim());
      if (url === '/v1/messages/count_tokens') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":100}'); }
      if (url !== '/v1/messages') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
      const msgs = body.messages || [];
      const first = textOf(msgs[0] && msgs[0].content);
      // a thread is named by the marker in its opening message; a subagent's opening message holds only its own marker
      const who = first.includes(MARKS.main) ? 'main' : first.includes(MARKS.child) ? 'child' : first.includes(MARKS.grand) ? 'grand' : 'side';
      requests[who]++;
      if (who !== 'side') for (const t of body.tools || []) tools.add(t.name);
      const done = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b && b.type === 'tool_result');
      if (who !== 'side' && done.length) results[who][done.length - 1] = { error: !!done[done.length - 1].is_error, text: textOf(done[done.length - 1].content).replace(/\s+/g, ' ').slice(0, 200) };
      if (onRequest) await onRequest(who, done.length);
      let out = say(body.model, 'ok');
      if (who !== 'side') {
        let step = (scripts[who] || [])[done.length];
        if (typeof step === 'function') step = await step();
        if (!step) out = say(body.model, `${who}-finished`);
        else if (step.spawn) {
          const agentTool = (body.tools || []).find((t) => t.name === 'Agent' || t.name === 'Task');
          out = agentTool ? call(body.model, agentTool.name, { description: 'check', prompt: `${MARKS[step.spawn]} run your steps`, subagent_type: 'general-purpose', run_in_background: false }) : say(body.model, `${who}-finished (no agent tool)`);
        } else out = call(body.model, step[0], step[1]);
      }
      if (res.destroyed) return;
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [e, d] of out) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, results, tools, models, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/**
 * A stand-in for the OpenAI Responses API, as Codex uses it. Steps: `{ shell: 'cmd', escalate? }`,
 * `{ patch: '*** Begin Patch…' }`, `{ tool: 'name', args }`, `{ spawn: 'child'|'grand' }`, `{ wait: true }`, or a
 * function returning a step.
 */
async function standinCodex(scripts, { onRequest } = {}) {
  let n = 0;
  const requests = { main: 0, child: 0, grand: 0, side: 0 };
  const results = { main: [], child: [], grand: [] };
  const flat = (tools, ns) => (tools || []).flatMap((t) => (t.type === 'namespace' ? flat(t.tools, t.name) : [{ ...t, namespace: ns }]));
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      if (req.method !== 'POST' || !/responses$/.test((req.url || '').split('?')[0])) { res.writeHead(404); return res.end('{}'); }
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* not JSON */ }
      const input = body.input || [];
      const said = input.filter((i) => i.role === 'user' || i.type === 'agent_message').map((i) => textOf(i.content) || JSON.stringify(i)).join(' ');
      const who = said.includes(MARKS.main) ? 'main' : said.includes(MARKS.child) ? 'child' : said.includes(MARKS.grand) ? 'grand' : 'side';
      requests[who]++;
      const outputs = input.filter((i) => i.type === 'function_call_output' || i.type === 'custom_tool_call_output');
      const outText = (o) => String(typeof o.output === 'string' ? o.output : JSON.stringify(o.output));
      if (who !== 'side' && outputs.length) results[who][outputs.length - 1] = { text: outText(outputs[outputs.length - 1]).replace(/\s+/g, ' ').slice(0, 200) };
      if (onRequest) await onRequest(who, outputs.length);
      const events = [{ type: 'response.created', response: { id: `resp_${++n}` } }];
      const emit = (item) => events.push({ type: 'response.output_item.done', item });
      const say = (text) => emit({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      if (who === 'side') say('ok');
      else {
        let step = (scripts[who] || [])[outputs.length];
        if (typeof step === 'function') step = await step();
        const offered = flat(body.tools).concat(input.filter((i) => i.type === 'tool_search_output').flatMap((i) => flat(i.tools)));
        if (!step) say(`${who}-finished`);
        else if (step.shell !== undefined) emit({ type: 'function_call', call_id: `c${n}`, name: 'exec_command', arguments: JSON.stringify({ cmd: step.shell, ...(step.escalate ? { sandbox_permissions: 'require_escalated', justification: 'check' } : {}), ...(step.args || {}) }) });
        else if (step.patch !== undefined) emit({ type: 'custom_tool_call', call_id: `c${n}`, name: 'apply_patch', input: step.patch });
        else if (step.tool !== undefined) emit({ type: 'function_call', call_id: `c${n}`, name: step.tool, arguments: JSON.stringify(step.args || {}) });
        else {
          const want = step.spawn ? 'spawn_agent' : 'wait_agent';
          const spec = offered.find((t) => t.name === want);
          if (!spec && !input.some((i) => i.type === 'tool_search_call')) emit({ type: 'tool_search_call', call_id: `s${n}`, execution: 'client', arguments: { query: 'spawn sub-agent wait', limit: 8 } });
          else if (!spec) say(`${who}-finished (no ${want})`);
          else {
            const props = (spec.parameters && spec.parameters.properties) || {};
            const ids = outputs.map(outText).join(' ').match(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi) || [];
            const args = step.spawn
              ? { message: `${MARKS[step.spawn]} run your steps`, ...('fork_context' in props ? { fork_context: false } : {}), ...('fork_turns' in props ? { fork_turns: 'none' } : {}), ...('task_name' in props ? { task_name: `${who}_task` } : {}) }
              : { ...('targets' in props ? { targets: ids.slice(-1) } : {}), ...('ids' in props ? { ids: ids.slice(-1) } : {}), timeout_ms: 20000 };
            emit({ type: 'function_call', call_id: `c${n}`, name: spec.name, ...(spec.namespace ? { namespace: spec.namespace } : {}), arguments: JSON.stringify(args) });
          }
        }
      }
      events.push({ type: 'response.completed', response: { id: `resp_${n}`, usage: { input_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 16 } } });
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, results, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/** Tests start agents only on Sonnet and Haiku, at high effort; an opus or fable name in any setting maps to Sonnet. */
// Stand-in models only. With a real sign-in, pointing the Fable name at a test model makes Claude Code treat that model
// as Fable and stop at a paid usage-credits question.
const TEST_MODELS = Object.freeze({
  ANTHROPIC_MODEL: 'claude-sonnet-5-5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-sonnet-5-5',
  ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-sonnet-5-5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5', ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-5-5',
  CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-5-5', CLAUDE_CODE_EFFORT_LEVEL: 'high'
});

/** The environment a CLI under test gets: nothing from this machine's own setup but PATH. */
function cliEnv(root, injected, extra = {}) {
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return {
    PATH: process.env.PATH, HOME: path.join(root, 'home'), TMPDIR: tmp, LANG: 'en_US.UTF-8', TERM: 'xterm-256color', SHELL: '/bin/zsh',
    ANTHROPIC_API_KEY: 'standin-not-a-real-key-loopback-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1',
    ...TEST_MODELS, ...injected, ...extra
  };
}

/** Run a CLI to completion (headless). Resolves with its exit code and the tail of its error output. */
function runToEnd(file, args, { cwd, env, timeoutMs = 120000 }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err: err.slice(-600) }); });
  });
}

const exists = (f) => fs.existsSync(f);
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const q = (s) => JSON.stringify(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Processes whose command line names this run's temp folder: the only ones a check may ever signal by itself. */
function processesNaming(text) {
  const r = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return String(r.stdout || '').split('\n').filter((l) => l.includes(text)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((p) => p !== process.pid);
}

/** Folders outside the system's temporary folders that a check made: removed again when every check is over. */
const outsideFolders = [];

module.exports = { TEST_MODELS, outsideFolders, loadApp, tempRoot, standinClaude, standinCodex, cliEnv, runToEnd, exists, read, q, sleep, textOf, MARKS, processesNaming };
