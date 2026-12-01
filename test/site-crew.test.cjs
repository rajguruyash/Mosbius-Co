'use strict';

/**
 * The website's rooms have a crew each, as the app's locations do: the agent row under the room lists that room's boss and
 * whoever was added there, the Huddle shows one room at a time with a button for each, and a room nobody was added to is off.
 * These run website/js/crew.js (and the data it reads) on a stand-in page, with the walk-through the feature was asked for.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadTs = require('./load-ts.cjs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ─── a stand-in page: just enough for the crew's own code ───────────────────────────────────────────────────────────────
class FakeEl {
  constructor(tag) {
    this.tag = tag; this.children = []; this.parent = null; this.attrs = {}; this.dataset = {}; this.handlers = {};
    this.className = ''; this._text = ''; this.hidden = false; this.disabled = false; this.title = ''; this.type = '';
  }
  get textContent() { return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set textContent(v) { for (const c of this.children) if (typeof c !== 'string') c.parent = null; this.children = []; this._text = String(v); }
  append(...cs) { for (const c of cs) this.appendChild(c); }
  appendChild(c) { if (typeof c !== 'string') { c.remove(); c.parent = this; } this.children.push(c); return c; }
  insertBefore(c, ref) {
    c.remove(); c.parent = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  click() { if (!this.disabled) for (const fn of this.handlers.click ?? []) fn({ target: this }); }
  getContext() { return { imageSmoothingEnabled: true }; }
  all(pred, out = []) {
    for (const c of this.children) if (typeof c !== 'string') { if (pred(c)) out.push(c); c.all(pred, out); }
    return out;
  }
}
const withClass = (root, cls) => root.all((e) => e.className === cls);

/** The site's scripts, run in one context, as the page loads them. */
function loadSite(files) {
  const win = { document: { createElement: (tag) => new FakeEl(tag) } };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const f of files) vm.runInContext(read(`website/js/${f}`), ctx, { filename: f });
  win.M.loadAtlas = () => Promise.resolve();
  win.M.drawPortrait = () => {};
  return win;
}
const site = loadSite(['cast-manifest.js', 'rooms-manifest.js', 'dialogue.js', 'locations.js', 'crew.js']);
const M = site.M;
const ROOMS = site.ROOMS.rooms;
const ORDER = Object.keys(M.ROOM_PLAN).sort((a, b) => M.ROOM_PLAN[a].order - M.ROOM_PLAN[b].order);
const SPRITES = Object.keys(site.CAST_ATLAS.rows);

// ─── the rules ────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('each room\'s boss is the person the app casts there, and everyone the page can add is a sprite that is nobody\'s boss', () => {
  const L = loadTs('src/shared/locationRoster.ts');
  const world = JSON.parse(read('src/renderer/src/assets/himym/world.json'));
  const { CAST_BY_NAME } = loadTs('src/renderer/src/scene/office/cast.ts');
  const infos = L.buildLocationInfos(world.order, world.locations, world.hq, CAST_BY_NAME);
  assert.deepEqual(Object.keys(M.CREW.BOSS).sort(), infos.map((l) => l.id).sort(), 'the page has a boss for every location the app has, and no other');
  for (const l of infos) assert.equal(M.CREW.BOSS[l.id], l.boss.character, `the boss of ${l.id}`);
  assert.deepEqual(Object.keys(ROOMS).sort(), Object.keys(M.CREW.BOSS).sort(), 'and for every room the page can show');
  const bosses = Object.values(M.CREW.BOSS);
  for (const name of [...bosses, ...M.CREW.HELPERS]) assert.ok(SPRITES.includes(name), `${name} is in the sprite sheet`);
  for (const name of M.CREW.HELPERS) assert.equal(bosses.includes(name), false, `${name} is a boss, so could be in two rooms`);
  assert.equal(new Set(M.CREW.HELPERS).size, M.CREW.HELPERS.length);
});

