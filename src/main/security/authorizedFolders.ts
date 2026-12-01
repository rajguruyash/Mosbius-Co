/**
 * The folders the person has started an agent in: the only ones a spawn nobody typed (the orchestrator's queue, voice)
 * may use. Kept in the app's data folder, which no agent can write.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { isWithin, real } from './filePolicy';

const resolved = (folder: string): string | null => {
  if (!isAbsolute(folder)) return null;
  try { return real(folder); } catch { return null; }
};

export class AuthorizedFolders {
  private readonly folders: Set<string>;

  constructor(private readonly file: string) {
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { saved = []; }
    this.folders = new Set(Array.isArray(saved) ? saved.filter((f): f is string => typeof f === 'string' && isAbsolute(f)) : []);
  }

  /** The person started an agent here. */
  add(folder: string): void {
    const where = resolved(folder);
    if (!where || this.folders.has(where)) return;
    this.folders.add(where);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.folders], null, 2), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { console.error('[authorized-folders] could not save:', e); }
  }

  /** Whether `folder` is one of them or inside one, followed to where it really leads. */
  allows(folder: string): boolean {
    const where = resolved(folder);
    return !!where && [...this.folders].some((root) => isWithin(where, root));
  }
}
