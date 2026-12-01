/**
 * Which agents are held (paused or halted), kept where agents cannot write it, so a restart of the app never lets one
 * run again without an explicit Resume.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type HoldReason = 'paused' | 'halted';

export function loadHeld(file: string): Record<string, HoldReason> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { held?: Record<string, unknown> };
    const out: Record<string, HoldReason> = {};
    for (const [id, why] of Object.entries(raw.held ?? {})) if (why === 'paused' || why === 'halted') out[id] = why;
    return out;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[control] could not read the held agents:', (e as Error).message);
    return {};
  }
}

/** Written to a temporary file first and renamed over, so a crash cannot leave half a file. */
export function saveHeld(file: string, held: Record<string, HoldReason>): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ held }, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
