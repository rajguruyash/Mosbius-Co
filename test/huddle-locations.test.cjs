'use strict';

/**
 * The Huddle shows one location's agents at a time. The main window says which locations the floor has, which one it is on and
 * where each agent was added; the hub tags every card with its location, tells each location apart as on or off, remembers a
 * pick made in the Huddle until the app moves elsewhere, and sizes the compact window for what is showing, not for everyone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HuddleHub } = loadTs('src/main/huddleHub.ts');
const { NotificationService } = loadTs('src/main/notifyService.ts');
const { ActivityTracker } = loadTs('src/main/activityTracker.ts');
const { handleSignals } = loadTs('src/main/lifecycleWiring.ts');
const H = loadTs('src/shared/huddle.ts');
const L = loadTs('src/shared/locationRoster.ts');
const { CAST_BY_NAME } = loadTs('src/renderer/src/scene/office/cast.ts');

const world = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/assets/himym/world.json'), 'utf8'));
const infos = L.buildLocationInfos(world.order, world.locations, world.hq, CAST_BY_NAME);
const view = (current) => ({ current, locations: infos });
const T0 = 1_700_000_000_000;

/** The hub with just what these tests need: a clock, live processes, and an activity tracker fed by hook events. */
function rig() {
  const clock = T0;
  const ptys = new Map();
  const names = { a1: 'Marshall', a2: 'Lily', a3: 'Tracy', god: 'Ted' };
  const notifications = new NotificationService({
    now: () => clock, load: () => undefined, save: () => {}, showDesktop: () => 'shown', desktopSupported: () => true, playSound: () => true,
    strings: () => ({}), changed: () => {}, activate: () => {}, setTimeout: () => ({}), clearTimeout: () => {}
  });
  const tracker = new ActivityTracker({
    now: () => clock,
    onSignals: (agentId, signals, activity) => handleSignals({ notifications, agentRef: (id) => ({ id, name: names[id] ?? id, isGod: id === 'god' }), now: () => clock }, agentId, signals, activity)
  });
  const hub = new HuddleHub({
    now: () => clock, livePtys: () => [...ptys.values()], tracker, notifications, tasks: () => [], registry: () => ({}),
    controlSnapshot: () => ({ paused: false, halted: false }), setPaused: () => {}, ptyWrite: () => ({ ok: true }), killAgent: () => ({ ok: true }),
    toOwner: () => true, askOwner: async () => ({ ok: true }), validateAttachment: () => ({ ok: true }), broadcast: () => {},
    mode: () => ({ active: true, level: 'compact', selectedAgentId: null, dock: null }),
    setTimeout: () => ({}), clearTimeout: () => {}
  });
  const spawn = (id) => { ptys.set(`pty-${id}`, { id: `pty-${id}`, lastOutputAt: clock, hasOutput: true }); tracker.spawn(id); };
  const agent = (id, extra = {}) => ({ id, name: names[id] ?? id, character: 'marshall', accent: 'sky', ptyId: `pty-${id}`, ...extra });
  return { hub, tracker, spawn, agent };
}

/** The boss, Marshall on the rooftop, and Lily and Tracy at Ted's place. */
function crew() {
  const r = rig();
  for (const id of ['god', 'a1', 'a2', 'a3']) r.spawn(id);
  r.hub.setRoster(1, [
    r.agent('god', { isGod: true }), r.agent('a1', { location: 'rooftop' }),
    r.agent('a2', { location: 'apartment' }), r.agent('a3', { location: 'apartment' })
  ]);
  return r;
}
const byId = (s) => Object.fromEntries(s.locations.list.map((l) => [l.id, l]));

test('each card carries the location its agent was added at; the boss carries none, and there is no location row until the app reports its locations', () => {
  const r = crew();
  const s = r.hub.state();
  assert.deepEqual(s.agents.map((a) => [a.id, a.location]), [['god', undefined], ['a1', 'rooftop'], ['a2', 'apartment'], ['a3', 'apartment']]);
  assert.equal(s.locations, undefined);
  assert.equal(r.hub.hasLocations(), false);
  assert.equal(r.hub.visibleCount(), 4, 'with no locations reported, everyone shows');
});

test('once the app reports its locations the Huddle shows its own, and each location says whether anyone is there', () => {
  const r = crew();
  r.hub.setLocationView(1, view('rooftop'));
  const s = r.hub.state();
  assert.equal(s.locations.current, 'rooftop');
  assert.equal(s.locations.viewed, 'rooftop');
  assert.deepEqual(s.locations.list.map((l) => l.id), ['rooftop', 'apartment', 'maclarens', 'gnb', 'barney', 'columbia', 'lasertag']);
  const by = byId(s);
  assert.deepEqual([by.rooftop.on, by.rooftop.crew], [true, 1]);
  assert.deepEqual([by.apartment.on, by.apartment.crew], [true, 2]);
  for (const id of ['maclarens', 'gnb', 'barney', 'columbia', 'lasertag']) assert.deepEqual([by[id].on, by[id].crew], [false, 0], `${id} is off`);
  assert.equal(by.rooftop.boss.name, 'Robin');
  assert.equal(r.hub.hasLocations(), true);
  assert.equal(r.hub.visibleCount(), 2, 'the boss and the one added on the rooftop');
});

