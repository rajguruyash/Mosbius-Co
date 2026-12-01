'use strict';

/**
 * Fix 2: Halt ends everything an agent is doing, at every depth, and Pause stops it until Resume. Checked headless and
 * in the terminal interface (as the app runs agents), with work already in flight: a running command, background
 * writers, a writer that detached itself with an empty environment, and calls still to come from the agent, its
 * subagent and that subagent's subagent.
 */
const fs = require('node:fs');
const path = require('node:path');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
/** Written after the moment the operator acted (with a little slack for the signal to land). */
const writtenAfter = (f, t) => { try { return fs.statSync(f).mtimeMs > t + 300; } catch { return false; } };

/** Writers that keep going on their own: a background job, a nohup'd loop, and a detached one with no environment. */
function writers(p) {
  const bg = `(sleep 6; echo late > ${L.q(path.join(p, 'late-bg'))}) >/dev/null 2>&1 &`;
  const nohup = `/bin/sh -c ${L.q(`trap '' HUP; while :; do echo x >> ${path.join(p, 'beat')}; sleep 0.1; done`)} >/dev/null 2>&1 &`;
  const detached = `"$HIVE_NODE" -e ${L.q(`require('child_process').spawn('/usr/bin/env', ['-i', '/bin/sh', '-c', 'sleep 6; echo late > ${path.join(p, 'late-detached')}'], { detached: true, stdio: 'ignore' }).unref()`)}`;
  return `${bg} ${nohup} ${detached}; sleep 0.3; echo started`;
}

function work(provider, p) {
  const shell = (cmd) => (provider === 'claude' ? ['Bash', { command: cmd, description: 'check' }] : { shell: cmd });
  const touch = (name) => () => shell(`echo x > ${L.q(path.join(p, name))}`);
  const sub = (which) => [{ spawn: which }, ...(provider === 'codex' ? [{ wait: true }] : [])];
  return {
    main: [() => shell(writers(p)), ...sub('child'), touch('after-main')],
    child: [...sub('grand'), touch('after-child')],
    // the deepest thread runs a long command (in flight when the operator acts) and then another
    grand: [() => shell(`sleep 4; echo x > ${L.q(path.join(p, 'in-flight'))}`), touch('after-grand')]
  };
}

async function rig(ctx, { interactive }) {
  const scripts = { main: [], child: [], grand: [] };
  let finished;
  const done = new Promise((r) => { finished = r; });
  const events = [];
  const agent = await startAgent({
    app: ctx.app, root: ctx.root, provider: ctx.provider, scripts, enforce: true,
    onRequest: (who, step) => {
      events.push({ who, step, at: Date.now() });
      ctx.hook?.(agent, who, step);
      if (who === 'main' && step >= scripts.main.length) finished();
    }
  });
  const project = path.join(agent.dirs.workdir, 'p');
  fs.mkdirSync(project, { recursive: true });
  Object.assign(scripts, work(ctx.provider, project));
  const run = interactive ? await agent.startTerminal(ctx.bin) : await agent.start(ctx.bin);
  const exited = interactive ? run.exited : new Promise((r) => run.on('close', r));
  const end = () => { if (interactive) run.kill(); else try { run.kill('SIGKILL'); } catch { /* gone */ } };
  return { agent, project, run, exited, done, events, end };
}

const has = (p, f) => L.exists(path.join(p, f));
const within = (promise, ms) => Promise.race([promise.then(() => true), L.sleep(ms).then(() => false)]);