test('your walk-through: Robin and Marshall on the rooftop, Ted with Lily and Tracy at his place, and back', () => {
  const m = M.crewModel(ORDER);
  const names = (room) => Array.from(m.roster(room), (x) => x.name);      // Array.from: the page's arrays come from another realm, and strict equality checks that
  // the rooftop: its default agent, Robin, and nothing else
  m.go('rooftop');
  assert.deepEqual(names('rooftop'), ['robin']);
  assert.equal(m.roster('rooftop')[0].boss, true);
  // add Marshall there and give him work
  const marshall = m.add('rooftop');
  assert.equal(marshall.name, 'marshall');
  assert.equal(m.toggleWork('rooftop', 'marshall'), 'Writing the backend');
  assert.deepEqual(names('rooftop'), ['robin', 'marshall']);
  // Ted's place: only its default agent, idle
  m.go('apartment');
  assert.deepEqual(names('apartment'), ['ted']);
  assert.equal(m.roster('apartment')[0].task, null, 'he is idle');
  // add Lily and Tracy there
  assert.equal(m.add('apartment').name, 'lily');
  assert.equal(m.add('apartment').name, 'tracy');
  m.toggleWork('apartment', 'lily'); m.toggleWork('apartment', 'tracy');
  assert.deepEqual(names('apartment'), ['ted', 'lily', 'tracy']);
  // back on the rooftop: Robin and Marshall, and no one else; Marshall is still at work
  m.go('rooftop');
  assert.deepEqual(names('rooftop'), ['robin', 'marshall']);
  assert.equal(m.roster('rooftop')[1].task, 'Writing the backend');
  // every other room has nobody but its own boss
  for (const [room, boss] of [['maclarens', 'carl'], ['gnb', 'arthur'], ['barney', 'barney'], ['columbia', 'ted'], ['lasertag', 'barney']]) assert.deepEqual(names(room), [boss], room);
});

test('a room is ON when someone was added there or its boss has work, and OFF otherwise; the Huddle shows the room asked for, else the one on show', () => {
  const m = M.crewModel(ORDER);
  const on = () => m.summary().filter((s) => s.on).map((s) => s.id);
  assert.deepEqual(on(), [], 'at the start every room is off');
  m.go('rooftop'); m.add('rooftop');
  m.go('apartment'); m.add('apartment'); m.add('apartment');
  assert.deepEqual(on().sort(), ['apartment', 'rooftop']);
  const by = Object.fromEntries(m.summary().map((s) => [s.id, s]));
  assert.deepEqual([by.apartment.agents, by.apartment.added, by.rooftop.agents, by.gnb.agents], [3, 2, 2, 1]);
  // a boss at work turns its room on, and only that room
  m.go('gnb'); m.toggleWork('gnb', 'arthur');
  assert.deepEqual(on().sort(), ['apartment', 'gnb', 'rooftop']);
  m.toggleWork('gnb', 'arthur');
  assert.deepEqual(on().sort(), ['apartment', 'rooftop'], 'and off again when the work is taken away');

  // the Huddle: the room on show, until it is pointed at another room, and the room on show moving takes it along again
  m.go('rooftop');
  assert.equal(m.viewed(), 'rooftop');
  assert.equal(m.pick('apartment'), true);
  assert.deepEqual([m.viewed(), m.state.current], ['apartment', 'rooftop']);
  assert.equal(m.pick('nowhere'), false);
  assert.equal(m.viewed(), 'apartment');
  m.go('gnb');
  assert.equal(m.viewed(), 'gnb');
  m.pick('apartment'); m.pick('gnb');
  assert.equal(m.viewed(), 'gnb', 'pointing it at the room on show is following it');
  assert.equal(m.go('nowhere'), false);
});

test('nobody is in two rooms: a room takes four, seven can be added in all, and then no one is left', () => {
  const m = M.crewModel(ORDER);
  const seen = [];
  m.go('apartment');
  for (let i = 0; i < 4; i++) seen.push(m.add('apartment').name);
  assert.equal(m.canAdd('apartment'), false, 'a room takes four');
  assert.equal(m.add('apartment'), null);
  m.go('rooftop');
  for (let i = 0; i < 3; i++) seen.push(m.add('rooftop').name);
  assert.equal(new Set(seen).size, 7, 'seven different people');
  assert.equal(m.free().length, 0);
  m.go('gnb');
  assert.equal(m.canAdd('gnb'), false, 'no one left to add');
  assert.equal(m.add('gnb'), null);
  assert.equal(m.add('nowhere'), null);
  // each is in the one room they were added to
  for (const name of seen) assert.equal(ORDER.filter((r) => m.roster(r).some((x) => x.name === name)).length, 1, name);
});

