import { acquireTerminal, disposeTerminal, resetTerminal } from '@/components/terminalPool';
import { useStore, type Agent } from '@/store/store';
import {
  buildSpawnCommand, inferAgentProvider, providerPreset, tokenizeCommand, type AgentProvider
} from '@/store/config';
import { roleForHiveSpawn } from '@shared/agentRole';

export interface RestartOptions {
  resume?: boolean;
  provider?: AgentProvider;
  /** Resume if we can, start fresh if we can't, instead of refusing.
   *  "Restart & Continue" wants the hard failure — continuing is the entire
   *  point, so silently starting a blank session would be worse than an
   *  error. A model change wants the soft one: the user asked to change
   *  model, and an agent with no recorded session still has to get one. */
  resumeOptional?: boolean;
}

/**
 * Restart an agent's PTY in place. `resume:true` reattaches its prior Claude
 * conversation (`--resume <sessionId>`, resolved in the main process from the
 * hive registry by agent id) — this is "Restart & Continue": a clean re-draw
 * of the TUI in a fresh process WITHOUT losing the thread, which is the escape
 * hatch for a corrupted/garbled terminal (e.g. xterm reflow after dragging the
 * window between displays of different sizes). With `resume` unset it's the
 * old behavior: a model change that starts a fresh session.
 *
 * This was the body of the Command Center's `restartWithModel`; it lives here so
 * the Huddle's "Restart" runs EXACTLY the same steps rather than a copy of them.
 * Throws with a readable message when it cannot restart.
 */
export async function restartAgentSession(a: Agent, model: string | undefined, opts: RestartOptions = {}): Promise<void> {
  if (!a.ptyId) return;
  const updateAgent = useStore.getState().updateAgent;
  const cfg = await window.cth.getConfig();
  // Respawn on the same CLI this agent already runs on (inferred from its
  // command if not explicitly tagged) so an Antigravity/Codex worker stays
  // on its own binary. tokenizeCommand keeps quoted model labels one arg.
  // opts.provider overrides the inferred provider — used when changing GOD's engine.
  const previousProvider = inferAgentProvider(a.command, a.provider);
  const provider = opts.provider ?? previousProvider;
  let resume = opts.resume === true && provider === previousProvider;
  if (opts.resume && !resume && !opts.resumeOptional) {
    throw new Error('Cannot resume a session through a different provider.');
  }
  let resumeSessionId: string | undefined;
  if (resume) {
    // A precondition miss is fatal for an explicit "continue", and merely
    // means "start fresh" for an opportunistic one (see resumeOptional).
    const giveUpOnResume = (reason: string) => {
      if (!opts.resumeOptional) throw new Error(reason);
      resume = false;
      resumeSessionId = undefined;
    };
    const registry = await window.cth.hiveRegistry();
    resumeSessionId = registry.agents[a.id]?.sessionId;
    if (!resumeSessionId) {
      giveUpOnResume('No recorded session ID; current process was left running.');
    } else if (provider === 'claude' && !(await window.cth.resolveSessionCwd(resumeSessionId))) {
      giveUpOnResume('Session transcript not found; current process was left running.');
    }
  }
  // An agent with a worktree of its own goes back to it, whatever else its record names (the revive and restore
  // paths do the same). A worktree the person deleted is not used.
  const cwd = a.worktreePath && (await window.cth.gitIsRepo(a.worktreePath)) ? a.worktreePath : a.cwd;
  // Capture the live grid before replacing anything. Restart & Continue
  // recreates only this agent's xterm; model changes retain the old
  // in-place reset behavior.
  const oldEntry = acquireTerminal(a.ptyId);
  let cols = oldEntry.term.cols || 100;
  let rows = oldEntry.term.rows || 30;
  try {
    oldEntry.fit.fit();
    cols = oldEntry.term.cols;
    rows = oldEntry.term.rows;
  } catch { /* host not sized yet */ }

  const killed = await window.cth.killPty(a.ptyId);
  // A pty that is ALREADY gone is the state this kill was trying to reach, so
  // it is not a failure. This is the single most common way to arrive at
  // "Restart & Continue": the session died on its own — a crash, or Ctrl-C
  // twice — main dropped it from the session map, and kill then answers
  // `no pty: <id>`. Treating that as fatal aborted before the respawn and
  // turned the one situation the button exists for into a dead end.
  if (!killed.ok && !/^no pty:/.test(killed.error ?? '')) {
    throw new Error(killed.error ?? 'Could not stop the current process.');
  }
  if (!resume) {
    resetTerminal(a.ptyId);
  }
  const command = buildSpawnCommand(cfg, model, provider);
  const [exe, ...args] = tokenizeCommand(command.trim());
  const hive = {
    id: a.id,
    name: a.name,
    cwd,
    provider,
    isGod: a.isGod,
    isAssistant: a.isAssistant,
    role: roleForHiveSpawn(a)
  };
  const res = await window.cth.spawnPty({
    id: a.ptyId,
    cwd,
    command: exe,
    args,
    provider,
    cols,
    rows,
    hive,
    resume,
    resumeSessionId,
    requireResume: resume
  });
  if (!res.ok) throw new Error(res.error ?? 'Restart failed.');
  if (resume && res.resumed !== true) {
    throw new Error('Resume was refused; no replacement session was accepted.');
  }
  if (resume) {
    // The replacement is accepted, so NOW it is safe to throw the old
    // terminal away. (It used to run BEFORE spawnPty, so one of the throws
    // above left a fresh blank xterm in the pool with the scrollback gone
    // forever — node-pty keeps none — and the label stuck at
    // 'recreating terminal…'.) A blank xterm can retain corrupt
    // renderer/DOM/subscription state even after its PTY is healthy, which
    // is why the resume path replaces it at all; the spawn answer beat the
    // CLI's first frame, so no startup output can be missed.
    disposeTerminal(a.ptyId);
    acquireTerminal(a.ptyId);
    // Bump the key so React remounts only this agent's terminal card; the
    // remount's attach re-requests a PTY redraw for anything it raced.
    updateAgent(a.id, {
      terminalGeneration: (a.terminalGeneration ?? 0) + 1,
      status: 'idle',
      action: 'recreating terminal…'
    });
  }
  // Record the model even on a resume. A same-provider model change now
  // RESUMES the session (that is the point — you keep the conversation and
  // just swap the model), so "resume ⇒ the model is unchanged" stopped
  // being true. Skipping the patch left the live process on the new model
  // while the selector and the persisted agent kept the old one, and the
  // next restore relaunched the old command. `command` is rebuilt from the
  // selected model above, so on a genuine no-change restart this is a no-op.
  const patch = resume
    ? {
        command: command.trim(),
        provider,
        model,
        status: 'idle' as const,
        action: 'continuing…'
      }
    : {
        command: command.trim(),
        provider,
        model,
        status: 'idle' as const,
        action: provider === previousProvider ? 'restarting…' : `switching to ${providerPreset(provider).label}…`
      };
  updateAgent(a.id, patch);
}
