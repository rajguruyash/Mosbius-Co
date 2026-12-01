/** The person's own shells, opened from agents' panels. A shell is closed with the agent it was opened for. */
import { create } from 'zustand';
import { acquireTerminal, disposeTerminal, setShellFolder } from '@/components/terminalPool';
import { useStore, type Agent } from './store';
import { NO_SHELLS, addShell, newShellId, removeShell, showShell, type ShellTabs } from './shellTabs';

interface Shells extends ShellTabs {
  /** Where each shell was opened. */
  folders: Record<string, string>;
  /** Why an agent's last shell could not be opened. */
  errors: Record<string, string | undefined>;
  open: (agent: Pick<Agent, 'id' | 'ptyId'>) => Promise<void>;
  show: (agentId: string, id: string | undefined) => void;
  close: (agentId: string, id: string) => void;
  dismissError: (agentId: string) => void;
}

const opening = new Set<string>();
const listening = new Map<string, () => void>();

export const useShells = create<Shells>()((set, get) => ({
  ...NO_SHELLS,
  folders: {},
  errors: {},
  open: async (agent) => {
    if (opening.has(agent.id)) return; // a double click opens one
    opening.add(agent.id);
    const id = newShellId();
    // the terminal listens before the shell exists, so nothing it prints first is lost
    acquireTerminal(id);
    set((s) => ({ errors: { ...s.errors, [agent.id]: undefined } }));
    const failed = (error: string): void => {
      disposeTerminal(id);
      set((s) => ({ errors: { ...s.errors, [agent.id]: error } }));
    };
    try {
      const res = await window.cth.openUserShell({ id, agentId: agent.id, ptyId: agent.ptyId });
      if (!res.ok) return failed(res.error);
      setShellFolder(id, res.cwd);
      // `exit` closes the tab; a shell that ends badly stays, with what it said
      listening.set(id, window.cth.onPtyExit(id, ({ exitCode, signal }) => { if (exitCode === 0 && !signal) get().close(agent.id, id); }));
      set((s) => ({ ...addShell(s, agent.id, id), folders: { ...s.folders, [id]: res.cwd } }));
    } catch (e) {
      failed(e instanceof Error ? e.message : String(e));
    } finally {
      opening.delete(agent.id);
    }
  },
  show: (agentId, id) => set((s) => showShell(s, agentId, id)),
  close: (agentId, id) => {
    listening.get(id)?.();
    listening.delete(id);
    void window.cth.killPty(id).catch(() => { /* already gone */ });
    disposeTerminal(id);
    set((s) => {
      const { [id]: _closed, ...folders } = s.folders;
      return { ...removeShell(s, agentId, id), folders };
    });
  },
  dismissError: (agentId) => set((s) => ({ errors: { ...s.errors, [agentId]: undefined } }))
}));

// an agent that leaves the floor takes its shells with it
useStore.subscribe((state, before) => {
  if (state.agents === before.agents) return;
  const shells = useShells.getState();
  for (const [agentId, open] of Object.entries(shells.byAgent)) {
    if (!state.agents.some((a) => a.id === agentId)) for (const shell of open) shells.close(agentId, shell.id);
  }
});
