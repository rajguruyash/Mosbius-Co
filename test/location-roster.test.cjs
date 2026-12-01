'use strict';

/**
 * Every location has its own roster. The boss is at all of them, cast as the local character (Ted at Ted's place, Robin on the
 * rooftop); the crew is whoever was added while that location was open; a location nobody was added to is off. These are the
 * rules the agent row under the floor and the Huddle both apply, tested against the world file the floor really reads.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const L = loadTs('src/shared/locationRoster.ts');
const world = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/assets/himym/world.json'), 'utf8'));
const { CAST_BY_NAME } = loadTs('src/renderer/src/scene/office/cast.ts');

const infos = L.buildLocationInfos(world.order, world.locations, world.hq, CAST_BY_NAME);
const boss = { id: 'boss', name: 'Michael', character: 'ted', isGod: true };
const agent = (id, name, character) => ({ id, name, character });

test('the floor has seven locations, in the order of its tabs, each with the boss it really casts', () => {
  assert.deepEqual(infos.map((l) => l.id), ['rooftop', 'apartment', 'maclarens', 'gnb', 'barney', 'columbia', 'lasertag']);
  const bossOf = Object.fromEntries(infos.map((l) => [l.id, l.boss.name]));
  assert.deepEqual(bossOf, { rooftop: 'Robin', apartment: 'Ted', maclarens: 'Carl', gnb: 'Arthur', barney: 'Barney', columbia: 'Ted', lasertag: 'Barney' });
  assert.equal(infos.find((l) => l.id === 'rooftop').boss.character, 'robin');
  // the names are the ones on the tabs
  assert.deepEqual(infos.map((l) => l.label), ['Rooftop', 'Ted’s place', 'MacLaren’s', 'GNB', 'Barney’s', 'Columbia', 'Laser tag']);
});

test('a location\'s roster is its boss and the agents added there, nobody else', () => {
  const locations = { marshall: 'rooftop', lily: 'apartment', tracy: 'apartment' };
  const agents = [boss, agent('marshall', 'Marshall', 'marshall'), agent('lily', 'Lily', 'lily'), agent('tracy', 'Tracy', 'tracy')];
  const ids = (loc) => L.rosterAt(agents, locations, loc).map((a) => a.id);
  assert.deepEqual(ids('rooftop'), ['boss', 'marshall']);
  assert.deepEqual(ids('apartment'), ['boss', 'lily', 'tracy']);
  assert.deepEqual(ids('gnb'), ['boss'], 'a location nobody was added to has only its boss');
  assert.deepEqual(L.rosterAt(agents, locations, 'rooftop').map((a) => a.id), ['boss', 'marshall'], 'asking again changes nothing');
});

test('an agent with no saved location belongs to Ted\'s place, as the floor already treats it', () => {
  assert.equal(L.DEFAULT_LOCATION, 'apartment');
  assert.equal(L.locationOf({}, 'x'), 'apartment');
  assert.equal(L.locationOf({ x: '' }, 'x'), 'apartment');
  assert.equal(L.locationOf({ x: 'gnb' }, 'x'), 'gnb');
  assert.deepEqual(L.rosterAt([agent('x', 'X', 'ted')], {}, 'apartment').map((a) => a.id), ['x']);
  assert.deepEqual(L.rosterAt([agent('x', 'X', 'ted')], {}, 'rooftop'), []);
  assert.equal(L.belongsAt({ location: undefined }, 'apartment'), true);
  assert.equal(L.belongsAt({ isGod: true, location: 'gnb' }, 'rooftop'), true, 'the boss is everywhere');
  assert.equal(L.belongsAt({ location: 'gnb' }, 'rooftop'), false);
});

test('your walk-through: Robin and Marshall on the rooftop, Ted with Lily and Tracy at Ted\'s place, and back', () => {
  const locations = {};
  const agents = [boss];
  const view = (loc) => {
    const here = infos.find((l) => l.id === loc);
    return L.rosterAt(agents, locations, loc).map((a) => L.shownAs(a, here.boss).name);
  };
  // the rooftop: its default agent, Robin
  assert.deepEqual(view('rooftop'), ['Robin']);
  // Marshall is added there
  agents.push(agent('marshall', 'Marshall', 'marshall')); locations.marshall = 'rooftop';
  assert.deepEqual(view('rooftop'), ['Robin', 'Marshall']);
  // Ted's place: only its default agent, Ted, who is idle
  assert.deepEqual(view('apartment'), ['Ted']);
  // Lily and Tracy are added there
  agents.push(agent('lily', 'Lily', 'lily'), agent('tracy', 'Tracy', 'tracy')); locations.lily = 'apartment'; locations.tracy = 'apartment';
  assert.deepEqual(view('apartment'), ['Ted', 'Lily', 'Tracy']);
  // back to the rooftop: Robin and Marshall, and no one else
  assert.deepEqual(view('rooftop'), ['Robin', 'Marshall']);
  // every other location has nobody but its own boss
  assert.deepEqual(view('maclarens'), ['Carl']);
  assert.deepEqual(view('gnb'), ['Arthur']);
});

test('only the boss changes face from one location to the next; everyone else is who they are', () => {
  const robin = infos.find((l) => l.id === 'rooftop').boss;
  const shown = L.shownAs(boss, robin);
  assert.equal(shown.name, 'Robin');
  assert.equal(shown.character, 'robin');
  assert.equal(shown.id, 'boss', 'it is still the same agent underneath');
  assert.equal(boss.name, 'Michael', 'and the original is not changed');
  const lily = agent('lily', 'Lily', 'lily');
  assert.equal(L.shownAs(lily, robin), lily);
  assert.equal(L.shownAs(boss, undefined), boss, 'no location, no recasting');
});

test('a location is ON when anyone besides its boss was added there, and OFF otherwise', () => {
  const members = [
    { isGod: true, working: true, attention: false },                       // the boss is at every location and says nothing about any
    { location: 'rooftop', working: true, attention: false },               // Marshall, working
    { location: 'apartment', working: true, attention: false },             // Lily
    { location: 'apartment', working: false, attention: true },             // Tracy, waiting for approval
    { working: false, attention: false }                                    // no saved location: Ted's place
  ];
  const by = Object.fromEntries(L.summarizeLocations(infos, members).map((e) => [e.id, e]));
  assert.deepEqual([by.rooftop.on, by.rooftop.crew, by.rooftop.working, by.rooftop.attention], [true, 1, 1, 0]);
  assert.deepEqual([by.apartment.on, by.apartment.crew, by.apartment.working, by.apartment.attention], [true, 3, 1, 1]);
  for (const id of ['maclarens', 'gnb', 'barney', 'columbia', 'lasertag']) assert.deepEqual([by[id].on, by[id].crew], [false, 0], `${id} is off`);
  // a working boss does not turn every location on
  assert.equal(L.summarizeLocations(infos, [{ isGod: true, working: true, attention: true }]).some((e) => e.on), false);
});

test('the Huddle shows the location a person picked, else the one the app is on, else everyone', () => {
  assert.equal(L.viewedLocation(infos, 'rooftop', null), 'rooftop');
  assert.equal(L.viewedLocation(infos, 'rooftop', 'apartment'), 'apartment');
  assert.equal(L.viewedLocation(infos, 'rooftop', 'nowhere'), 'rooftop', 'a pick that is not a location is ignored');
  assert.equal(L.viewedLocation(infos, 'nowhere', null), null);
  assert.equal(L.viewedLocation([], 'rooftop', 'apartment'), null, 'a theme with no locations shows everyone');
  assert.equal(L.viewedLocation(infos, undefined, undefined), null);
});

test('location ids are plain words: anything else is refused before it can reach a list', () => {
  for (const ok of ['rooftop', 'lasertag', 'a-b_c', 'X1']) assert.equal(L.isLocationId(ok), true, ok);
  for (const bad of ['', 'a b', '../x', 'x'.repeat(41), 5, null, undefined, {}]) assert.equal(L.isLocationId(bad), false, String(bad));
});

// ─── the surfaces apply the rule: the agent row, the bridge to the Huddle and the Huddle itself ──────────────────────────────

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('the agent row under the floor lists one location\'s roster, with the boss as the local boss, not every agent there is', () => {
  const strip = read('src/renderer/src/components/AgentStrip.tsx');
  assert.match(strip, /rosterAt\(agents, locs, hqLocation\)/, 'the row is the roster of the location the crew is based at, the one the floor draws');
  assert.match(strip, /\{roster\.map\(a => \(/, 'and it draws that roster');
  assert.doesNotMatch(strip, /\{agents\.map\(/, 'not every agent');
  assert.match(strip, /shownAs\(a, bossHere\)\.name/, 'the boss is shown as the local boss');
  assert.match(strip, /shownAs\(a, bossHere\)\.character/);
  assert.match(strip, /officeTheme === 'himym' \? himymLocations\(\) : null/, 'a theme with no locations still lists everyone');
  // the floor already drew this roster; the row now says the same thing
  assert.match(read('src/renderer/src/scene/office/OfficeFloor.tsx'), /a\.isGod \|\| \(useStore\.getState\(\)\.agentLocations\[a\.id\] \?\? 'apartment'\) === hqLocation/);
});

test('moving the crew to another location moves the selection too when the selected agent is not on its roster', () => {
  const store = read('src/renderer/src/store/store.ts');
  const at = store.indexOf('setHqLocation: (id) =>');
  assert.ok(at > 0);
  const body = store.slice(at, at + 760);
  assert.match(body, /\(s\.agentLocations\[sel\.id\] \|\| 'apartment'\) === id/, 'an agent stays selected on its own location\'s roster');
  assert.match(body, /sel\.isGod/, 'the boss is on every roster');
  assert.match(body, /selectedId: boss\.id/, 'otherwise the boss is selected, so the Command Center never shows someone the row does not list');
});

test('the bridge tells the Huddle who was added where and which location the app is on, and the Huddle shows one location with its own boss', () => {
  const bridge = read('src/renderer/src/huddle/useHuddleBridge.ts');
  assert.match(bridge, /locationOf\(agentLocations, a\.id\)/);
  assert.match(bridge, /current: hqLocation, locations/);
  assert.match(bridge, /huddlePublishRoster\(roster, view\)/);
  assert.match(bridge, /\.\.\.\(location && !a\.isGod \? \{ location \} : \{\}\)/, 'the boss is told to the Huddle without a location');
  const app = read('src/renderer/src/huddle/HuddleApp.tsx');
  assert.match(app, /\(viewed \? everyone\.filter\(\(a\) => belongsAt\(a, viewed\)\) : everyone\)\.map\(\(a\) => shownAs\(a, bossHere\)\)/, 'the list is one location\'s agents, the boss as the local boss');
  assert.match(app, /find\(\(a\) => a\.id === selected\)/, 'an agent is found among everyone, so a request from another location still opens its agent');
  assert.match(app, /t\('huddle\.titleCount', \{ count: agents\.length \}\)/, 'the title counts what is shown');
  assert.match(app, /<LocationBar locations=\{locs\}/);
  assert.match(app, /window\.huddle\.setLocation\(id\)/);
});
