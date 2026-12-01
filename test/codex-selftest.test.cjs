'use strict';

/** A new Codex program is tested offline before agents may use it (security/codexSelfTest.ts). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { buildCodexHelper, buildProcguard } = require('../tools/build-native.cjs');

const { CodexSelfTest } = loadTs('src/main/security/codexSelfTest.ts');
const { nativeCodex } = loadTs('src/main/security/codexBinary.ts');
const mac = process.platform === 'darwin';

test('a pass is remembered for these contents only; a failure is tried again', async () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mv-es-st-'));
  const program = path.join(root, 'codex'); fs.writeFileSync(program, 'one');
  const runs = [];
  let verdict = { ok: false, why: 'a local environment is offered' };
  const make = () => new CodexSelfTest({ dir: path.join(root, 'cache'), helper: () => null, sandboxed: () => ({ pids: [], checked: false }), run: async () => { runs.push(1); return verdict; } });
  const a = make();
  assert.deepEqual(await a.check({ program, pathDirs: [] }), verdict);
  assert.deepEqual(await a.check({ program, pathDirs: [] }), verdict);
  assert.equal(runs.length, 2, 'a failure is not remembered');
  verdict = { ok: true };
  await Promise.all([a.check({ program, pathDirs: [] }), a.check({ program, pathDirs: [] })]);
  assert.equal(runs.length, 3, 'checks at the same moment share one run');
  await make().check({ program, pathDirs: [] });
  assert.equal(runs.length, 3, 'a pass is remembered across restarts');
  fs.writeFileSync(program, 'two, an update');
  await make().check({ program, pathDirs: [] });
  assert.equal(runs.length, 4, 'changed contents are tested again');
  const broken = new CodexSelfTest({ dir: path.join(root, 'c2'), helper: () => null, sandboxed: () => ({ pids: [], checked: false }), run: async () => { throw new Error('boom'); } });
  assert.match((await broken.check({ program, pathDirs: [] })).why, /could not run \(boom\)/);
  fs.rmSync(root, { recursive: true, force: true });
});

const installed = (() => { const r = spawnSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8', env: { PATH: `${process.env.PATH}:/opt/homebrew/bin` } }); return r.status === 0 ? r.stdout.trim() : null; })();
test('the Codex installed here passes, and a version that behaves differently fails', { skip: !mac || !installed, timeout: 240_000 }, async () => {
  const codex = nativeCodex(installed);
  assert.ok(codex, installed);
  const root = fs.realpathSync(fs.mkdtempSync('/Users/Shared/mv-es-st-'));
  const arch = { arches: [process.arch === 'x64' ? 'x86_64' : 'arm64'] };
  const helper = buildCodexHelper(path.join(root, 'helper'), arch), procguard = buildProcguard(path.join(root, 'procguard'), arch);
  const sandboxed = (f) => { const r = spawnSync(procguard, [f.allow, f.deny, String(f.since)], { encoding: 'utf8' }); return { checked: r.status === 0, pids: r.stdout.split('\n').map(Number).filter(Boolean) }; };
  const lines = [];
  try {
    const real = new CodexSelfTest({ dir: path.join(root, 'ok'), helper: () => helper, sandboxed, log: (l) => lines.push(l) });
    const first = await real.check(codex);
    if (!first.ok) console.log('SELFTEST-LOG', lines.join('\n'));
    assert.deepEqual(first, { ok: true });
    // a helper that cannot join Codex to its server stands in for a Codex update that ignores or changes the setting
    const broken = new CodexSelfTest({ dir: path.join(root, 'no'), helper: () => '/usr/bin/false', sandboxed, timeoutMs: 30_000 });
    const verdict = await broken.check(codex);
    assert.equal(verdict.ok, false);
    assert.match(verdict.why, /did not start|did not finish|did not succeed/);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});
