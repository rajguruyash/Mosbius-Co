/** Renderer-facing hook event shared across the Electron IPC boundary. */
export interface HookEvent {
  agentId?: string;
  event: string;
  tool?: string;
  notificationType?: string;
  source?: string;
  message?: string;
  blocked?: boolean;
  /** The event came from one of the agent's own subagents, not from the agent's own turn. */
  subagent?: boolean;
}

/** Whether this event ends the agent's turn. Anything one of its subagents finishes, at any depth, does not. */
export function endsAgentTurn(e: Pick<HookEvent, 'event' | 'subagent'>): boolean {
  return (e.event === 'Stop' || e.event === 'SubagentStop') && e.subagent !== true;
}

const OPTIONAL_STRING_FIELDS = ['tool', 'notificationType', 'source', 'message'] as const;

/** Validate an untrusted payload before it crosses the Electron IPC boundary. */
export function validateHookEvent(value: unknown): value is HookEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;

  const candidate = value as Record<string, unknown>;
  if (typeof candidate.event !== 'string' || candidate.event.length === 0) return false;
  if (
    candidate.agentId !== undefined &&
    (typeof candidate.agentId !== 'string' || candidate.agentId.length === 0)
  ) return false;

  for (const field of OPTIONAL_STRING_FIELDS) {
    if (candidate[field] !== undefined && typeof candidate[field] !== 'string') return false;
  }

  if (candidate.subagent !== undefined && typeof candidate.subagent !== 'boolean') return false;

  return candidate.blocked === undefined || typeof candidate.blocked === 'boolean';
}
