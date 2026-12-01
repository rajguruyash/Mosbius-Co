/* Mosbius & Co — the locations.
 *
 * One canvas, one room at a time. Each room is the app's own painted backdrop with a
 * cast that belongs there, standing on the seats the world file actually
 * defines. Switching rooms fades out, swaps the backdrop and cast, and fades
 * back in, so it reads as a cut rather than a jump.
 */
(function (M) {
  'use strict';

  const ROOMS = (window.ROOMS && window.ROOMS.rooms) || {};

  // Who is in which room, and the ambient effect that room runs. Positions are
  // seat names from the world file where a seat makes sense, or a fraction of
  // the room width where the character is just standing about.
  const PLAN = {
    apartment: {
      order: 1,
      fx: 'umbrella',
      cast: [
        { name: 'ted', seat: 'desk-ceo', state: 'work' },
        { name: 'marshall', at: 0.40, y: 0.56, state: 'idle' },
        { name: 'lily', at: 0.52, y: 0.60, state: 'idle' },
        { name: 'robin', at: 0.72, y: 0.46, state: 'idle' },
      ],
      script: [
        ['ted', 'room'], ['marshall', 'room'], ['lily', 'room'], ['robin', 'code'],
      ],
    },
    maclarens: {
      order: 2, fx: 'warm',
      cast: [
        { name: 'carl', at: 0.22, y: 0.30, state: 'idle' },
        { name: 'barney', at: 0.44, y: 0.52, state: 'idle' },
        { name: 'ted', at: 0.56, y: 0.52, state: 'idle' },
        { name: 'robin', at: 0.68, y: 0.52, state: 'idle' },
      ],
      script: [['carl', 'room'], ['barney', 'catch'], ['ted', 'idle'], ['robin', 'catch']],
    },
    gnb: {
      order: 3, fx: 'screens',
      cast: [
        { name: 'barney', at: 0.30, y: 0.34, state: 'talk' },
        { name: 'arthur', at: 0.46, y: 0.34, state: 'idle' },
        { name: 'marshall', seat: 'pc-12', state: 'work' },
        { name: 'randy', seat: 'pc-13', state: 'work' },
      ],
      script: [['barney', 'room'], ['arthur', 'room'], ['marshall', 'code']],
    },
    rooftop: {
      order: 4, fx: 'skyline',
      cast: [
        { name: 'robin', at: 0.42, y: 0.52, state: 'idle' },
        { name: 'ted', at: 0.54, y: 0.52, state: 'idle' },
      ],
      script: [['robin', 'room'], ['ted', 'idle']],
    },
    barney: {
      order: 5, fx: 'screens',
      cast: [
        { name: 'barney', seat: 'barney-boss', state: 'work' },
        { name: 'ted', at: 0.58, y: 0.62, state: 'idle' },
      ],
      script: [['barney', 'room'], ['ted', 'idle']],
    },
    columbia: {
      order: 6, fx: 'none',
      cast: [
        { name: 'ted', at: 0.50, y: 0.22, state: 'talk' },
        { name: 'student1', at: 0.30, y: 0.60, state: 'idle' },
        { name: 'student2', at: 0.44, y: 0.60, state: 'idle' },
        { name: 'student5', at: 0.58, y: 0.60, state: 'idle' },
        { name: 'student6', at: 0.72, y: 0.60, state: 'idle' },
      ],
      script: [['ted', 'room'], ['student1', 'idle']],
    },
    lasertag: {
      order: 7, fx: 'lasers',
      cast: [
        { name: 'barney', at: 0.36, y: 0.52, state: 'idle' },
        { name: 'robin', at: 0.52, y: 0.44, state: 'idle' },
        { name: 'kid1', at: 0.66, y: 0.62, state: 'idle' },
        { name: 'kid2', at: 0.26, y: 0.66, state: 'idle' },
      ],
      script: [['barney', 'room'], ['robin', 'catch']],
    },
  };

  M.ROOM_PLAN = PLAN;

  // Where each member of a room's crew sits when the page runs a crew (js/crew.js). Slot 0 is the room's boss, the others are
  // the agents added there, in the order they were added. A name is a seat from the world file, the same seats the app uses; a
  // fraction pair is a spot on the floor, for a room that has no seat for its boss.
  const SEATING = {
    apartment: ['desk-ceo', 'pc-4', 'pc-2', 'pc-9', 'pc-1'],
    maclarens: [{ at: 0.22, y: 0.30 }, 'cafe-seat-3', 'cafe-seat-10', 'cafe-seat-14', 'cafe-seat-8'],
    gnb: ['pc-12', 'pc-13', 'pc-14', 'pc-15', 'pc-16'],
    rooftop: [{ at: 0.42, y: 0.52 }, 'roof-1', 'roof-3', 'roof-2', 'roof-4'],
    barney: ['barney-boss', 'barney-1', 'barney-2', 'barney-3', 'barney-4'],
    columbia: ['columbia-boss', 'columbia-2', 'columbia-3', 'columbia-5', 'columbia-6'],
    lasertag: ['lasertag-boss', 'lasertag-3', 'lasertag-4', 'lasertag-1', 'lasertag-2'],
  };
  M.ROOM_SEATING = SEATING;

  M.initRooms = function initRooms(canvas, bubbleLayer, onRoom) {
    const W = 544, H = 352;
    let backdrop = null;
    let current = null;
    let fade = 1;          // 1 = fully visible
    let fadingTo = null;
    let nextLine = 1500;
    let scriptAt = 0;
    const actors = [];

    const scene = new M.Scene(canvas, {
      width: W, height: H, actors, bubbleLayer,
      fit(avail) {
        const scale = avail >= 1120 ? 2 : 1;
        return { scale, width: W, height: H };
      },
      update(dt, now, sc) { step(dt, sc); },
      draw(ctx, s, sc) { paint(ctx, s, sc); },
    });

    scene.onPick = (a) => {
      const kind = M.hasRoomLine(a.name, current) ? 'room' : 'catch';
      a.say(M.line(a.name, kind, current), 2600);
      a.setState('wave');
      setTimeout(() => { if (a.state === 'wave') a.setState(a.home || 'idle'); }, 1300);
    };

    function wander(a) {
      if (a.home === 'work' || a.target !== null || a.bubble) return;
      if (Math.random() > 0.012) return;
      const dx = (Math.random() - 0.5) * 90;
      const x = Math.max(16, Math.min(W - M.CELL.w - 16, a.x + dx));
      a.walkTo(x, () => a.setState(a.home || 'idle'));
    }

    function step(dt, sc) {
      if (fadingTo) {
        fade -= dt / 180;
        if (fade <= 0) { apply(fadingTo); fadingTo = null; fade = 0; }
        return;
      }
      if (fade < 1) fade = Math.min(1, fade + dt / 220);
      // someone who has just come in by the door fades in as they walk
      for (const a of actors) if (a.alpha !== undefined && a.alpha < 1) a.alpha = Math.min(1, a.alpha + dt / 320);
      if (M.reducedMotion()) return;

      for (const a of actors) wander(a);

      nextLine -= dt;
      if (nextLine <= 0) {
        nextLine = 2800 + Math.random() * 2400;
        const plan = PLAN[current];
        // with a crew, the room talks about the crew it has: its boss first, then whoever is at work or idle
        const script = scene.roster ? crewScript() : (plan ? plan.script : []);
        if (script.length) {
          const [who, kind] = script[scriptAt % script.length];
          scriptAt++;
          const a = actors.find((x) => x.name === who);
          if (a && !a.bubble) a.say(M.line(who, kind, current), 2800);
        }
      }
    }

    function crewScript() {
      return actors.map((a, i) => [a.name, i === 0 ? 'room' : (a.home === 'work' ? 'code' : 'idle')]);
    }

    /** Where slot `slot` of room `id` stands: its seat from the world file, or a spot on the floor. */
    function spotFor(id, slot) {
      const room = ROOMS[id];
      const want = (SEATING[id] || [])[slot];
      const seat = typeof want === 'string' && room ? room.seats.find((s) => s.name === want) : null;
      if (seat) return { x: seat.x - 1, y: seat.y - M.CELL.h + 10, seat: seat.name };
      const f = want && typeof want === 'object' ? want : { at: 0.2 + 0.13 * slot, y: 0.56 };
      return { x: Math.round(f.at * (W - M.CELL.w)), y: Math.round(f.y * H), seat: null };
    }

    /** Dress an actor as a member of the crew: where they sit, and whether they are at work. */
    function member(a, m, slot, spot) {
      a.slot = slot;
      a.boss = Boolean(m.boss);
      a.task = m.task || null;
      a.home = m.task ? 'work' : 'idle';
      a.seat = m.task ? spot.seat : null;     // a screen is lit only for someone at work
      return a;
    }

    function paint(ctx, s, sc) {
      const t = sc.elapsed;
      ctx.globalAlpha = fade;
      if (backdrop) ctx.drawImage(backdrop, 0, 0, W * s, H * s);
      else { ctx.fillStyle = '#20202c'; ctx.fillRect(0, 0, sc.canvas.width, sc.canvas.height); }

      const plan = PLAN[current] || {};
      const room = ROOMS[current];

      // Lit screens, wherever the world file says there is one.
      if ((plan.fx === 'screens' || plan.fx === 'umbrella' || plan.fx === 'night') && room) {
        for (const seat of room.seats) {
          if (!seat.screen) continue;
          const taken = actors.some((a) => a.seat === seat.name);
          if (!taken) continue;
          M.screenGlow(ctx, seat.screen, s, t + seat.x * 7);
        }
      }

      if (plan.fx === 'warm') M.warmWash(ctx, W, H, s, t);
      if (plan.fx === 'lasers') M.lasers(ctx, W, H, s, t);
      if (plan.fx === 'night') {
        ctx.globalAlpha = 0.22; ctx.fillStyle = '#121a33';
        ctx.fillRect(0, 0, sc.canvas.width, sc.canvas.height); ctx.globalAlpha = fade;
        M.rain(ctx, W, H, s, t, 30);
      }
      if (plan.fx === 'skyline') M.windowLights(ctx, 10, 26, W - 20, s, t, 3);
      if (plan.fx === 'umbrella') {
        // the yellow umbrella, parked by the apartment door
        M.umbrella(ctx, 452, 196, s, false);
      }
      ctx.globalAlpha = 1;
    }

    function apply(name) {
      current = name;
      const room = ROOMS[name];
      const plan = PLAN[name];
      actors.length = 0;
      scriptAt = 0;
      nextLine = 1200;
      if (!plan) return;
      const crew = typeof scene.roster === 'function' ? scene.roster(name) : null;
      if (crew) {
        // the room shows its crew and no one else: the boss, then the agents added here, each at their own seat
        crew.forEach((m, slot) => {
          const spot = spotFor(name, slot);
          const a = new M.Actor(m.name, { x: spot.x, y: spot.y, state: m.task ? 'work' : 'idle' });
          actors.push(member(a, m, slot, spot));
        });
      } else {
        for (const c of plan.cast) {
          const seat = c.seat && room ? room.seats.find((s) => s.name === c.seat) : null;
          const x = seat ? seat.x - 1 : Math.round(c.at * (W - M.CELL.w));
          const y = seat ? seat.y - M.CELL.h + 10 : Math.round(c.y * H);
          const a = new M.Actor(c.name, { x, y, state: c.state || 'idle' });
          a.home = c.state || 'idle';
          a.seat = c.seat || null;
          actors.push(a);
        }
      }
      if (onRoom) onRoom(name, room);
    }

    /** Switch rooms with a short fade. */
    scene.show = function show(name) {
      if (name === current || !ROOMS[name]) return;
      const first = !current;
      M.image(ROOMS[name].file).then((img) => {
        backdrop = img;
        if (first || M.reducedMotion()) {
          apply(name);
          fade = 1;
          scene.renderOnce();
          scene.sync();
        } else {
          fadingTo = name;
          scene.sync();
        }
      });
    };

    // ── the crew (js/crew.js) ──
    // Without a crew the page shows each room's own cast. With one, it sets `scene.roster(room)` to the people who are in
    // that room, and uses these three calls to change who is there while the room is on show.

    /** A new agent comes in by the room's door and walks to their seat. Ignored unless that room is the one on show. */
    scene.spawn = function spawn(id, m) {
      if (id !== current || fadingTo) return null;
      const spot = spotFor(id, m.slot);
      const door = (ROOMS[id] && ROOMS[id].door) || { x: W / 2, y: H - 16 };
      const moving = !M.reducedMotion();
      const a = new M.Actor(m.name, {
        x: moving ? Math.max(0, Math.min(W - M.CELL.w, Math.round(door.x - M.CELL.w / 2))) : spot.x,
        y: moving ? Math.max(0, Math.min(H - M.CELL.h, Math.round(door.y - 18))) : spot.y,
        state: 'idle',
      });
      member(a, m, m.slot, spot);
      actors.push(a);
      if (moving) {
        a.alpha = 0;
        a.walkTo(spot.x, spot.y, () => a.setState('idle'));
        a.say(M.line(m.name, 'catch', id), 2400);     // a bubble only while the scene is animating: nothing would clear it in a still frame
      }
      scene.renderOnce();
      return a;
    };

    /** Give someone in the room on show some work, or (with no task) take it away. */
    scene.work = function work(id, name, task) {
      if (id !== current || fadingTo) return;
      const a = actors.find((x) => x.name === name);
      if (!a) return;
      const spot = spotFor(id, a.slot);
      a.task = task || null;
      a.home = task ? 'work' : 'idle';
      a.seat = task ? spot.seat : null;
      const moving = !M.reducedMotion();
      if (task) {
        if (moving) { a.walkTo(spot.x, spot.y, () => a.setState('work')); a.say(task, 2600); }
        else { a.target = null; a.onArrive = null; a.x = spot.x; a.y = spot.y; a.setState('work'); }
      } else {
        a.target = null; a.targetY = null; a.onArrive = null;
        a.setState('idle');
        if (moving) a.say(M.line(a.name, 'idle', id), 2000);
      }
      scene.renderOnce();
    };

    /** Seat the room on show again from its roster, for when the crew was cleared. */
    scene.refresh = function refresh() {
      if (!current || fadingTo) return;
      apply(current);
      scene.renderOnce();
    };

    M.loadAtlas().then(() => scene.renderOnce());
    return scene;
  };
})(window.M);
