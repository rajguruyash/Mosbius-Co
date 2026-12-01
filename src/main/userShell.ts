/**
 * A terminal of the person's own, opened from an agent's panel: their shell, run as them (outside the agent's sandbox),
 * in the folder the agent is working in. Only the app's window may ask for one, and the folder comes from the app's own
 * records, never from the request. These terminals are not agents' terminals (PtyManager.list leaves them out).
 */
import { existsSync, statSync } from 'node:fs';

/** An id the window chose for a new shell, so it can listen before the shell prints anything. */
export const isUserShellId = (v: unknown): v is string => typeof v === 'string' && /^shell-[a-z0-9-]{8,64}$/.test(v);

export interface UserShellDeps {
  /** Every terminal the app runs, agents' and the person's. */
  terminals(): Array<{ id: string; cwd: string }>;
  /** Which agent a terminal belongs to. */
  agentOf(ptyId: string): string | undefined;
  /** The folder the hive records for an agent. */
  recordedFolder(agentId: string): string | undefined;
  spawn(opts: { id: string; cwd: string; command: string; args: string[]; cols?: number; rows?: number; userShell: true }): { ok: boolean; error?: string };
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export type UserShellResult = { ok: true; id: string; cwd: string } | { ok: false; error: string };

/** The person's own shell, as a login shell, so it finds what their terminal finds. */
export function userShellCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { command: string; args: string[] } {
  if (platform === 'win32') return { command: env.ComSpec || 'cmd.exe', args: [] };
  const own = env.SHELL && existsSync(env.SHELL) ? env.SHELL : null;
  return { command: own ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/bash'), args: ['-l'] };
}

const isFolder = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const size = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 1000 ? v : undefined);

export function openUserShell(deps: UserShellDeps, request: unknown): UserShellResult {
  const r = (request && typeof request === 'object' ? request : {}) as { id?: unknown; agentId?: unknown; ptyId?: unknown; cols?: unknown; rows?: unknown };
  if (!isUserShellId(r.id) || typeof r.agentId !== 'string' || !r.agentId) return { ok: false, error: 'invalid request' };
  const agentId = r.agentId;
  const terminals = deps.terminals();
  if (terminals.some((t) => t.id === r.id)) return { ok: false, error: 'This terminal is already open.' };
  // where the agent is working: its own running terminal, else the folder recorded for it
  const running = terminals.find((t) => t.id === r.ptyId && !isUserShellId(t.id) && (deps.agentOf(t.id) === agentId || t.id === `pty-${agentId}`));
  const cwd = running?.cwd ?? deps.recordedFolder(agentId);
  if (!cwd) return { ok: false, error: 'This agent has no folder yet.' };
  if (!isFolder(cwd)) return { ok: false, error: `The folder ${cwd} is not there.` };
  const spawned = deps.spawn({ id: r.id, cwd, ...userShellCommand(deps.platform ?? process.platform, deps.env ?? process.env), cols: size(r.cols), rows: size(r.rows), userShell: true });
  return spawned.ok ? { ok: true, id: r.id, cwd } : { ok: false, error: spawned.error ?? 'The shell could not be started.' };
}
