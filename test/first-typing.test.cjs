'use strict';

/**
 * The first things typed into a newly started Claude (Ted's "/remote-control Ted", then his orientation). Typed while it
 * is still starting, the keys wait unread and arrive together, so Enter is read as part of a paste and the command runs
 * into the text after it (seen in two real team runs on 28 November).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { readyForFirstTyping, SESSION_START_WAIT_MS, FIRST_TYPING_QUIET_MS } = loadTs('src/shared/providerAutomation.ts');
const at = (over) => readyForFirstTyping({ hasOutput: true, lastOutputAt: 10_000, now: 10_000 + FIRST_TYPING_QUIET_MS, startedAt: 0, sessionStarted: true, ...over });

test('ready once its session has started and it has stopped drawing', () => {
  assert.equal(at({}), true);
  assert.equal(at({ now: 10_000 + FIRST_TYPING_QUIET_MS - 1 }), false, 'still drawing');
  assert.equal(at({ hasOutput: false }), false);
  assert.equal(at({ lastOutputAt: undefined }), false);
});

test('without a session announcement it is typed to only after long enough', () => {
  assert.equal(at({ sessionStarted: false }), false);
  assert.equal(at({ sessionStarted: false, startedAt: 10_000 + FIRST_TYPING_QUIET_MS - SESSION_START_WAIT_MS }), true);
  assert.equal(at({ sessionStarted: false, startedAt: 10_000 + FIRST_TYPING_QUIET_MS - SESSION_START_WAIT_MS + 1 }), false);
});

test('Ted\'s command and his orientation both wait for it', () => {
  const hook = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'src', 'hooks', 'useHive.ts'), 'utf8');
  const boot = hook.slice(hook.indexOf('const resumedGod = res.resumed === true;'), hook.indexOf('finally { bootGraceUntil.current[GOD_ID] = 0;'));
  assert.match(boot, /await settled\(\);\s*await submitToPty\(GOD_PTY, remoteCommand/);
  assert.match(boot, /await settled\(\);[\s\S]*await submitToPty\(GOD_PTY, INITIAL_GOD_PROMPT/);
});
