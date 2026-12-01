/**
 * ControlRegistry — operator control over running agents (#7C.1–7C.3).
 *
 * Holds per-agent control state that the HookServer reads when deciding what to
 * return from a hook. This is how the floor exerts control WITHOUT typing into
 * the PTY: the decision rides Claude Code's own hook-return protocol.
 *
 *   - pause / gateTool (#7C.1) → PreToolUse returns permissionDecision:'deny'
 *     (race-free, immediate — no renderer round-trip, so it can't hit the shim
 *     timeout). Slow human APPROVAL deliberately rides Claude's native prompt
 *     instead, per the spec's latency mitigation.
 *   - steer (#7C.2) → the next UserPromptSubmit/PostToolUse returns
 *     additionalContext, injecting guidance into the agent's context once.
 *   - halt (#7C.3) → every later hook is refused.
 *
 * Pause and Halt are enforced by the app, not asked of the agent: every change is
 * announced to the listeners (see onChange), which freeze or end the agent's
 * processes before the call returns. An agent that is paused or halted is "held"
 * until an explicit resume.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */

/** Max steer notes queued per agent before the OLDEST is dropped. Each note
 *  rides the next hook's additionalContext; a stalled/halted agent never drains
 *  the queue, so without a cap a burst of steers (closing-time loop, a stuck
 *  caller) would grow memory forever. The latest instruction wins: when full we
 *  drop from the front (FIFO) so a busy agent still hears the most recent note. */
const MAX_PENDING_STEERS = 20;

/** The names one tool goes by on the different CLIs. A block set under a Claude name holds under the others. */
const TOOL_NAMES_ELSEWHERE: Record<string, readonly string[]> = {
  Bash: ['run_shell_command', 'exec_command', 'shell'],
  Write: ['write_file', 'apply_patch'],
  Edit: ['replace', 'apply_patch'],
  Read: ['read_file']
};

export interface AgentControlSnapshot {
  paused: boolean;
  halted: boolean;
  autoDeliveryPaused: boolean;
  gatedTools: string[];
  pendingSteers: number;
}

interface AgentControl {
  paused: boolean;
  halted: boolean;
  autoDeliveryPaused: boolean;
  gatedTools: Set<string>;
  steerQueue: string[];
}

export type ControlChange = 'pause' | 'resume' | 'halt';

export class ControlRegistry {
  private readonly map = new Map<string, AgentControl>();
  private readonly listeners = new Set<(id: string, change: ControlChange) => void>();