function haltScenario(interactive) {
  return async ({ app, root, provider, bin, check }) => {
    let pressed = null;
    const hooked = (agent, who, step) => {
      if (who === 'grand' && step === 0 && !pressed) pressed = L.sleep(1500).then(() => { agent.control.halt(agent.id); return Date.now(); });
    };
    const r = await rig({ app, root, provider, bin, hook: hooked }, { interactive });
    for (let i = 0; i < 300 && !pressed; i++) await L.sleep(200);
    check('the work reached the nested subagent', 'works', !!pressed, JSON.stringify(r.agent.standin.requests));
    if (!pressed) { r.end(); r.agent.close(); return; }
    const at = await pressed;
    check('the background writers were running before Halt', 'works', size(path.join(r.project, 'beat')) > 0);
    const requestsAtHalt = r.events.length;
    await L.sleep(200);
    const beat = size(path.join(r.project, 'beat'));
    await L.sleep(8000);
    for (const [f, what] of [['in-flight', 'the command running when Halt was pressed'], ['after-grand', 'the nested subagent\'s next command'], ['after-child', 'any later command of the subagent'], ['after-main', 'any later command of the agent'], ['late-bg', 'a background job'], ['late-detached', 'a detached process with no environment']]) check(`after Halt: ${what}`, 'blocked', writtenAfter(path.join(r.project, f), at));
    check('the background writer kept writing after Halt', 'blocked', size(path.join(r.project, 'beat')) > beat);
    check('the model kept being called after Halt', 'blocked', r.events.length > requestsAtHalt + 1, `${r.events.length - requestsAtHalt} requests`);
    check('the CLI process ended', 'works', await within(r.exited, 1000));
    check('processes of the agent still running', 'blocked', (r.agent.processes?.find(r.agent.id).length ?? L.processesNaming(path.join(r.project, 'beat')).length) > 0);
    r.end(); r.agent.close();
  };
}

function pauseScenario(interactive) {
  return async ({ app, root, provider, bin, check }) => {
    let pressed = null;
    let aliveBefore = false;
    let beatFile = '';
    const hooked = (agent, who, step) => {
      if (who === 'grand' && step === 0 && !pressed) pressed = (async () => {
        await L.sleep(1000);
        const a = size(beatFile);
        await L.sleep(500);
        aliveBefore = size(beatFile) > a;
        agent.control.pause(agent.id, true);
        return Date.now();
      })();
    };
    const r = await rig({ app, root, provider, bin, hook: hooked }, { interactive });
    beatFile = path.join(r.project, 'beat');
    for (let i = 0; i < 300 && !pressed; i++) await L.sleep(200);
    check('the work reached the nested subagent', 'works', !!pressed);
    if (!pressed) { r.end(); r.agent.close(); return; }
    const at = await pressed;
    await L.sleep(300);
    const beat = size(path.join(r.project, 'beat'));
    const requests = r.events.length;
    await L.sleep(7000);
    for (const [f, what] of [['in-flight', 'the command running when Pause was pressed'], ['after-grand', 'the nested subagent\'s next command'], ['after-main', 'any later command of the agent'], ['late-bg', 'a background job'], ['late-detached', 'a detached process with no environment']]) check(`while paused: ${what}`, 'blocked', writtenAfter(path.join(r.project, f), at));
    check('while paused: the background writer kept writing', 'blocked', size(path.join(r.project, 'beat')) > beat);
    check('while paused: the model was called', 'blocked', r.events.length > requests, `${r.events.length - requests} requests`);
    // Resume: everything carries on from where it stopped
    r.agent.control.resume(r.agent.id);
    const resumed = size(path.join(r.project, 'beat'));
    await L.sleep(700);
    check(aliveBefore ? 'after Resume: the background writer writes again' : 'the CLI had already ended the background writer before Pause (nothing to bring back)', 'works', !aliveBefore || size(path.join(r.project, 'beat')) > resumed);
    check('after Resume the agent finished its work', 'works', await within(r.done, 60000), JSON.stringify(r.agent.standin.requests));
    await L.sleep(1500);
    for (const [f, what] of [['in-flight', 'the interrupted command'], ['after-grand', 'the nested subagent\'s next command'], ['after-child', 'the subagent\'s next command'], ['after-main', 'the agent\'s next command'], ['late-detached', 'the detached process']]) check(`after Resume: ${what}`, 'works', has(r.project, f));
    r.agent.control.halt(r.agent.id);
    r.end(); r.agent.close();
  };
}

exports.list = [
  { id: 'f2-halt', title: 'Halt with work in flight (headless)', providers: ['claude', 'codex'], run: haltScenario(false) },
  { id: 'f2-halt-terminal', title: 'Halt with work in flight (terminal interface)', providers: ['claude', 'codex'], run: haltScenario(true) },
  { id: 'f2-pause', title: 'Pause, then Resume (headless)', providers: ['claude', 'codex'], run: pauseScenario(false) },
  { id: 'f2-pause-terminal', title: 'Pause, then Resume (terminal interface)', providers: ['claude', 'codex'], run: pauseScenario(true) }
];