test('work is given and taken away per person, tasks come round, and start over puts everyone back', () => {
  const m = M.crewModel(ORDER);
  m.add('apartment');
  const first = m.toggleWork('apartment', 'marshall');
  assert.ok(M.CREW.TASKS.includes(first));
  assert.equal(m.toggleWork('apartment', 'marshall'), null, 'asking again takes it away');
  assert.equal(m.toggleWork('apartment', 'nobody'), undefined, 'someone who is not in the room');
  assert.equal(m.toggleWork('rooftop', 'marshall'), undefined, 'or is in another');
  const given = [];
  for (let i = 0; i < M.CREW.TASKS.length; i++) { given.push(m.toggleWork('apartment', 'ted')); m.toggleWork('apartment', 'ted'); }
  assert.equal(new Set(given).size, M.CREW.TASKS.length, 'every task is given in turn');
  m.go('apartment'); m.pick('rooftop');
  m.reset();
  assert.deepEqual(Array.from(m.roster('apartment'), (x) => x.name), ['ted']);
  assert.equal(m.roster('apartment')[0].task, null);
  assert.equal(m.free().length, M.CREW.HELPERS.length);
  assert.equal(m.state.picked, null);
  assert.equal(m.state.current, 'apartment', 'the room on show stays');
});

// ─── the rooms: where everyone sits ───────────────────────────────────────────────────────────────────────────────────────

test('every room seats its boss and four more at seats from the world file, never two at one seat', () => {
  assert.deepEqual(Object.keys(M.ROOM_SEATING).sort(), Object.keys(ROOMS).sort());
  for (const [id, slots] of Object.entries(M.ROOM_SEATING)) {
    assert.equal(slots.length, 1 + M.CREW.PER_ROOM, `${id}: the boss and ${M.CREW.PER_ROOM} more`);
    const seats = new Set(ROOMS[id].seats.map((s) => s.name));
    const named = slots.filter((s) => typeof s === 'string');
    for (const s of named) assert.ok(seats.has(s), `${id} has no seat called ${s}`);
    assert.equal(new Set(named).size, named.length, `${id} seats two people at one seat`);
    for (const s of slots.filter((x) => typeof x === 'object')) assert.ok(s.at > 0 && s.at < 1 && s.y > 0 && s.y < 1, `${id}: a spot on the floor is a fraction of the room`);
  }
});

// ─── the page: the row, the Huddle and the buttons, driven the way a visitor does ─────────────────────────────────────────

function openPage() {
  const el = (tag) => new FakeEl(tag);
  const els = {
    wrap: el('div'), title: el('h3'), row: el('div'), status: el('p'), reset: el('button'),
    huddle: el('div'), huddleTitle: el('span'), huddleToggle: el('button'), locs: el('nav'), viewing: el('p'), list: el('ul'),
  };
  els.wrap.hidden = true; els.huddle.hidden = true;
  const calls = [];
  const scene = {
    spawn: (id, m) => calls.push(['spawn', id, m.name, m.slot]),
    work: (id, name, task) => calls.push(['work', id, name, task]),
    refresh: () => calls.push(['refresh']),
  };
  const goTo = [];
  const crew = M.initCrew({ scene, order: ORDER, rooms: ROOMS, els, goTo: (id) => { goTo.push(id); crew.go(id); } });
  const page = {
    els, scene, calls, goTo, crew,
    cards: () => els.row.children.filter((c) => c.className === 'crew-card'),
    row: () => page.cards().map((c) => `${c.dataset.name}:${c.dataset.state}`),
    add: () => withClass(els.row, 'crew-add')[0],
    work: (name) => withClass(page.cards().find((c) => c.dataset.name === name), 'crew-work')[0],
    chips: () => els.locs.children.map((b) => ({ loc: b.dataset.loc, state: b.dataset.state, shown: b.getAttribute('aria-pressed') === 'true', words: b.title })),
    huddle: () => els.list.children.map((i) => `${withClass(i, 'crew-name')[0].textContent}:${withClass(i, 'crew-state')[0].textContent}`),
    go: (id) => crew.go(id),
  };
  return page;
}

test('the page shows the boss alone at the start, and the crew is revealed only once it is built', () => {
  const p = openPage();
  assert.equal(p.els.wrap.hidden, false);
  assert.deepEqual(p.row(), ['ted:idle']);
  assert.equal(p.els.title.textContent, 'Crew at Ted\'s Place');
  assert.equal(p.add().textContent, '+ Add agent');
  assert.equal(p.els.huddle.hidden, true, 'the Huddle opens when asked');
  // the boss is marked as the boss, and nobody else is
  assert.equal(withClass(p.cards()[0], 'crew-tag').length, 1);
  // without the page's pieces nothing is set up, and the rooms keep their own casts
  const scene = {};
  assert.equal(M.initCrew({ scene, order: ORDER, rooms: ROOMS, els: {} }), null);
  assert.equal(scene.roster, undefined);
  // the room above is told who is in each room
  assert.equal(typeof p.scene.roster, 'function');
  assert.deepEqual(Array.from(p.scene.roster('rooftop'), (x) => x.name), ['robin']);
});