test('a pick in the Huddle changes what it shows, not the app, and lasts until the app moves to another location', () => {
  const r = crew();
  r.hub.setLocationView(1, view('rooftop'));
  assert.equal(r.hub.pickLocation('apartment'), true);
  let s = r.hub.state();
  assert.deepEqual([s.locations.viewed, s.locations.current], ['apartment', 'rooftop'], 'the app itself is not moved');
  assert.equal(r.hub.visibleCount(), 3, 'the boss, Lily and Tracy');
  // a pick that is not a location is refused and changes nothing
  assert.equal(r.hub.pickLocation('nowhere'), false);
  assert.equal(r.hub.state().locations.viewed, 'apartment');
  // the same report again does not undo a pick
  r.hub.setLocationView(1, view('rooftop'));
  assert.equal(r.hub.state().locations.viewed, 'apartment');
  // the app moves: the Huddle follows it again
  r.hub.setLocationView(1, view('gnb'));
  s = r.hub.state();
  assert.deepEqual([s.locations.viewed, s.locations.current], ['gnb', 'gnb']);
  assert.equal(r.hub.visibleCount(), 1, 'only the boss is at a location nobody was added to');
  // picking the app's own location, or nothing, is following it
  r.hub.pickLocation('apartment');
  r.hub.pickLocation('gnb');
  assert.equal(r.hub.state().locations.viewed, 'gnb');
  r.hub.pickLocation('apartment');
  r.hub.pickLocation(null);
  assert.equal(r.hub.state().locations.viewed, 'gnb');
});

test('somebody waiting for a person at another location shows on that location, so a request is never hidden behind one', () => {
  const r = crew();
  r.hub.setLocationView(1, view('rooftop'));
  r.tracker.hook('a2', { event: 'PreToolUse', tool: 'Bash', toolInput: { command: 'ls' } });
  r.tracker.hook('a2', { event: 'Notification', notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
  const s = r.hub.state();
  const by = byId(s);
  assert.equal(by.apartment.attention, 1);
  assert.equal(by.rooftop.attention, 0);
  assert.equal(s.agents.find((a) => a.id === 'a2').state, 'needs-approval', 'and the agent is still in the list the Huddle holds');
  assert.equal(r.hub.visibleCount(), 2, 'while the list on show is still the rooftop\'s');
});

test('what a main window reported goes when that window does, and a pick goes with it', () => {
  const r = crew();
  r.hub.setLocationView(1, view('rooftop'));
  r.hub.pickLocation('apartment');
  r.hub.dropSource(1);
  assert.equal(r.hub.hasLocations(), false);
  assert.equal(r.hub.state().locations, undefined);
  r.hub.setLocationView(2, view('gnb'));
  assert.equal(r.hub.state().locations.viewed, 'gnb', 'a new window starts without the old pick');
  // a window with no locations to report takes its view away
  r.hub.setLocationView(2, null);
  assert.equal(r.hub.hasLocations(), false);
});

test('the compact window makes room for the location row, and only for it', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1080 };
  for (const n of [0, 1, 2, 5, 9]) {
    assert.equal(H.levelSize('compact', n, wa, true).height, H.levelSize('compact', n, wa, false).height + H.COMPACT.locations, `${n} agents`);
  }
  assert.equal(H.levelSize('compact', 3, wa).height, H.levelSize('compact', 3, wa, false).height, 'the old call still means no row');
  assert.deepEqual(H.levelSize('expanded', 4, wa, true), H.levelSize('expanded', 4, wa, false));
  assert.deepEqual(H.levelSize('agent', 4, wa, true), H.levelSize('agent', 4, wa, false));
  // and never more than the screen
  assert.ok(H.levelSize('compact', 40, { x: 0, y: 0, width: 800, height: 300 }, true).height <= 300);
});

test('a roster keeps an agent\'s location only when it is a plain location id, and never gives the boss one', () => {
  const [a, b, c, d] = H.validateRoster([
    { id: 'a1', name: 'Marshall', location: 'rooftop' },
    { id: 'a2', name: 'Lily', location: '../etc' },
    { id: 'god', name: 'Ted', isGod: true, location: 'gnb' },
    { id: 'a4', name: 'Tracy', location: 'x'.repeat(41) }
  ]);
  assert.equal(a.location, 'rooftop');
  assert.equal(b.location, undefined);
  assert.equal(c.location, undefined);
  assert.equal(d.location, undefined);
});

test('a location view from the main window is trusted only when it is well formed and its current location is one of its own', () => {
  const ok = H.validateLocationView({ current: 'rooftop', locations: infos });
  assert.equal(ok.current, 'rooftop');
  assert.equal(ok.locations.length, 7);
  assert.deepEqual(ok.locations[0], { id: 'rooftop', label: 'Rooftop', boss: { name: 'Robin', character: 'robin' } });
  assert.equal(H.validateLocationView(null), null);
  assert.equal(H.validateLocationView({ current: 'rooftop' }), null);
  assert.equal(H.validateLocationView({ current: 'nowhere', locations: infos }), null, 'the current location must be one of them');
  assert.equal(H.validateLocationView({ current: '../x', locations: infos }), null);
  const messy = H.validateLocationView({
    current: 'gnb',
    locations: [{ id: 'gnb', label: 'GNB', boss: { name: 'Arthur', character: 'arthur' } }, { id: 'gnb', label: 'again', boss: { name: 'x', character: 'y' } },
      { id: 'bad id', boss: { name: 'x', character: 'y' } }, { id: 'noboss' }, 7, null]
  });
  assert.deepEqual(messy.locations.map((l) => l.id), ['gnb'], 'a duplicate, a bad id, a location with no boss and junk are dropped');
  assert.equal(H.validateLocationView({ current: 'a', locations: Array.from({ length: 40 }, (_, i) => ({ id: i === 0 ? 'a' : `l${i}`, boss: { name: 'n', character: 'c' } })) }).locations.length, 16);
});
