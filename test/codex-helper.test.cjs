'use strict';

/** The one program a jailed Codex may start (native/codexjail): the app's hooks and the command server, nothing else. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildCodexHelper } = require('../tools/build-native.cjs');

const mac = process.platform === 'darwin';
const dir = mac ? fs.mkdtempSync('/tmp/mv-es-helper-') : null;
const helper = mac ? buildCodexHelper(path.join(dir, 'helper'), { arches: [process.arch === 'x64' ? 'x86_64' : 'arm64'] }) : null;
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
const TOKEN = 'a1'.repeat(16);

const run = (args, input = '') => new Promise((resolve) => {
  const child = spawn(helper, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => resolve({ code, out, err }));
  // A helper that gives up at once may be gone before a busy machine writes to it: its exit code is what counts.
  child.stdin.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
  child.stdin.end(input);
});
/** A stand-in for the app: records what arrived, answers with `reply`. */
async function app(reply) {
  const sock = path.join(dir, `a b ${Math.random().toString(36).slice(2, 8)}.sock`);
  const seen = [];
  const server = net.createServer({ allowHalfOpen: true }, (c) => {
    let text = '';
    c.on('data', (d) => { text += d; if (reply === 'echo' && text.includes('\n')) { c.write(text.slice(text.indexOf('\n') + 1)); text = text.slice(0, text.indexOf('\n') + 1); c.end(); } });
    c.on('end', () => { seen.push(text); if (reply !== 'echo') c.end(reply ?? ''); });
  });
  await new Promise((r) => server.listen(sock, r));
  return { sock, seen, close: () => server.close() };
}

test('a hook goes to the app and its answer comes back', { skip: !mac }, async () => {
  const a = await app('{"hookSpecificOutput":{}}');
  const r = await run(['-lc', `mosbius-hook ${TOKEN} PreToolUse ${a.sock}`], '{"tool_name":"Bash"}');
  a.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '{"hookSpecificOutput":{}}');
  assert.equal(a.seen[0], `hook ${TOKEN} PreToolUse\n{"tool_name":"Bash"}`);
});

test('a tool check with no answer refuses the call; other events pass', { skip: !mac }, async () => {
  const gone = await run(['-lc', `mosbius-hook ${TOKEN} PreToolUse ${path.join(dir, 'nobody.sock')}`], '{}');
  assert.equal(gone.code, 2);
  assert.match(gone.err, /not allowed to run/);
  const silent = await app('');
  assert.equal((await run(['-lc', `mosbius-hook ${TOKEN} PreToolUse ${silent.sock}`], '{}')).code, 2);
  assert.equal((await run(['-lc', `mosbius-hook ${TOKEN} Stop ${silent.sock}`], '{}')).code, 0);
  silent.close();
});

test('it runs nothing else, and a bad token goes nowhere', { skip: !mac }, async () => {
  const a = await app('{}');
  for (const args of [['-lc', 'touch /tmp/x'], ['-lc', `mosbius-hook ${TOKEN} PreToolUse ${a.sock}; touch /tmp/x`], ['-lc', `mosbius-hook short PreToolUse ${a.sock}`], ['-lc', `mosbius-hook ${TOKEN} PreToolUse relative.sock`], ['-c', 'ls'], ['bridge', a.sock, 'short'], ['bridge', a.sock], []]) {
    assert.equal((await run(args)).code, 126, args.join(' '));
  }
  a.close();
  assert.deepEqual(a.seen, []);
});

test('the bridge carries the command server\'s words both ways', { skip: !mac }, async () => {
  const a = await app('echo');
  const r = await run(['bridge', a.sock, TOKEN], '{"jsonrpc":"2.0"}\n');
  a.close();
  assert.equal(r.out, '{"jsonrpc":"2.0"}\n');
  assert.match(a.seen[0], new RegExp(`^bridge ${TOKEN}\\n`));
  assert.equal((await run(['bridge', path.join(dir, 'nobody'), TOKEN])).code, 111);
});