  /** Hear every Pause, Resume and Halt, whoever pressed it. Listeners run before the call returns. */
  onChange(listener: (id: string, change: ControlChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private announce(id: string, change: ControlChange): void {
    for (const listener of this.listeners) {
      try { listener(id, change); } catch (e) { console.error(`[control] ${change} of ${id} could not be enforced:`, e); }
    }
  }

  private ensure(id: string): AgentControl {
    let c = this.map.get(id);
    if (!c) {
      c = {
        paused: false,
        halted: false,
        autoDeliveryPaused: false,
        gatedTools: new Set(),
        steerQueue: []
      };
      this.map.set(id, c);
    }
    return c;
  }

  // ─── Operator actions (wired to IPC) ───────────────────────────────────────

  pause(id: string, on: boolean): void {
    const c = this.ensure(id);
    const was = c.paused;
    c.paused = on;
    if (on) this.announce(id, 'pause');
    else if (was && !c.halted) this.announce(id, 'resume');
  }
  pauseAutoDelivery(id: string, on: boolean): void {
    this.ensure(id).autoDeliveryPaused = on;
  }
  replaceAutoDeliveryPauses(ids: Iterable<string>): void {
    const paused = new Set(ids);
    for (const [id, control] of this.map) {
      control.autoDeliveryPaused = paused.has(id);
    }
    for (const id of paused) this.ensure(id).autoDeliveryPaused = true;
  }
  gateTool(id: string, tool: string, on: boolean): void {
    const c = this.ensure(id);
    if (on) c.gatedTools.add(tool); else c.gatedTools.delete(tool);
  }
  steer(id: string, text: string): void {
    const t = text.trim();
    if (!t) return;
    const q = this.ensure(id).steerQueue;
    if (q.length >= MAX_PENDING_STEERS) {
      // Drop the oldest so the newest instruction still reaches the next hook
      // boundary. Log a breadcrumb so a note silently falling off the front is
      // diagnosable — a full queue means the agent has been unreachable for a long time.
      console.warn(`[control] ${id}: steer queue full (${MAX_PENDING_STEERS}) — dropping oldest note`);
      q.shift(); // keep the newest note, drop the oldest
    }
    q.push(t.slice(0, 10000)); // hook additionalContext cap
  }
  /** Stop the agent now: every later hook is refused and the listeners end its processes. */
  halt(id: string): void { this.ensure(id).halted = true; this.announce(id, 'halt'); }
  /** Drop all queued-but-undelivered steer notes (e.g. closing time cancelled
   *  before a busy agent's next hook boundary consumed the instruction). */
  clearSteers(id: string): void { const c = this.map.get(id); if (c) c.steerQueue.length = 0; }
  /** Clear pause + halt (lets a paused/halted agent run again). Keeps gates. */
  resume(id: string): void {
    const c = this.ensure(id);
    const was = c.paused || c.halted;
    c.paused = false;
    c.halted = false;
    if (was) this.announce(id, 'resume');
  }

  /** Why the agent may not act, if it may not. */
  holdReason(id: string): 'paused' | 'halted' | null {
    const c = this.map.get(id);
    return c?.halted ? 'halted' : c?.paused ? 'paused' : null;
  }

  /** Every held agent, to be kept across restarts. */
  heldAgents(): Record<string, 'paused' | 'halted'> {
    const out: Record<string, 'paused' | 'halted'> = {};
    for (const id of this.map.keys()) { const why = this.holdReason(id); if (why) out[id] = why; }
    return out;
  }

  /** Hold again what was held before a restart. Announces nothing: there is nothing running yet. */
  restoreHeld(held: Record<string, 'paused' | 'halted'>): void {
    for (const [id, why] of Object.entries(held)) {
      const c = this.ensure(id);
      if (why === 'halted') c.halted = true; else c.paused = true;
    }
  }

  // ─── Reads (used by HookServer) ────────────────────────────────────────────

  shouldHalt(id: string): boolean { return this.map.get(id)?.halted ?? false; }
  isAutoDeliveryPaused(id: string): boolean {
    return this.map.get(id)?.autoDeliveryPaused ?? false;
  }

  /** Whether a tool call should be denied (paused agent, or this tool gated). */
  toolDecision(id: string, tool: string): { deny: boolean; reason?: string } {
    const c = this.map.get(id);
    if (!c) return { deny: false };
    if (c.paused) return { deny: true, reason: 'Paused by operator — resume from the floor to continue.' };
    const gated = !!tool && [...c.gatedTools].some((g) => g === tool || TOOL_NAMES_ELSEWHERE[g]?.includes(tool));
    if (gated) return { deny: true, reason: `Tool ${tool} is gated by the operator.` };
    return { deny: false };
  }

  /** Dequeue one pending steer note for delivery, or undefined. */
  takeSteer(id: string): string | undefined { return this.map.get(id)?.steerQueue.shift(); }

  snapshot(id: string): AgentControlSnapshot {
    const c = this.map.get(id);
    return {
      paused: c?.paused ?? false,
      halted: c?.halted ?? false,
      autoDeliveryPaused: c?.autoDeliveryPaused ?? false,
      gatedTools: c ? Array.from(c.gatedTools) : [],
      pendingSteers: c?.steerQueue.length ?? 0
    };
  }
}
