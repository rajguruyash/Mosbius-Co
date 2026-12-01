/**
 * Every process one agent has, and what Pause and Halt do to them.
 *
 * Two ways of finding them, because either alone can be escaped:
 *   - the tree under the agent's terminal (the CLI and everything it started that still has its parent);
 *   - on macOS, everything confined by the agent's own sandbox, however it detached itself: a process can leave its
 *     parent, its session and its environment, but not its sandbox. The sandbox is recognised by a "fence": a folder
 *     only this agent's sandbox is allowed to write, beside one it is explicitly refused (see the native helper).
 *
 * Signals only ever go to this user's processes found one of those two ways, never to this app or its parents.
 * Freezing stops the root first and repeats until nothing new appears, so a process cannot spawn its way out.
 *
 * Synchronous on purpose: a Halt has happened by the time the call returns.
 */
import { spawnSync } from 'node:child_process';

/** An agent's sandbox fence. `since` is when it was made, in seconds: nothing older can be the agent's. */
export interface SandboxFence { allow: string; deny: string; since: number }

export interface AgentTarget {
  /** The process at the root of the agent's terminal, when it has one. */
  rootPid?: number;
  fence?: SandboxFence;
}

export interface ProcessControlDeps {
  target: (agentId: string) => AgentTarget;
  /** Path to the native helper, or null when there is none (then only the tree is found). */
  helper?: () => string | null;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

export interface StopReport {
  /** Processes signalled. */
  pids: number[];
  /** Whether the sandbox check ran (false: only the terminal's tree could be searched). */
  sandboxChecked: boolean;
  /** Processes still alive after a kill; empty after a successful one. */
  survivors: number[];
}

interface Proc { pid: number; ppid: number; uid: number; state: string; started: string }

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function listProcesses(): Proc[] {
  const r = spawnSync('ps', ['-axo', 'pid=,ppid=,uid=,stat=,lstart='], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return [];
  const out: Proc[] = [];
  for (const line of String(r.stdout ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+\S)\s*$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), state: m[4], started: m[5] });
  }
  return out;
}

/** `root` and everything below it. */
export function treeOf(root: number, rows: readonly Proc[]): number[] {
  const children = new Map<number, number[]>();
  for (const p of rows) {
    const list = children.get(p.ppid);
    if (list) list.push(p.pid); else children.set(p.ppid, [p.pid]);
  }
  const seen = new Set<number>();
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return rows.filter((p) => seen.has(p.pid)).map((p) => p.pid);
}

export class AgentProcessControl {
  /** What is frozen per agent, as pid -> start time, so a later signal cannot reach a recycled pid. */
  private readonly frozen = new Map<string, Map<number, string>>();

  constructor(private readonly deps: ProcessControlDeps) {}

  private get platform(): NodeJS.Platform { return this.deps.platform ?? process.platform; }

  /** Processes this app must never signal: itself and everything above it. */
  private untouchable(rows: readonly Proc[]): Set<number> {
    const parent = new Map(rows.map((p) => [p.pid, p.ppid]));
    const out = new Set<number>([0, 1]);
    for (let pid: number | undefined = process.pid; pid && !out.has(pid); pid = parent.get(pid)) out.add(pid);
    return out;
  }

