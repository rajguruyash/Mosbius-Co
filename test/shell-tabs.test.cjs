'use strict';

/** Which of the person's own shells each agent's panel has open, and which one it shows. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const tabs = () => loadTs('src/renderer/src/store/shellTabs.ts');

test('shells are numbered per agent and shown as they open', () => {
  const { NO_SHELLS, addShell } = tabs();
  let s = addShell(NO_SHELLS, 'a', 'shell-1');
  s = addShell(s, 'a', 'shell-2');
  s = addShell(s, 'b', 'shell-3');
  assert.deepEqual(s.byAgent.a, [{ id: 'shell-1', n: 1 }, { id: 'shell-2', n: 2 }]);
  assert.deepEqual(s.byAgent.b, [{ id: 'shell-3', n: 1 }]);
  assert.equal(s.shown.a, 'shell-2');
  assert.equal(s.shown.b, 'shell-3');
});

test('closing one shows its neighbour, and closing the last shows the agent again', () => {
  const { NO_SHELLS, addShell, removeShell, showShell } = tabs();
  let s = ['shell-1', 'shell-2', 'shell-3'].reduce((acc, id) => addShell(acc, 'a', id), NO_SHELLS);
  s = showShell(s, 'a', 'shell-2');
  s = removeShell(s, 'a', 'shell-2');
  assert.equal(s.shown.a, 'shell-1');
  s = removeShell(s, 'a', 'shell-3');
  assert.equal(s.shown.a, 'shell-1', 'closing one that is not shown changes nothing shown');
  s = removeShell(s, 'a', 'shell-1');
  assert.equal(s.shown.a, undefined);
  assert.equal(s.byAgent.a, undefined);
  assert.equal(addShell(s, 'a', 'shell-4').byAgent.a[0].n, 1);
});

test('the agent\'s own terminal can be shown again, and an unknown shell cannot', () => {
  const { NO_SHELLS, addShell, showShell, removeShell } = tabs();
  let s = addShell(NO_SHELLS, 'a', 'shell-1');
  assert.equal(showShell(s, 'a', undefined).shown.a, undefined);
  assert.equal(showShell(s, 'a', 'shell-9'), s);
  assert.equal(removeShell(s, 'a', 'shell-9'), s);
  assert.equal(removeShell(s, 'z', 'shell-1'), s);
});

test('a shell id is new each time and of the form the app accepts', () => {
  const { newShellId } = tabs();
  const { isUserShellId } = loadTs('src/main/userShell.ts');
  const ids = new Set(Array.from({ length: 200 }, newShellId));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.ok(isUserShellId(id), id);
});
