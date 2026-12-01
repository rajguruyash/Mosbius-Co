'use strict';

/**
 * The video of a team test: an orchestrator and three workers on four models, the way the app shows it.
 *
 * What goes in is what tools/huddle-validate.cjs --only team kept while the test ran: a picture of the app's window (when it was in
 * front) or of the Huddle (when that was), taken every few seconds, with the time it was taken, a caption for the moment and how
 * long to hold it. What comes out is the same kind of video as the Huddle's own: the whole desktop, and a camera that moves in on the
 * Huddle whenever it is being used and back out when the app is in front.
 *
 * The desktop is drawn here, not recorded: a dark display of the same shape as a laptop's (1280 x 800 points, at twice the pixel
 * density), the app's window or the Huddle where they were, and the labels set in the system's own fonts (tools/render-labels.swift,
 * because this machine's ffmpeg has no text filter). Nothing on the real screen is in it, and nothing needs the Screen Recording
 * permission. A clock in the corner says how much real time has passed, because a long wait is cut short.
 *
 *   const { composeTeamVideo } = require('./team-video.cjs');
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { renderCamera } = require('./camera-render.cjs');

const DISPLAY = { w: 1280, h: 800 };                    // points
const SCALE = 2;
const CANVAS = { w: DISPLAY.w * SCALE, h: DISPLAY.h * SCALE };
const VIDEO = { w: 1920, h: 1200 };
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const MENU = 56;                                        // the strip across the top, in pixels
const APP_AT = { y: 190 };                              // the app's window: centred, this far from the top (the caption goes above it)
const CAPTION_AT = { y: 72 };                           // a caption over the app's window
const HUDDLE_AT = { right: 56, y: 124 };                // the Huddle: this far from the right edge and the top
const COLUMN = { w: 500, gap: 40 };                     // beside the Huddle: who is who, and the caption, wrapped to this width
const BG = '0x0c0c13';

function ffmpeg(args, what) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed (${what}): ${(r.stderr || r.error?.message || '').slice(0, 500)}`);
}

function labelTool(tmp) {
  const out = path.join(tmp, 'render-labels');
  if (!fs.existsSync(out)) execFileSync('swiftc', ['-O', path.join(__dirname, 'render-labels.swift'), '-o', out], { stdio: 'pipe', timeout: 240_000 });
  return out;
}
function drawLabels(tmp, jobs) {
  if (!jobs.length) return;
  const file = path.join(tmp, `labels-${jobs.length}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(jobs));
  execFileSync(labelTool(tmp), [file], { stdio: 'pipe', timeout: 180_000 });
}

const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const png = (n) => (typeof n === 'number' ? n : 0);

/** Where the Huddle sits on the canvas, from the size of its picture (pixels). */
const huddleRect = (f) => ({ x: CANVAS.w - f.w - HUDDLE_AT.right, y: HUDDLE_AT.y, w: f.w, h: f.h });
const appRect = (f) => ({ x: Math.round((CANVAS.w - f.w) / 2), y: APP_AT.y, w: f.w, h: f.h });

/**
 * Where the camera looks to hold a window: the whole window with room around it, from the very top of the display down to a little below
 * it, against the right edge when the window is docked there. A view is { x, y, w } in points; its height follows the video's shape.
 */
function viewOf(rect, { dockRight = true } = {}) {
  const r = { x: rect.x / SCALE, y: rect.y / SCALE, w: rect.w / SCALE, h: rect.h / SCALE };
  const bottom = Math.min(DISPLAY.h, r.y + r.h + 44);
  const w = Math.max(Math.round((bottom * VIDEO.w) / VIDEO.h), Math.ceil(r.w + 24));
  if (w >= DISPLAY.w) return { x: 0, y: 0, w: DISPLAY.w };
  const x = dockRight ? Math.min(Math.max(0, Math.round(r.x + r.w + 8 - w)), DISPLAY.w - w) : Math.min(Math.max(0, Math.round(r.x + r.w / 2 - w / 2)), DISPLAY.w - w);
  return { x, y: 0, w };
}
const FULL = { x: 0, y: 0, w: DISPLAY.w };
const same = (a, b) => Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2 && Math.abs(a.w - b.w) < 2;