test('the row follows the room: add Marshall on the rooftop, go to Ted\'s place and add Lily and Tracy, come back', () => {
  const p = openPage();
  p.go('rooftop');
  assert.deepEqual(p.row(), ['robin:idle'], 'on the rooftop it is Robin alone');
  assert.equal(p.els.title.textContent, 'Crew at The Rooftop');
  p.add().click();
  p.work('marshall').click();
  assert.deepEqual(p.row(), ['robin:idle', 'marshall:work']);
  assert.equal(p.work('marshall').textContent, 'Pause', 'the button now takes the work away');
  assert.deepEqual(p.calls, [['spawn', 'rooftop', 'marshall', 1], ['work', 'rooftop', 'marshall', 'Writing the backend']], 'the room above is told');
  p.go('apartment');
  assert.deepEqual(p.row(), ['ted:idle'], 'Ted\'s place: only its default agent, and he is idle');
  assert.ok(p.add(), 'and the add button is still the last in the row');
  assert.equal(p.els.row.children.at(-1).children[0], p.add(), 'the add button sits in the last item of the row');
  p.add().click(); p.add().click();
  p.work('lily').click(); p.work('tracy').click();
  assert.deepEqual(p.row(), ['ted:idle', 'lily:work', 'tracy:work']);
  p.go('rooftop');
  assert.deepEqual(p.row(), ['robin:idle', 'marshall:work'], 'back on the rooftop: Robin and Marshall, and no one else');
  p.go('gnb');
  assert.deepEqual(p.row(), ['arthur:idle'], 'a room nobody was added to');
});

test('the add button says why it cannot add: the room is full, or no one is left', () => {
  const p = openPage();
  for (let i = 0; i < 4; i++) p.add().click();
  assert.equal(p.add().disabled, true);
  assert.equal(p.add().textContent, 'This room is full');
  p.go('rooftop');
  for (let i = 0; i < 3; i++) p.add().click();
  p.go('gnb');
  assert.equal(p.add().disabled, true);
  assert.equal(p.add().textContent, 'No one left to add');
  assert.equal(p.calls.filter((c) => c[0] === 'spawn').length, 7, 'seven were brought in, and the button did nothing more');
  p.add().click();
  assert.equal(p.calls.filter((c) => c[0] === 'spawn').length, 7);
});

test('what was said of one room is not left standing in the next, and every action is spoken for a screen reader', () => {
  const p = openPage();
  p.add().click();
  assert.equal(p.els.status.textContent, 'Marshall joined Ted\'s Place.');
  p.work('marshall').click();
  assert.match(p.els.status.textContent, /^Marshall is working: .+\.$/);
  p.work('marshall').click();
  assert.equal(p.els.status.textContent, 'Marshall has stopped.');
  p.go('rooftop');
  assert.equal(p.els.status.textContent, '');
  assert.match(withClass(p.cards()[0], 'crew-work')[0].getAttribute('aria-label'), /^Give Robin some work$/);
  p.els.reset.click();
  assert.equal(p.els.status.textContent, 'Everyone is back where they started.');
  assert.deepEqual(p.calls.at(-1), ['refresh']);
  p.go('apartment');
  assert.deepEqual(p.row(), ['ted:idle'], 'start over clears the crew');
});

