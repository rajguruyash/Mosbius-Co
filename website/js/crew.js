/* Mosbius & Co — a crew for every room.
 *
 * In the app every location has its own boss and its own crew. The agent row under the floor lists the people at the location
 * you are in, and the Huddle shows one location at a time. This is that, in miniature, under the room above it:
 *
 *   - every room starts with its boss, who is idle;
 *   - Add agent brings someone in by the door, to this room only, and Give work sends them to a desk;
 *   - switch rooms and the row, the room and the Huddle all become that room's crew, and going back finds everyone as you left them;
 *   - in the Huddle a room nobody was added to is off.
 *
 * It is an animation of the product: nothing here starts an agent.
 */
(function (M) {
  'use strict';

  // The boss of each room, cast as the person who belongs there: the app's own casting. test/site-crew.test.cjs holds this to
  // the app's world file, so the page cannot drift away from it.
  const BOSS = {
    rooftop: 'robin', apartment: 'ted', maclarens: 'carl', gnb: 'arthur', barney: 'barney', columbia: 'ted', lasertag: 'barney',
  };

  // Who can be added, in the order they are offered. None of them is a boss, so nobody is ever in more than one room.
  const HELPERS = ['marshall', 'lily', 'tracy', 'penny', 'luke', 'ranjit', 'wendy'];
  const PER_ROOM = 4;

  // The names on the Huddle's buttons, as the app shortens them.
  const SHORT = {
    rooftop: 'Rooftop', apartment: 'Ted’s place', maclarens: 'MacLaren’s', gnb: 'GNB',
    barney: 'Barney’s', columbia: 'Columbia', lasertag: 'Laser tag',
  };

  const TASKS = [
    'Writing the backend', 'Designing the screens', 'Testing the build',
    'Reviewing the changes', 'Fixing the sign-in bug', 'Updating the docs',
  ];

  // ─── the rules ────────────────────────────────────────────────────────────
  // Plain data and functions, no page: this is what the tests run.

  /**
   * Who is where. `order` is the rooms in the order of their tabs. A person is added to the room that is on show, belongs to
   * it from then on, and is never in another. `current` is the room on show; `picked` is a room the Huddle was pointed at
   * without moving the room above it.
   */
  function createModel(order, opts) {
    opts = opts || {};
    const boss = opts.boss || BOSS;
    const bosses = Object.keys(boss).map((k) => boss[k]);
    const pool = (opts.helpers || HELPERS).filter((n) => !bosses.includes(n));
    const perRoom = opts.perRoom || PER_ROOM;
    const state = { current: order[0], picked: null, added: [], work: {} };
    let tasks = 0;

    const model = {
      state,
      order,
      boss: (room) => boss[room],

      /** The room's crew: its boss first, then whoever was added there, in the order they came. */
      roster(room) {
        const list = [{ name: boss[room], boss: true, task: state.work[room] || null, slot: 0 }];
        for (const h of state.added) if (h.room === room) list.push({ name: h.name, boss: false, task: h.task || null, slot: list.length });
        return list;
      },

      /** Who has not been added anywhere yet. */
      free: () => pool.filter((n) => !state.added.some((h) => h.name === n)),
      canAdd: (room) => model.free().length > 0 && state.added.filter((h) => h.room === room).length < perRoom,

      /** Bring the next person in to `room`. Returns them, or null when the room is full or no one is left. */
      add(room) {
        if (!order.includes(room) || !model.canAdd(room)) return null;
        const name = model.free()[0];
        state.added.push({ name, room, task: null });
        return model.roster(room).find((m) => m.name === name);
      },

      /** Give someone work if they have none, or take it away if they have. The task now set (null for none); undefined if they are not in that room. */
      toggleWork(room, name) {
        const mine = model.roster(room).find((m) => m.name === name);
        if (!mine) return undefined;
        const task = mine.task ? null : TASKS[tasks++ % TASKS.length];
        if (mine.boss) { if (task) state.work[room] = task; else delete state.work[room]; }
        else state.added.find((h) => h.name === name && h.room === room).task = task;
        return task;
      },

      /** One entry per room, in tab order. A room is on when someone was added there or its boss has work; off otherwise. */
      summary() {
        return order.map((id) => {
          const list = model.roster(id);
          const working = list.filter((m) => m.task).length;
          return { id, agents: list.length, added: list.length - 1, working, on: list.length > 1 || working > 0 };
        });
      },

      /** The room the Huddle shows: the one it was pointed at, else the one on show. */
      viewed: () => (state.picked && order.includes(state.picked) ? state.picked : state.current),

      /** Move the room on show. The Huddle follows it again. */
      go(room) {
        if (!order.includes(room)) return false;
        state.current = room;
        state.picked = null;
        return true;
      },

      /** Point the Huddle at a room without moving the room on show. Pointing it at the room on show is following it. */
      pick(room) {
        if (!order.includes(room)) return false;
        state.picked = room === state.current ? null : room;
        return true;
      },

      /** Everyone back to where they started: just the bosses, idle. */
      reset() {
        state.added.length = 0;
        state.work = {};
        state.picked = null;
        tasks = 0;
      },
    };
    return model;
  }

  M.crewModel = createModel;
  M.CREW = { BOSS, HELPERS, PER_ROOM, SHORT, TASKS };

  // ─── the page ─────────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * Wire the crew to the room on show. `els` names the page's pieces: wrap, title, row, status, huddle, huddleTitle,
   * huddleToggle, locs, viewing, list and reset. Without them (or without the scene) nothing is set up and the rooms keep
   * their own casts.
   */
  M.initCrew = function initCrew(opts) {
    const els = (opts && opts.els) || {};
    const scene = opts && opts.scene;
    if (!scene || !els.wrap || !els.row) return null;
    const order = opts.order;
    const rooms = opts.rooms || {};
    const model = createModel(order);
    scene.roster = (id) => model.roster(id);

    const labelOf = (id) => (rooms[id] && rooms[id].label) || SHORT[id] || id;
    const nameOf = (n) => (M.ROLE_OF && M.ROLE_OF[n] ? M.ROLE_OF[n].label : n.charAt(0).toUpperCase() + n.slice(1));
    const say = (text) => { if (els.status) els.status.textContent = text; };

    /** A character's portrait, drawn once the sprite sheet is in. */
    function face(name, scale) {
      const inset = window.CAST_ATLAS.portraitInset;
      const cv = el('canvas', 'crew-face');
      cv.width = inset.w * scale;
      cv.height = inset.h * scale;
      cv.setAttribute('aria-hidden', 'true');
      M.loadAtlas().then(() => {
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        M.drawPortrait(ctx, name, 0, 0, scale);
      });
      return cv;
    }

    // ── the agent row ──
    const cards = new Map();                      // name -> the card on show for them
    const addTile = el('button', 'crew-add', '+ Add agent');
    addTile.type = 'button';
    const addItem = el('div', 'crew-additem');     // the row is a list, so the button sits in an item of it
    addItem.setAttribute('role', 'listitem');
    addItem.appendChild(addTile);
    els.row.appendChild(addItem);

    function makeCard(m) {
      const card = el('div', 'crew-card');
      card.setAttribute('role', 'listitem');
      card.dataset.name = m.name;
      const line = el('div', 'crew-line');
      line.appendChild(el('span', 'crew-name', nameOf(m.name)));
      if (m.boss) line.appendChild(el('span', 'crew-tag', 'BOSS'));
      const doing = el('span', 'crew-doing');
      const who = el('div', 'crew-who');
      who.append(line, doing);
      const btn = el('button', 'crew-work');
      btn.type = 'button';
      card.append(face(m.name, 2), who, btn);
      btn.addEventListener('click', () => work(m.name));
      return { el: card, doing, btn };
    }

    function paintCard(c, m) {
      c.el.dataset.state = m.task ? 'work' : 'idle';
      c.doing.textContent = m.task || 'Idle';
      c.btn.textContent = m.task ? 'Pause' : 'Give work';
      c.btn.setAttribute('aria-label', m.task ? `Pause ${nameOf(m.name)}` : `Give ${nameOf(m.name)} some work`);
    }

    function renderRow() {
      const id = model.state.current;
      const list = model.roster(id);
      // a card stays while its person is in the room on show (a boss who leads more than one room keeps theirs), and goes when they are not
      for (const [name, c] of cards) if (!list.some((m) => m.name === name)) { c.el.remove(); cards.delete(name); }
      for (const m of list) {
        let c = cards.get(m.name);
        if (!c) { c = makeCard(m); cards.set(m.name, c); els.row.insertBefore(c.el, addItem); }
        paintCard(c, m);
      }
      const can = model.canAdd(id);
      addTile.disabled = !can;
      addTile.textContent = can ? '+ Add agent' : (model.free().length ? 'This room is full' : 'No one left to add');
      if (els.title) els.title.textContent = `Crew at ${labelOf(id)}`;
    }

    // ── the Huddle ──
    const chips = new Map();                      // room -> its button
    function buildChips() {
      if (!els.locs) return;
      for (const id of order) {
        const b = el('button', 'crew-chip');
        b.type = 'button';
        b.dataset.loc = id;
        b.addEventListener('click', () => { model.pick(id); renderHuddle(); });
        chips.set(id, b);
        els.locs.appendChild(b);
      }
    }

    function renderHuddle() {
      if (!els.huddle || !els.list) return;
      const view = model.viewed();
      const list = model.roster(view);
      const by = {};
      for (const s of model.summary()) by[s.id] = s;
      if (els.huddleTitle) els.huddleTitle.textContent = `AGENT HUDDLE · ${list.length}`;

      for (const [id, b] of chips) {
        const s = by[id];
        const short = SHORT[id] || id;
        b.dataset.state = s.on ? 'on' : 'off';
        b.setAttribute('aria-pressed', String(id === view));
        b.textContent = short;
        if (s.on) b.appendChild(el('span', 'crew-chip-n', String(s.agents)));
        const words = `${short}: ${s.on ? `${s.agents} ${s.agents === 1 ? 'agent' : 'agents'}` : 'off'}`;
        b.title = words;
        b.setAttribute('aria-label', words);
      }

      if (els.viewing) {
        els.viewing.textContent = '';
        if (view !== model.state.current) {
          els.viewing.append(`You are looking at ${labelOf(view)}; the room above is ${labelOf(model.state.current)}. `);
          const go = el('button', 'crew-go', 'Open this room');
          go.type = 'button';
          go.addEventListener('click', () => { if (opts.goTo) opts.goTo(view); });
          els.viewing.appendChild(go);
        }
      }

      els.list.textContent = '';
      for (const m of list) {
        const item = el('li', 'crew-item');
        item.dataset.state = m.task ? 'work' : 'idle';
        const top = el('div', 'crew-item-top');
        top.append(el('span', 'crew-name', nameOf(m.name)), el('span', 'crew-state', m.task ? 'Working' : 'Idle'));
        const body = el('div', 'crew-item-body');
        body.append(top, el('div', 'crew-item-text', m.task || 'Waiting for the next task'));
        item.append(face(m.name, 2), body);
        els.list.appendChild(item);
      }
    }

    function render() { renderRow(); renderHuddle(); }

    // ── what a visitor can do ──
    function work(name) {
      const id = model.state.current;
      const task = model.toggleWork(id, name);
      if (task === undefined) return;
      if (scene.work) scene.work(id, name, task);
      say(task ? `${nameOf(name)} is working: ${task}.` : `${nameOf(name)} has stopped.`);
      render();
    }

    addTile.addEventListener('click', () => {
      const id = model.state.current;
      const m = model.add(id);
      if (!m) return;
      if (scene.spawn) scene.spawn(id, m);
      say(`${nameOf(m.name)} joined ${labelOf(id)}.`);
      render();
    });

    if (els.reset) {
      els.reset.addEventListener('click', () => {
        model.reset();
        if (scene.refresh) scene.refresh();
        say('Everyone is back where they started.');
        render();
      });
    }

    if (els.huddle && els.huddleToggle) {
      els.huddleToggle.addEventListener('click', () => {
        const opening = els.huddle.hidden;
        els.huddle.hidden = !opening;
        els.huddleToggle.setAttribute('aria-expanded', String(opening));
        els.huddleToggle.textContent = opening ? 'Close the Huddle' : 'Open the Huddle';
        if (opening) renderHuddle();
      });
    }

    buildChips();
    render();
    els.wrap.hidden = false;

    return {
      model,
      /** The room on show has changed: the row and the Huddle become its crew, and what was said of the last room is cleared. */
      go(id) { if (model.go(id)) { say(''); render(); } },
    };
  };
})(window.M);
