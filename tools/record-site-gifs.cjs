#!/usr/bin/env node
'use strict';

/**
 * Records the website's own animations as GIFs for the README (screenshots/motion/*.gif).
 *
 * It opens website/index.html in an offscreen Electron window, lets the page's real scenes play (speech bubbles included,
 * because they are part of the page), and captures the frames of each one at 2x pixel density with ffmpeg. Nothing is
 * mocked or re-drawn: what you see in a GIF is what the page shows.
 *
 *   npx electron tools/record-site-gifs.cjs            # or: npm run website:gifs
 *   npx electron tools/record-site-gifs.cjs --only street,arrive
 *
 * Needs ffmpeg on the PATH. Writes nothing outside screenshots/motion/.
 */

const { app, BrowserWindow } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'screenshots', 'motion');
const FPS = 12;
const GIF_WIDTH = 760;
// Window widths chosen so that each canvas is drawn at exactly one canvas pixel per CSS pixel (544 wide), which the
// 2x density then shows as crisp 2x2 blocks. At these widths the hero stage sits inside the phone page gutter of 12px on
// each side; a reel sits in a 3px-bordered frame inside a page gutter of 16px on each side.
const JOBS = [
  { id: 'street', file: 'street.gif', width: 568, element: '#hero-stage', ms: 15500, setup: '' },
  { id: 'arrive', file: 'reel-the-gang-arrives.gif', width: 582, element: '#reel-stage', ms: 14000, setup: "document.querySelector('#reel-tabs [data-id=arrive]').click();" },
  { id: 'office', file: 'reel-the-office-comes-alive.gif', width: 582, element: '#reel-stage', ms: 15000, setup: "document.querySelector('#reel-tabs [data-id=office]').click();" },
  { id: 'night', file: 'reel-the-late-night-session.gif', width: 582, element: '#reel-stage', ms: 13000, setup: "document.querySelector('#reel-tabs [data-id=night]').click();" },
  { id: 'ship', file: 'reel-the-legendary-deployment.gif', width: 582, element: '#reel-stage', ms: 14000, setup: "document.querySelector('#reel-tabs [data-id=ship]').click();" }
];

const only = (() => { const i = process.argv.indexOf('--only'); return i > 0 ? process.argv[i + 1].split(',') : null; })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ZOOM = 2;                          // page zoom 2 = 2x pixel density, so text and pixels are crisp
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});      // the script ends the app itself; closing a window between jobs must not

async function record(job, tmp) {
  const win = new BrowserWindow({ width: job.width * ZOOM, height: 800 * ZOOM, show: false, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false } });
  win.webContents.setFrameRate(30);
  win.webContents.on('render-process-gone', (_e, d) => console.error(`${job.id}: the page crashed (${d.reason})`));
  let latest = null;
  win.webContents.on('paint', (_e, _dirty, image) => { latest = image; });
  for (let attempt = 1; ; attempt++) {
    try { await win.loadFile(path.join(ROOT, 'website', 'index.html')); break; }
    catch (e) { if (attempt >= 4) throw e; await sleep(800); }      // the first load after another window closed can fail once
  }
  win.webContents.setZoomFactor(ZOOM);        // the window is job.width*ZOOM device pixels, so the page is job.width CSS pixels wide
  await win.webContents.executeJavaScript('document.fonts.ready.then(() => true)');
  await sleep(1800);

  const rect = await win.webContents.executeJavaScript(`(() => {
    document.documentElement.style.scrollBehavior = 'auto';
    document.querySelector('.nav').style.visibility = 'hidden';
    const el = document.querySelector('${job.element}');
    window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 20);
    ${job.setup}
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  await sleep(300);

  // wait for the first painted frame, then read its real size (device pixels)
  for (let i = 0; i < 50 && !latest; i++) await sleep(100);
  if (!latest) throw new Error(`${job.id}: nothing was painted`);
  const size = latest.getSize();
  const crop = { x: Math.round(rect.x * ZOOM), y: Math.round(rect.y * ZOOM), w: Math.round(rect.w * ZOOM) & ~1, h: Math.round(rect.h * ZOOM) & ~1 };
  console.log(`${job.id}: frame ${size.width}x${size.height}, page ${job.width} css px wide, crop ${crop.w}x${crop.h} at ${crop.x},${crop.y}`);

  const lossless = path.join(tmp, `${job.id}.mkv`);
  const enc = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${crop.w}x${crop.h}`, '-r', String(FPS), '-i', '-',
    '-vf', `scale=${GIF_WIDTH}:-2:flags=lanczos`, '-c:v', 'ffv1', lossless], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((res, rej) => { enc.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}`)))); enc.on('error', rej); });

  // one frame per 1/FPS of real time; if a tick runs late the last frame is repeated, so the GIF keeps real time
  const start = Date.now();
  let written = 0;
  while (Date.now() - start < job.ms) {
    const due = Math.floor(((Date.now() - start) * FPS) / 1000) + 1;
    if (latest && written < due) {
      const buf = latest.crop({ x: crop.x, y: crop.y, width: crop.w, height: crop.h }).toBitmap();
      if (buf.length === crop.w * crop.h * 4) {
        while (written < due) { if (!enc.stdin.write(buf)) await new Promise((r) => enc.stdin.once('drain', r)); written++; }
      }
    }
    await sleep(Math.max(1, 1000 / FPS / 3));
  }
  enc.stdin.end();
  await done;
  win.destroy();
  await sleep(800);

  const gif = path.join(OUT, job.file);
  const palette = path.join(tmp, `${job.id}.png`);
  const run = (args) => { const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' }); if (r.status !== 0) throw new Error('ffmpeg failed'); };
  run(['-i', lossless, '-vf', 'palettegen=max_colors=128:stats_mode=diff', palette]);
  run(['-i', lossless, '-i', palette, '-lavfi', 'paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', gif]);
  console.log(`${job.id}: ${written} frames -> ${path.relative(ROOT, gif)} (${(fs.statSync(gif).size / 1e6).toFixed(2)} MB)`);
}

app.whenReady().then(async () => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.error('ffmpeg is needed on the PATH'); app.exit(1); return; }
  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosbius-gifs-'));
  try {
    for (const job of JOBS.filter((j) => !only || only.includes(j.id))) await record(job, tmp);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