  private sandboxed(fence: SandboxFence | undefined): { pids: number[]; checked: boolean } {
    const helper = this.platform === 'darwin' && fence ? this.deps.helper?.() ?? null : null;
    if (!helper || !fence) return { pids: [], checked: false };
    const r = spawnSync(helper, [fence.allow, fence.deny, String(Math.max(1, Math.floor(fence.since)))], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) { this.deps.log?.(`process helper failed: ${(r.stderr || r.error?.message || '').slice(0, 200)}`); return { pids: [], checked: false }; }
    return { pids: String(r.stdout ?? '').split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 1), checked: true };
  }

  /** The processes inside the agent's sandbox, wherever they are in the process tree. */
  sandboxedBy(fence: SandboxFence): { pids: number[]; checked: boolean } {
    return this.sandboxed(fence);
  }

  private search(agentId: string): { rows: Map<number, Proc>; checked: boolean } {
    const target = this.deps.target(agentId);
    const all = listProcesses();
    const byPid = new Map(all.map((p) => [p.pid, p]));
    const untouchable = this.untouchable(all);
    const me = typeof process.getuid === 'function' ? process.getuid() : null;
    const found = new Set<number>();
    if (target.rootPid && target.rootPid > 1) for (const pid of treeOf(target.rootPid, all)) found.add(pid);
    const fenced = this.sandboxed(target.fence);
    for (const pid of fenced.pids) found.add(pid);
    // anything frozen earlier is still the agent's, even if its parent has gone since
    for (const [pid, started] of this.frozen.get(agentId) ?? []) if (byPid.get(pid)?.started === started) found.add(pid);
    const rows = new Map<number, Proc>();
    for (const pid of found) {
      const p = byPid.get(pid);
      if (!p || untouchable.has(pid) || (me !== null && p.uid !== me) || p.state.startsWith('Z')) continue;
      rows.set(pid, p);
    }
    return { rows, checked: fenced.checked };
  }

  /** Every live process of the agent. */
  find(agentId: string): number[] {
    return [...this.search(agentId).rows.keys()];
  }

  /** Stop every process of the agent where it is. Nothing of theirs runs until {@link thaw}. */
  freeze(agentId: string): StopReport {
    if (this.platform === 'win32') return { pids: [], sandboxChecked: false, survivors: [] };
    const held = this.frozen.get(agentId) ?? new Map<number, string>();
    this.frozen.set(agentId, held);
    const rootPid = this.deps.target(agentId).rootPid;
    if (rootPid && rootPid > 1) this.signal(rootPid, 'SIGSTOP');
    let checked = false;
    for (let round = 0; round < 12; round++) {
      const now = this.search(agentId);
      checked = now.checked;
      let added = 0;
      for (const [pid, p] of now.rows) {
        if (held.get(pid) === p.started) continue;
        this.signal(pid, 'SIGSTOP');
        held.set(pid, p.started);
        added++;
      }
      if (added === 0) break;
    }
    return { pids: [...held.keys()], sandboxChecked: checked, survivors: [] };
  }

  /** Let a frozen agent carry on. */
  thaw(agentId: string): StopReport {
    const held = this.frozen.get(agentId);
    if (!held) return { pids: [], sandboxChecked: false, survivors: [] };
    const alive = new Map(listProcesses().map((p) => [p.pid, p.started]));
    const resumed: number[] = [];
    // children first, the root last, so the root finds its children running
    for (const [pid, started] of [...held].reverse()) {
      if (alive.get(pid) !== started) continue;
      this.signal(pid, 'SIGCONT');
      resumed.push(pid);
    }
    this.frozen.delete(agentId);
    return { pids: resumed, sandboxChecked: false, survivors: [] };
  }

  /** End every process of the agent, and check that none is left. */
  kill(agentId: string): StopReport {
    const rootPid = this.deps.target(agentId).rootPid;
    if (this.platform === 'win32') {
      if (rootPid) spawnSync('taskkill', ['/pid', String(rootPid), '/T', '/F'], { timeout: 10_000 });
      return { pids: rootPid ? [rootPid] : [], sandboxChecked: false, survivors: [] };
    }
    const frozen = this.freeze(agentId); // first stop everything, so nothing new can start while they are ended
    const killed = new Set<number>(frozen.pids);
    let checked = frozen.sandboxChecked;
    let survivors: number[] = [];
    for (let round = 0; round < 40; round++) {
      const now = this.search(agentId);
      checked = checked || now.checked;
      survivors = [...now.rows.keys()];
      if (!survivors.length) break;
      for (const pid of survivors) { this.signal(pid, 'SIGKILL'); killed.add(pid); }
      sleepSync(25);
    }
    this.frozen.delete(agentId);
    if (survivors.length) this.deps.log?.(`halt: ${survivors.length} process(es) of ${agentId} could not be ended: ${survivors.join(', ')}`);
    return { pids: [...killed], sandboxChecked: checked, survivors };
  }

  /** Agents with something frozen (to end them when the app quits). */
  frozenAgents(): string[] {
    return [...this.frozen.keys()];
  }

  private signal(pid: number, signal: NodeJS.Signals): void {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

type Change = 'pause' | 'resume' | 'halt';

/**
 * Make the operator's controls act on processes: whoever presses Pause, Resume or Halt (the app, the Huddle, voice),
 * it takes effect here before the call returns.
 */
export function enforceControls(
  control: { onChange: (cb: (agentId: string, change: Change) => void) => () => void },
  processes: AgentProcessControl,
  report?: (agentId: string, change: Change, result: StopReport) => void
): () => void {
  return control.onChange((agentId, change) => {
    const result = change === 'pause' ? processes.freeze(agentId) : change === 'resume' ? processes.thaw(agentId) : processes.kill(agentId);
    report?.(agentId, change, result);
  });
}