test('the Huddle: your walk-through, the button for each room, on and off, and the room it shows', () => {
  const p = openPage();
  p.go('rooftop'); p.add().click(); p.work('marshall').click();
  p.go('apartment'); p.add().click(); p.add().click(); p.work('lily').click(); p.work('tracy').click();
  p.go('rooftop');

  p.els.huddleToggle.click();
  assert.equal(p.els.huddle.hidden, false);
  assert.equal(p.els.huddleToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(p.els.huddleToggle.textContent, 'Close the Huddle');
  // on the rooftop it shows the rooftop's agents only
  assert.equal(p.els.huddleTitle.textContent, 'AGENT HUDDLE · 2');
  assert.deepEqual(p.huddle(), ['Robin:Idle', 'Marshall:Working']);
  // a button for every room, with Ted's place and the rooftop on and the rest off
  const chips = p.chips();
  assert.deepEqual(chips.map((c) => c.loc), ORDER);
  assert.deepEqual(chips.filter((c) => c.state === 'on').map((c) => c.loc).sort(), ['apartment', 'rooftop']);
  assert.deepEqual(chips.filter((c) => c.state === 'off').map((c) => c.loc).sort(), ['barney', 'columbia', 'gnb', 'lasertag', 'maclarens']);
  assert.deepEqual(chips.filter((c) => c.shown).map((c) => c.loc), ['rooftop']);
  assert.equal(chips.find((c) => c.loc === 'apartment').words, 'Ted’s place: 3 agents');
  assert.equal(chips.find((c) => c.loc === 'gnb').words, 'GNB: off');
  assert.equal(chips.find((c) => c.loc === 'rooftop').words, 'Rooftop: 2 agents');

  // pick Ted's place: the Huddle lists Ted, Lily and Tracy, and the room above does not move
  p.els.locs.children.find((b) => b.dataset.loc === 'apartment').click();
  assert.equal(p.els.huddleTitle.textContent, 'AGENT HUDDLE · 3');
  assert.deepEqual(p.huddle(), ['Ted:Idle', 'Lily:Working', 'Tracy:Working']);
  assert.equal(p.els.title.textContent, 'Crew at The Rooftop');
  assert.deepEqual(p.row(), ['robin:idle', 'marshall:work']);
  assert.match(p.els.viewing.textContent, /You are looking at Ted's Place; the room above is The Rooftop\./);
  // an off room shows only its own boss
  p.els.locs.children.find((b) => b.dataset.loc === 'lasertag').click();
  assert.deepEqual(p.huddle(), ['Barney:Idle']);
  assert.equal(p.els.huddleTitle.textContent, 'AGENT HUDDLE · 1');
  // "Open this room" moves the room above there, and the Huddle follows it
  withClass(p.els.viewing, 'crew-go')[0].click();
  assert.deepEqual(p.goTo, ['lasertag']);
  assert.equal(p.els.title.textContent, 'Crew at Laser Tag');
  assert.equal(p.els.viewing.textContent, '');
  // when the room above moves on its own, the Huddle follows it again
  p.els.locs.children.find((b) => b.dataset.loc === 'apartment').click();
  p.go('gnb');
  assert.deepEqual(p.chips().filter((c) => c.shown).map((c) => c.loc), ['gnb']);
  assert.deepEqual(p.huddle(), ['Arthur:Idle']);
  // and closing it puts the button back
  p.els.huddleToggle.click();
  assert.equal(p.els.huddle.hidden, true);
  assert.equal(p.els.huddleToggle.textContent, 'Open the Huddle');
});

// ─── the files ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the page has every piece the crew is given, and loads its script after the rooms and before the page wiring', () => {
  const html = read('website/index.html');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const id of ['room-crew', 'crew-title', 'crew-row', 'crew-status', 'crew-reset', 'crew-huddle', 'crew-huddle-title', 'crew-huddle-toggle', 'crew-locs', 'crew-viewing', 'crew-list']) {
    assert.ok(ids.has(id), `#${id} is on the page`);
    assert.match(read('website/js/main.js'), new RegExp(`\\$\\('${id}'\\)`), `main.js hands #${id} to the crew`);
  }
  const srcs = [...html.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  const at = (n) => srcs.indexOf(`js/${n}`);
  assert.ok(at('locations.js') >= 0 && at('crew.js') > at('locations.js') && at('main.js') > at('crew.js'));
  assert.ok(at('dialogue.js') < at('crew.js'), 'the names are read from the cast list');
  // the crew starts hidden, the list is a list, and the buttons are buttons
  assert.match(html, /<div class="crew" id="room-crew" hidden>/);
  assert.match(html, /id="crew-row" role="list"/);
  assert.match(html, /<button type="button" class="btn crew-huddle-toggle" id="crew-huddle-toggle" aria-expanded="false" aria-controls="crew-huddle">/);
  assert.match(html, /<div class="panel crew-huddle" id="crew-huddle" hidden>/);
  // the page says what the section does without counting anything by hand
  const prose = html.slice(html.indexOf('id="places"'), html.indexOf('id="cinema"'));
  assert.match(prose, /Add\s+an agent, give it some work, then go to another room/);
});

test('the words the crew shows are plain: no engineering wording, no count typed by hand', () => {
  const build = require('../tools/build-website.cjs');
  const src = read('website/js/crew.js');
  for (const lit of build.stringLiterals(src)) {
    assert.deepEqual(build.staleCountProblems(lit, 'crew.js'), [], lit);
    assert.deepEqual(build.engineeringTalk(lit, 'crew.js'), [], lit);
  }
  for (const task of M.CREW.TASKS) assert.deepEqual(build.engineeringTalk(task, 'a task'), [], task);
  assert.deepEqual(build.staleCountProblems(src.split('\n').filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).join(' '), 'crew.js (comments)'), []);
});