/** The empty display: a dark backdrop and a menu strip. */
function drawBase(file) {
  ffmpeg(['-f', 'lavfi', '-i', `color=c=${BG}:s=${CANVAS.w}x${CANVAS.h}`, '-vf', `drawbox=x=0:y=0:w=${CANVAS.w}:h=${MENU}:color=0x171722:t=fill,drawbox=x=0:y=${MENU - 2}:w=${CANVAS.w}:h=2:color=0x242434:t=fill`, '-frames:v', '1', file], 'the backdrop');
}

/**
 * One frame of the video: the backdrop with the app or the Huddle on it (with a shadow and a thin border), and the labels that belong to the
 * moment. `layers` are the pictures laid over the backdrop in order: { file, x, y }.
 */
function composeFrame({ base, window: win, layers, out }) {
  const inputs = ['-i', base];
  const chain = [];
  let last = '0:v';
  let n = 0;
  const next = () => `v${++n}`;
  if (win) {
    inputs.push('-i', win.file);
    const a = next();
    chain.push(`[${last}]drawbox=x=${win.x + 16}:y=${win.y + 20}:w=${win.w}:h=${win.h}:color=black@0.5:t=fill[${a}]`);
    const b = next();
    chain.push(`[${a}][1:v]overlay=${win.x}:${win.y}[${b}]`);
    const c = next();
    chain.push(`[${b}]drawbox=x=${win.x - 2}:y=${win.y - 2}:w=${win.w + 4}:h=${win.h + 4}:color=0x3c3c58:t=2[${c}]`);
    last = c;
  }
  for (const l of layers) {
    inputs.push('-i', l.file);
    const idx = (inputs.length - 2) / 2;
    const o = next();
    chain.push(`[${last}][${idx}:v]overlay=${l.x}:${l.y}[${o}]`);
    last = o;
  }
  ffmpeg([...inputs, '-filter_complex', chain.join(';') || 'null', '-map', chain.length ? `[${last}]` : '0:v', '-frames:v', '1', '-q:v', '2', out], 'a frame');
}

/**
 * Build the video.
 *
 *   frames: [{ file, t, mode: 'app' | 'huddle', w, h, caption, hold, view }]   the pictures, in order; t in real ms, hold in video ms
 *   team:   [{ name, role, model }]                                         who is who, for the title card and the side label
 *   cards:  { intro: { title, lines }, outro: { title, lines } }            the words on the first and last card
 *   startMs: when the test began (the clock counts from it)
 *   dir:    a folder to work in;  outDir: where the video goes;  name: its file name
 */
