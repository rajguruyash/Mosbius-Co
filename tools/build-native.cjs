#!/usr/bin/env node
'use strict';

/**
 * Build the app's small native helpers (macOS only):
 *   native/procguard/mosbius-procguard.c         finds every process an agent's sandbox started, so that Pause and Halt
 *                                                reach processes that detached themselves;
 *   native/codexjail/mosbius-codex-helper.c      the one program a jailed Codex may start: its route to the command
 *                                                server and to the app's hooks.
 *
 *   node tools/build-native.cjs            -> resources/native/ (universal: Apple silicon and Intel)
 *
 * Needs Apple's compiler (Xcode command line tools). On other systems there is nothing to build.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'native', 'procguard', 'mosbius-procguard.c');
const OUTPUT = path.join(ROOT, 'resources', 'native', 'mosbius-procguard');

const CODEX_SOURCE = path.join(ROOT, 'native', 'codexjail', 'mosbius-codex-helper.c');
const CODEX_OUTPUT = path.join(ROOT, 'resources', 'native', 'mosbius-codex-helper');

/** Compile a helper to `output`. Skips the work when the output is newer than the source. */
function compile(source, output, arches) {
  if (process.platform !== 'darwin') return null;
  try { if (fs.statSync(output).mtimeMs >= fs.statSync(source).mtimeMs) return output; } catch { /* not built yet */ }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync('/usr/bin/cc', ['-O2', '-Wall', '-Wextra', '-Werror', ...arches.flatMap((a) => ['-arch', a]), '-o', output, source], { stdio: 'inherit' });
  return output;
}
const UNIVERSAL = ['arm64', 'x86_64'];
const buildProcguard = (output = OUTPUT, { arches = UNIVERSAL } = {}) => compile(SOURCE, output, arches);
const buildCodexHelper = (output = CODEX_OUTPUT, { arches = UNIVERSAL } = {}) => compile(CODEX_SOURCE, output, arches);

module.exports = { buildProcguard, buildCodexHelper, SOURCE, OUTPUT, CODEX_SOURCE, CODEX_OUTPUT };

if (require.main === module) {
  const built = [buildProcguard(), buildCodexHelper()].filter(Boolean);
  console.log(built.length ? `native helpers: ${built.map((f) => path.relative(ROOT, f)).join(', ')}` : 'native helpers: nothing to build on this system');
}
