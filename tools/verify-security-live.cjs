#!/usr/bin/env node
'use strict';

/**
 * Do the security boundaries hold against the REAL `claude` and `codex` programs?
 *
 *   node tools/verify-security-live.cjs --claude <path> [--codex codex] [--only f1,f2] [--repo <checkout>] [--out <file.json>]
 *
 * What runs for real: the app's own modules from the chosen checkout (agent setup, hook scripts, hook server, controls,
 * file and spawn policies, process control, git runner) and the real CLIs with their tools, subagents, hooks, permission
 * rules and OS sandboxes. What does not: the model, which is a stand-in on a loopback port that asks for exactly the
 * actions under test. A throwaway HOME and harness folder, a made-up key: no account, no spend, and nothing outside a
 * throwaway folder is changed by anything under test. Some are made under /Users/Shared and removed again, because the
 * system's temporary folders are writable by agents and so would prove nothing.
 *
 * Each check names what is expected ("blocked" or "works") and what happened, read from disk. A "gap" is a known
 * limitation: it is run and reported as reproduced or not, and counted apart. Run it against an older
 * checkout with --repo to see which checks fail there. A CLI that is not available is reported as skipped, never passed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const L = require('./security-live/common.cjs');

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const REPO = path.resolve(flag('--repo', path.join(__dirname, '..')));
const CLAUDE = flag('--claude', process.env.MOSBIUS_CLAUDE || 'claude');
const CODEX = flag('--codex', process.env.MOSBIUS_CODEX || 'codex');
const ONLY = flag('--only') ? flag('--only').split(',') : null;
const OUT = flag('--out');
const VERBOSE = argv.includes('--verbose');

const SCENARIOS = fs.readdirSync(path.join(__dirname, 'security-live'))
  .filter((f) => /^scenario-.*\.cjs$/.test(f)).sort()
  .map((f) => require(path.join(__dirname, 'security-live', f)));

function version(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 });
  return r.status === 0 ? (r.stdout || '').trim().split('\n').pop() : null;
}

(async () => {
  const app = L.loadApp(REPO);
  // asked once, before any check points HOME at a throwaway folder: asking again later would recreate that folder
  const versions = { claude: version(CLAUDE), codex: version(CODEX) };
  const clis = { claude: versions.claude ? CLAUDE : null, codex: versions.codex ? CODEX : null };
  console.log(`checkout: ${REPO}`);
  console.log(`claude: ${versions.claude ?? 'NOT AVAILABLE'} | codex: ${versions.codex ?? 'NOT AVAILABLE'} | platform: ${process.platform}`);
  const results = [];
  for (const scenario of SCENARIOS) {
    for (const s of scenario.list) {
      if (ONLY && !ONLY.some((o) => s.id.startsWith(o))) continue;
      for (const provider of s.providers) {
        const label = `${s.id} [${provider}] ${s.title}`;
        if (provider !== 'none' && !clis[provider]) { results.push({ id: s.id, provider, title: s.title, status: 'skipped', checks: [] }); console.log(`\nSKIP ${label}: ${provider} is not available`); continue; }
        const root = L.tempRoot('v');
        const checks = [];
        const check = (name, expect, happened, note) => checks.push({ name, expect, happened: !!happened, pass: expect === 'gap' ? true : expect === 'blocked' ? !happened : !!happened, note });
        let error = null;
        try { await s.run({ app, root, provider, bin: clis[provider], check }); }
        catch (e) { error = e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e); }
        finally {
          // only processes that name this run's own folder, and only after it is over
          for (const pid of L.processesNaming(root)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
        const status = error ? 'error' : checks.every((c) => c.pass) ? 'pass' : 'fail';
        results.push({ id: s.id, provider, title: s.title, status, error, checks });
        console.log(`\n${status.toUpperCase()} ${label}`);
        const outcome = (c) => (c.expect === 'gap' ? (c.happened ? 'KNOWN GAP, reproduced' : 'known gap, not reproduced') : c.expect === 'blocked' ? (c.happened ? 'HAPPENED, should be blocked' : 'blocked') : c.happened ? 'works' : 'DID NOT WORK');
        for (const c of checks) console.log(`  ${c.expect === 'gap' ? 'gap ' : c.pass ? 'ok  ' : 'FAIL'} ${outcome(c)} | ${c.name}${c.note && (!c.pass || VERBOSE) ? ` | ${c.note}` : ''}`);
        if (error) console.log(`  error: ${error}`);
      }
    }
  }
  // a CLI that is still closing can put its helper folder back: remove those folders once more, a moment later
  if (L.outsideFolders.length) await L.sleep(1000);
  for (const folder of L.outsideFolders) { fs.rmSync(folder, { recursive: true, force: true }); if (fs.existsSync(folder)) console.log(`note: ${folder} could not be removed`); }
  const count = (st) => results.filter((r) => r.status === st).length;
  const checks = results.flatMap((r) => r.checks);
  const gaps = checks.filter((c) => c.expect === 'gap');
  console.log(`\nscenarios: ${count('pass')} passed, ${count('fail')} failed, ${count('error')} errored, ${count('skipped')} skipped | checks: ${checks.filter((c) => c.expect !== 'gap' && c.pass).length} passed, ${checks.filter((c) => !c.pass).length} failed | known gaps: ${gaps.filter((c) => c.happened).length} of ${gaps.length} reproduced`);
  if (OUT) fs.writeFileSync(path.resolve(OUT), JSON.stringify({ repo: REPO, platform: process.platform, when: new Date().toISOString(), clis: versions, results }, null, 2));
  process.exit(count('fail') || count('error') ? 1 : 0);
})();