function composeTeamVideo({ frames, team, cards, startMs, dir, outDir, name = 'team-test', hold = { intro: 3600, outro: 6500 }, keepComposed = false }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const work = path.join(dir, 'composed');
  fs.mkdirSync(work, { recursive: true });

  // 1. the labels: one caption for each distinct sentence, a clock for each frame, the side label of who is who, and the two cards
  const labels = path.join(dir, 'labels');
  fs.mkdirSync(labels, { recursive: true });
  const captions = [...new Set(frames.map((f) => f.caption).filter(Boolean))];
  const jobs = [];
  captions.forEach((c, i) => {
    jobs.push({ out: path.join(labels, `caption-${i}.png`), bg: '#14141c', alpha: 0.92, padding: 26, radius: 16, lines: [{ text: c, size: 38, weight: 'bold', color: '#ffffff' }] });
    jobs.push({ out: path.join(labels, `column-${i}.png`), bg: '#14141c', alpha: 0.92, padding: 26, radius: 16, maxWidth: COLUMN.w - 52, minWidth: COLUMN.w, lines: [{ text: c, size: 38, weight: 'bold', color: '#ffffff' }] });
  });
  frames.forEach((f, i) => jobs.push({ out: path.join(labels, `clock-${i}.png`), bg: '#0c0c13', alpha: 1, padding: 6, radius: 6, lines: [{ text: `REAL TIME  ${mmss(f.t - startMs)}`, size: 28, weight: 'medium', color: '#ffd23f' }] }));
  jobs.push({ out: path.join(labels, 'title.png'), bg: 'none', padding: 4, lines: [{ text: 'Mosbius & Co  ·  team test', size: 28, weight: 'medium', color: '#c9c9d6' }] });
  jobs.push({
    out: path.join(labels, 'legend.png'), bg: '#14141c', alpha: 0.92, padding: 26, radius: 16, gap: 10, minWidth: COLUMN.w,
    lines: [{ text: 'WHO IS WHO', size: 24, weight: 'bold', color: '#ffd23f' }, ...team.flatMap((m) => [{ text: m.name, size: 32, weight: 'bold', color: '#ffffff' }, { text: `${m.role}  \u00b7  ${m.model}`, size: 24, weight: 'medium', color: '#aab0c4' }])]
  });
  for (const k of ['intro', 'outro']) {
    jobs.push({ out: path.join(labels, `${k}-title.png`), bg: '#14141c', alpha: 0.95, padding: 40, radius: 22, align: 'center', minWidth: 1500, lines: [{ text: cards[k].title, size: 64, weight: 'bold', color: '#ffffff' }] });
    jobs.push({ out: path.join(labels, `${k}-lines.png`), bg: '#14141c', alpha: 0.95, padding: 40, radius: 22, gap: 20, minWidth: 1500, lines: cards[k].lines.map((l) => (typeof l === 'string' ? { text: l, size: 38, weight: 'medium', color: '#dfe3f0' } : l)) });
  }
  drawLabels(dir, jobs);
  const imageSize = (file) => { const b = fs.readFileSync(file); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };    // a PNG's size, from its header
  const lab = (n) => path.join(labels, n);

  // 2. the frames
  const base = path.join(dir, 'base.png');
  drawBase(base);
  const out = [];                                                       // { file, hold (ms), view, mode }
  const add = (file, holdMs, view, mode, f = null) => out.push({ file, hold: holdMs, view, mode, f });
  const cardFrame = (k, i) => {
    const file = path.join(work, `${k}.jpg`);
    const t = imageSize(lab(`${k}-title.png`)), l = imageSize(lab(`${k}-lines.png`));
    const gap = 36, total = t.h + gap + l.h, y0 = Math.round((CANVAS.h - total) / 2);
    composeFrame({ base, layers: [{ file: lab(`${k}-title.png`), x: Math.round((CANVAS.w - t.w) / 2), y: y0 }, { file: lab(`${k}-lines.png`), x: Math.round((CANVAS.w - l.w) / 2), y: y0 + t.h + gap }], out: file });
    return file;
  };
  add(cardFrame('intro'), hold.intro, FULL, 'card');

  const sideLabel = imageSize(lab('legend.png'));
  const titleLabel = imageSize(lab('title.png'));
  frames.forEach((f, i) => {
    const file = path.join(work, `f${String(i).padStart(5, '0')}.jpg`);
    const clock = imageSize(lab(`clock-${i}.png`));
    const clockY = Math.round((MENU - clock.h) / 2);
    const layers = [];
    let win = null;
    let view = FULL;
    const ci = f.caption ? captions.indexOf(f.caption) : -1;
    if (f.mode === 'huddle') {
      // the Huddle at the right, as it docks; beside it, who is who and the caption; the clock over its right edge
      win = { file: f.file, ...huddleRect(f) };
      const colX = win.x - COLUMN.gap - COLUMN.w;
      layers.push({ file: lab('legend.png'), x: colX, y: HUDDLE_AT.y });
      let colH = sideLabel.h;
      if (ci >= 0) { const c = imageSize(lab(`column-${ci}.png`)); layers.push({ file: lab(`column-${ci}.png`), x: colX, y: HUDDLE_AT.y + sideLabel.h + 24 }); colH += 24 + c.h; }
      layers.push({ file: lab(`clock-${i}.png`), x: win.x + win.w - clock.w, y: clockY });
      view = viewOf({ x: colX, y: win.y, w: COLUMN.w + COLUMN.gap + win.w, h: Math.max(win.h, colH) });
    } else {
      win = { file: f.file, ...appRect(f) };
      if (f.view === 'floor') view = floorView(win);
      // the clock stays in frame: at the right of the display, or at the right edge of the part of it the camera is on
      const clockX = f.view === 'floor' ? Math.round((view.x + view.w) * SCALE - clock.w - 16) : CANVAS.w - clock.w - 28;
      layers.push({ file: lab('title.png'), x: 28, y: Math.round((MENU - titleLabel.h) / 2) }, { file: lab(`clock-${i}.png`), x: clockX, y: clockY });
      if (ci >= 0) layers.push({ file: lab(`caption-${ci}.png`), x: win.x, y: CAPTION_AT.y });
    }
    composeFrame({ base, window: win, layers, out: file });
    add(file, f.hold ?? 120, view, f.mode, f);
  });
  add(cardFrame('outro'), hold.outro, FULL, 'card');

  // 3. the pictures in order, each held for its time: the desktop, before the camera
  const list = path.join(dir, 'frames.txt');
  const lines = [];
  out.forEach((o) => lines.push(`file '${o.file}'`, `duration ${Math.max(0.04, o.hold / 1000).toFixed(4)}`));
  lines.push(`file '${out.at(-1).file}'`);
  fs.writeFileSync(list, lines.join('\n'));
  const raw = path.join(dir, `${name}-desktop.mp4`);
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-an', raw], 'the desktop video');

  // 4. the camera: wide while the app is in front, in on the Huddle when it is in use, and a glide between
  let clock = 0;
  const starts = out.map((o) => { const s = clock; clock += o.hold / 1000; return s; });
  const length = clock;
  const views = [{ t: 0, ...FULL }];
  let current = FULL, lastT = 0;
  out.forEach((o, i) => {
    if (same(o.view, current)) return;
    const zoomingIn = o.view.w < current.w;
    const delay = zoomingIn ? 0.5 : 0.15;                               // the Huddle is seen arriving before the camera goes to it
    const dur = zoomingIn ? 1.5 : 1.1;
    const from = Math.max(starts[i] + delay, lastT + 0.05);
    views.push({ t: from, ...current }, { t: from + dur, ...o.view });
    lastT = from + dur;
    current = o.view;
  });
  views.push({ t: Math.max(length, lastT + 0.1), ...current });
  const mp4 = path.join(outDir, `${name}.mp4`);
  renderCamera({ input: raw, output: mp4, from: 0, to: length, views, display: DISPLAY, scale: SCALE, size: VIDEO });

  // 5. a still for the page, and a sheet of the whole video to look at
  const poster = path.join(outDir, `${name}-poster.jpg`);
  const posterAt = out.findIndex((o, i) => o.mode === 'huddle' && o.f?.caption && /working|assign|three/i.test(o.f.caption));
  ffmpeg(['-ss', String(Math.max(0, (posterAt >= 0 ? starts[posterAt] : length / 2) + 0.2)), '-i', mp4, '-frames:v', '1', '-q:v', '3', poster], 'the poster');
  const sheet = path.join(outDir, `${name}-sheet.jpg`);
  ffmpeg(['-i', mp4, '-vf', `fps=${(Math.min(30, Math.ceil(length / 4)) / length).toFixed(4)},scale=480:-1,tile=5x6`, '-frames:v', '1', '-q:v', '4', sheet], 'the sheet');
  if (!keepComposed) fs.rmSync(work, { recursive: true, force: true });
  return { mp4, poster, sheet, seconds: Math.round(length * 10) / 10, views, frames: out.length };
}

/** Where the camera looks to see the office floor, in the app's window: its left part, under the title bar and above the agent row. */
function floorView(win) {
  const r = { x: win.x / SCALE, y: win.y / SCALE, w: win.w / SCALE, h: win.h / SCALE };
  const w = Math.round(r.w * 0.64);
  return { x: Math.round(r.x + 6), y: Math.round(CAPTION_AT.y / SCALE - 6), w };
}

module.exports = { composeTeamVideo, viewOf, DISPLAY, SCALE, CANVAS, VIDEO };
