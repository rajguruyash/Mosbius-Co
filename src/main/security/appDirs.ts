/**
 * Where the app keeps what agents must not touch, and where its small native helper is.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * `runtime` holds the scripts, connection file and settings the app runs agents with; every agent is denied writes to
 * the whole of the app's data folder, which holds it. `fences` holds the sandbox fences (see agentProcesses.ts), which
 * some agents' sandboxes must be able to write, so it sits beside the data folder, not inside it.
 */
export function securityDirs(userData: string): { appData: string; runtime: string; fences: string } {
  return { appData: userData, runtime: join(userData, 'runtime'), fences: join(dirname(userData), `${basename(userData)} fences`) };
}

interface NativeWhere { packaged: boolean; appRoot: string; resources: string }
const buildFailed = new Set<string>();

/** A native helper: shipped with the app, or compiled from source when running from a checkout. macOS only. */
function nativeHelper(o: NativeWhere, name: string, source: string[]): string | null {
  if (process.platform !== 'darwin') return null;
  const file = join(o.packaged ? o.resources : join(o.appRoot, 'resources'), 'native', name);
  if (existsSync(file)) return file;
  if (o.packaged || buildFailed.has(name)) return null;
  try {
    mkdirSync(dirname(file), { recursive: true });
    execFileSync('/usr/bin/cc', ['-O2', '-o', file, join(o.appRoot, 'native', ...source)], { timeout: 60_000 });
    return file;
  } catch (e) {
    buildFailed.add(name);
    console.error(`[security] could not build ${name} (Xcode command line tools?):`, (e as Error).message);
    return null;
  }
}

/** Finds every process an agent's sandbox started (Halt and Pause). */
export const procguardPath = (o: NativeWhere): string | null => nativeHelper(o, 'mosbius-procguard', ['procguard', 'mosbius-procguard.c']);
/** The one program a jailed Codex may start (security/codexRuntime.ts). */
export const codexHelperPath = (o: NativeWhere): string | null => nativeHelper(o, 'mosbius-codex-helper', ['codexjail', 'mosbius-codex-helper.c']);
