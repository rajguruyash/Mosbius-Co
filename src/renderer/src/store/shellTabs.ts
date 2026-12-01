/** Which of the person's own shells each agent's panel has open, and which one it shows (none: the agent's terminal). */

export interface AgentShell { id: string; n: number }
export interface ShellTabs {
  byAgent: Record<string, AgentShell[]>;
  shown: Record<string, string | undefined>;
}

export const NO_SHELLS: ShellTabs = { byAgent: {}, shown: {} };

/** A new id of the form the app accepts. */
export function newShellId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `shell-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function addShell(tabs: ShellTabs, agentId: string, id: string): ShellTabs {
  const open = tabs.byAgent[agentId] ?? [];
  const n = open.reduce((max, s) => Math.max(max, s.n), 0) + 1;
  return { byAgent: { ...tabs.byAgent, [agentId]: [...open, { id, n }] }, shown: { ...tabs.shown, [agentId]: id } };
}

export function showShell(tabs: ShellTabs, agentId: string, id: string | undefined): ShellTabs {
  if (id !== undefined && !tabs.byAgent[agentId]?.some((s) => s.id === id)) return tabs;
  return { ...tabs, shown: { ...tabs.shown, [agentId]: id } };
}

/** Closing the shown shell shows the one before it, or after it, or the agent's terminal. */
export function removeShell(tabs: ShellTabs, agentId: string, id: string): ShellTabs {
  const open = tabs.byAgent[agentId] ?? [];
  const at = open.findIndex((s) => s.id === id);
  if (at < 0) return tabs;
  const rest = open.filter((s) => s.id !== id);
  const byAgent = { ...tabs.byAgent, [agentId]: rest };
  if (!rest.length) delete byAgent[agentId];
  const shown = tabs.shown[agentId] === id ? { ...tabs.shown, [agentId]: rest[Math.max(0, at - 1)]?.id } : tabs.shown;
  return { byAgent, shown };
}
