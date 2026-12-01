'use strict';

/**
 * A terminal of the person's own, opened from an agent's panel: their shell, in the folder the agent is working in,
 * asked for only by the app's window, and never counted as one of the agents' terminals.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const POSIX = process.platform !== 'win32';
const shells = () => loadTs('src/main/userShell.ts');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(25); } return false; }
const folder = (t, name = 'w') => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `md-shell-${name}-`))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

function deps(over = {}) {
  const spawned = [];
  return {
    spawned,
    terminals: () => [], agentOf: () => undefined, recordedFolder: () => undefined,
    spawn: (opts) => { spawned.push(opts); return { ok: true }; },
    platform: 'darwin', env: { SHELL: '/bin/sh' },
    ...over
  };
}

test('only a well-formed request for a new shell is taken', (t) => {
  const { openUserShell } = shells();
  const here = folder(t);
  const d = deps({ recordedFolder: () => here, terminals: () => [{ id: 'shell-11111111', cwd: here }] });
  for (const request of [undefined, null, 'shell-abcdefgh', {}, { id: 'shell-abcdefgh' }, { agentId: 'a' },
    { id: 'pty-a', agentId: 'a' }, { id: 'shell-', agentId: 'a' }, { id: 'shell-../../x', agentId: 'a' }, { id: 'shell-ABCDEFGH', agentId: 'a' },
    { id: 'shell-abcdefgh', agentId: '' }, { id: 'shell-abcdefgh', agentId: 7 }, { id: 'shell-11111111', agentId: 'a' }]) {
    assert.equal(openUserShell(d, request).ok, false, JSON.stringify(request));
  }
  assert.equal(d.spawned.length, 0);
});

test('the shell opens where the agent is working: its running terminal, else the folder recorded for it', (t) => {
  const { openUserShell } = shells();
  const running = folder(t, 'running'), recorded = folder(t, 'recorded'), other = folder(t, 'other');
  const terminals = () => [{ id: 'pty-mate', cwd: running }, { id: 'pty-else', cwd: other }, { id: 'worker-1', cwd: other }];
  const agentOf = (id) => ({ 'pty-mate': 'mate', 'pty-else': 'else', 'worker-1': 'worker-1' })[id];
  const d = deps({ terminals, agentOf, recordedFolder: () => recorded });
  assert.deepEqual(openUserShell(d, { id: 'shell-aaaaaaaa', agentId: 'mate', ptyId: 'pty-mate' }), { ok: true, id: 'shell-aaaaaaaa', cwd: running });
  // another agent's terminal is not taken for this one's, whatever the request says
  assert.equal(openUserShell(d, { id: 'shell-bbbbbbbb', agentId: 'mate', ptyId: 'pty-else' }).cwd, recorded);
  assert.equal(openUserShell(d, { id: 'shell-cccccccc', agentId: 'mate' }).cwd, recorded);
  assert.equal(openUserShell(d, { id: 'shell-dddddddd', agentId: 'worker-1', ptyId: 'worker-1' }).cwd, other);
  assert.equal(openUserShell(d, { id: 'shell-eeeeeeee', agentId: 'mate', cwd: other, ptyId: 'pty-gone' }).cwd, recorded, 'a folder in the request is ignored');
  assert.deepEqual(d.spawned[0], { id: 'shell-aaaaaaaa', cwd: running, command: '/bin/sh', args: ['-l'], cols: undefined, rows: undefined, userShell: true });
});

test('a missing folder is said plainly, and nothing is started', (t) => {
  const { openUserShell } = shells();
  const gone = path.join(folder(t), 'gone');
  assert.match(openUserShell(deps({ recordedFolder: () => gone }), { id: 'shell-aaaaaaaa', agentId: 'a' }).error, /is not there/);
  assert.match(openUserShell(deps(), { id: 'shell-aaaaaaaa', agentId: 'a' }).error, /no folder/i);
  const file = path.join(folder(t), 'f');
  fs.writeFileSync(file, '');
  assert.equal(openUserShell(deps({ recordedFolder: () => file }), { id: 'shell-aaaaaaaa', agentId: 'a' }).ok, false);
});

test('the person\'s own shell, as a login shell', () => {
  const { userShellCommand } = shells();
  assert.deepEqual(userShellCommand('darwin', { SHELL: '/bin/sh' }), { command: '/bin/sh', args: ['-l'] });
  assert.deepEqual(userShellCommand('darwin', {}), { command: '/bin/zsh', args: ['-l'] });
  assert.deepEqual(userShellCommand('darwin', { SHELL: '/no/such/shell' }), { command: '/bin/zsh', args: ['-l'] });
  assert.deepEqual(userShellCommand('linux', {}), { command: '/bin/bash', args: ['-l'] });
  assert.deepEqual(userShellCommand('win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }), { command: 'C:\\Windows\\system32\\cmd.exe', args: [] });
  assert.deepEqual(userShellCommand('win32', {}), { command: 'cmd.exe', args: [] });
});

test('a real shell starts in that folder, is typed into, and is no agent\'s terminal', { skip: !POSIX }, async (t) => {
  const { openUserShell } = shells();
  const { PtyManager } = loadTs('src/main/pty.ts');
  const manager = new PtyManager();
  t.after(() => manager.killAll());
  const here = folder(t, 'it is here');
  const sent = [];
  const window = { send: (channel, payload) => sent.push([channel, payload]), isDestroyed: () => false };
  const exits = [];
  manager.setExitHandler((id, code) => exits.push([id, code]));
  assert.equal(manager.spawn({ id: 'pty-mate', cwd: here, command: '/bin/sh', args: ['-c', 'sleep 5'] }, window).ok, true);
  const opened = openUserShell({
    terminals: () => manager.listAll(), agentOf: () => 'mate', recordedFolder: () => undefined,
    spawn: (opts) => manager.spawn(opts, window), platform: process.platform, env: { SHELL: '/bin/sh' }
  }, { id: 'shell-abcdefgh', agentId: 'mate', ptyId: 'pty-mate', cols: 90, rows: 20 });
  assert.equal(opened.ok, true, opened.error);
  assert.deepEqual(manager.list().map((p) => p.id), ['pty-mate'], 'not counted among the agents\' terminals');
  assert.deepEqual(manager.listAll().map((p) => [p.id, !!p.userShell]).sort(), [['pty-mate', false], ['shell-abcdefgh', true]]);
  const output = () => sent.filter(([c]) => c === 'pty:data:shell-abcdefgh').map(([, d]) => d).join('');
  manager.write('shell-abcdefgh', 'pwd > where.txt && echo done-$((6*7))\r');
  assert.ok(await until(() => /done-42/.test(output())), output().slice(-300));
  assert.equal(fs.readFileSync(path.join(here, 'where.txt'), 'utf8').trim(), here);
  manager.write('shell-abcdefgh', 'exit\r');
  assert.ok(await until(() => exits.some(([id]) => id === 'shell-abcdefgh')), 'its end is reported');
  assert.ok(sent.some(([c, d]) => c === 'pty:exit:shell-abcdefgh' && d.exitCode === 0));
  assert.deepEqual(manager.listAll().map((p) => p.id), ['pty-mate']);
});

test('the app takes the request only from its own window, and keeps a folder holding a shell', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  const handler = index.slice(index.indexOf("ipcMain.handle('shell:open'"), index.indexOf("ipcMain.handle('shell:open'") + 400);
  assert.match(handler, /if \(!fromAppPage\(evt\)\) return FORBIDDEN;/);
  assert.match(index.slice(index.indexOf('function terminalIn('), index.indexOf('function terminalIn(') + 200), /ptyManager\.listAll\(\)/);
});
