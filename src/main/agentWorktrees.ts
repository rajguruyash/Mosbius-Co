/**
 * The app's agent worktrees (`<harness>/worktrees/<agent>`): where a new one may go, what each one holds, and deleting
 * one because the person asked. Nothing here runs by itself, and no terminal ending ever removes a worktree.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { holdsWork, inspectWorktree, listWorktrees, mainRepoRoot, removeWorktree, type WorktreeContents } from './git';
import { unlinkWorktreeDeps } from './worktreeDeps';

export interface AgentWorktree {
  folder: string;
  path: string;
  /** The project it belongs to; null when it is not a working worktree any more. */
  repo: string | null;
  branch: string | null;
  holds: WorktreeContents | null;
  holdsWork: boolean;
  /** Changes whenever what it holds changes: a deletion applies only to what the person was shown. */
  fingerprint: string;
  /** Why it cannot be read as a worktree; it is then left alone. */
  broken?: string;
}

export type DeleteAnswer =
  | { ok: true }
  | { ok: false; reason: 'not-an-agent-worktree' | 'in-use' | 'holds-work' | 'changed' | 'failed'; error: string };

/** The first path under `wtPath`'s folder named like it (`name`, then `name-2`, …) that does not exist yet: a new
 *  agent never takes over, or replaces, what an earlier run left there. */
export function freeWorktreePath(wtPath: string): string {
  let free = wtPath;
  for (let n = 2; existsSync(free); n++) free = `${wtPath}-${n}`;
  return free;
}

function fingerprintOf(c: WorktreeContents): string {
  return createHash('sha256').update(JSON.stringify([c.branch, c.changed, c.untracked, c.ignored, c.nested, c.operation, c.loneCommits, c.unknown])).digest('hex').slice(0, 16);
}

/** The agent worktree at `path`, or null when `path` is not a folder directly inside `root` (links never count). */
async function agentWorktreeAt(root: string, path: string): Promise<AgentWorktree | null> {
  const target = resolve(path);
  try {
    if (await realpath(dirname(target)) !== await realpath(root)) return null;
    if (!(await lstat(target)).isDirectory()) return null;
  } catch { return null; }
  const entry: AgentWorktree = { folder: basename(target), path: target, repo: null, branch: null, holds: null, holdsWork: true, fingerprint: '' };
  const broken = (why: string): AgentWorktree => ({ ...entry, broken: why });
  try {
    if (!(await lstat(join(target, '.git'))).isFile()) return broken('it is not a git worktree');
  } catch { return broken('it is not a git worktree'); }
  const repo = await mainRepoRoot(target);
  if (!repo) return broken('its project could not be found');
  const real = await realpath(target);
  const listed = await listWorktrees(repo);
  const same = async (p: string): Promise<boolean> => { try { return await realpath(p) === real; } catch { return false; } };
  if (!Array.isArray(listed) || !(await Promise.all(listed.map((w) => same(w.path)))).some(Boolean) || await same(repo)) {
    return broken('its project does not list it as a worktree');
  }
  const holds = await inspectWorktree(target, { origin: repo });
  return { ...entry, repo, branch: holds.branch, holds, holdsWork: holdsWork(holds), fingerprint: fingerprintOf(holds) };
}

export async function listAgentWorktrees(root: string): Promise<AgentWorktree[]> {
  if (!existsSync(root)) return [];
  const folders = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const out: AgentWorktree[] = [];
  // one at a time: each look runs several git commands
  for (const folder of folders) {
    const found = await agentWorktreeAt(root, join(root, folder));
    if (found) out.push(found);
  }
  return out;
}

/**
 * Delete one agent worktree because the person asked. Refused while any terminal is running in it; refused when it
 * holds work unless `discard`; refused when what it holds is no longer what the person saw (`fingerprint`). Its branch,
 * with every commit on it, stays in the project.
 */
export async function deleteAgentWorktree(request: {
  root: string; path: string; fingerprint?: string; discard: boolean; inUse: (path: string) => boolean;
}): Promise<DeleteAnswer> {
  const entry = await agentWorktreeAt(request.root, request.path);
  if (!entry || entry.broken || !entry.repo) {
    return { ok: false, reason: 'not-an-agent-worktree', error: entry?.broken ?? 'Only an agent worktree can be deleted here.' };
  }
  const busy: DeleteAnswer = { ok: false, reason: 'in-use', error: 'A terminal is running in it. End that agent first.' };
  if (request.inUse(entry.path)) return busy;
  if (request.fingerprint !== undefined && request.fingerprint !== entry.fingerprint) {
    return { ok: false, reason: 'changed', error: 'What it holds has changed since you looked. Check it again.' };
  }
  if (entry.holdsWork && !request.discard) {
    return { ok: false, reason: 'holds-work', error: 'It holds work that exists nowhere else.' };
  }
  const link = await unlinkWorktreeDeps(entry.repo, entry.path);
  if (!link.ok) return { ok: false, reason: 'failed', error: link.error };
  if (request.inUse(entry.path)) return busy; // nothing may have started in it meanwhile
  // Forced only when there is work the person agreed to lose. An empty one is removed without force, so git itself
  // refuses if something appeared in it since the look.
  const removed = await removeWorktree(entry.repo, entry.path, entry.holdsWork);
  return removed.ok ? { ok: true } : { ok: false, reason: 'failed', error: removed.error ?? 'git could not remove it' };
}
