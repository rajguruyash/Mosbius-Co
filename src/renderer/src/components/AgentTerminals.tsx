/**
 * An agent's terminal area: the agent's own terminal, or one of the person's shells opened beside it with the "+".
 * The strip that switches between them appears once there is a shell.
 */
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';
import { PtyTerminalView } from './PtyTerminalView';
import { useShells } from '@/store/shells';
import type { Agent } from '@/store/store';

const folderOf = (agent: Agent): string => agent.worktreePath || agent.cwd;

/** The "+" beside a Terminal tab: opens the person's own shell in the agent's folder and shows it. */
export function AddShellButton({ agent, onOpen, style }: { agent: Agent; onOpen?: () => void; style?: CSSProperties }) {
  const { t } = useTranslation();
  const open = useShells((s) => s.open);
  return (
    <button
      type="button"
      className="cth-tip cth-tip-wrap"
      data-tip={t('shells.tip', { folder: folderOf(agent) })}
      aria-label={t('shells.add')}
      data-new-shell={agent.id}
      onClick={() => { onOpen?.(); void open(agent); }}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        width: 30, border: 'none', cursor: 'pointer', background: 'transparent', color: 'var(--cth-ink-900)',
        ...style
      }}
    >
      <Icon name="plus" />
    </button>
  );
}

const tab = (active: boolean, accent: string): CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', border: 'none', cursor: 'pointer',
  whiteSpace: 'nowrap', fontFamily: 'var(--cth-font-ui)', fontSize: 12,
  background: active ? `var(--cth-${accent})` : 'var(--cth-cream-200)',
  color: active ? 'var(--cth-on-accent)' : 'var(--cth-ink-900)',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
});

export function AgentTerminals({ agent, children }: { agent: Agent; children: ReactNode }) {
  const { t } = useTranslation();
  const open = useShells((s) => s.byAgent[agent.id]);
  const shown = useShells((s) => s.shown[agent.id]);
  const folders = useShells((s) => s.folders);
  const error = useShells((s) => s.errors[agent.id]);
  const { show, close, dismissError } = useShells.getState();
  if (!open?.length && !error) return <>{children}</>;
  return (
    <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {open?.length ? (
        <div role="tablist" style={{ display: 'flex', alignItems: 'stretch', gap: 4, padding: '4px 6px', overflowX: 'auto', overflowY: 'hidden', flexShrink: 0, background: 'var(--cth-cream-100)', borderBottom: '1px solid var(--cth-ink-300)' }}>
          <button type="button" role="tab" aria-selected={!shown} onClick={() => show(agent.id, undefined)} title={t('shells.agentTip', { name: agent.name })} style={tab(!shown, agent.accent)}>
            <Icon name="terminal" /> {agent.name}
          </button>
          {open.map((shell) => (
            <span key={shell.id} style={{ display: 'inline-flex' }}>
              <button type="button" role="tab" aria-selected={shown === shell.id} data-shell={shell.id} onClick={() => show(agent.id, shell.id)} title={t('shells.tabTip', { folder: folders[shell.id] ?? folderOf(agent) })} style={tab(shown === shell.id, agent.accent)}>
                {t('shells.tab', { n: shell.n })}
              </button>
              <button type="button" aria-label={t('shells.close', { n: shell.n })} data-close-shell={shell.id} onClick={() => close(agent.id, shell.id)} style={{ ...tab(shown === shell.id, agent.accent), padding: '0 5px' }}>
                <Icon name="x" />
              </button>
            </span>
          ))}
          <AddShellButton agent={agent} style={{ boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }} />
        </div>
      ) : null}
      {error ? (
        <div role="alert" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '2px 8px', fontSize: 12, color: 'var(--cth-coral)', background: 'var(--cth-coral-light)', flexShrink: 0 }}>
          <span style={{ flex: 1 }}>{t('shells.failed', { error })}</span>
          <button type="button" aria-label={t('shells.dismiss')} onClick={() => dismissError(agent.id)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit' }}><Icon name="x" /></button>
        </div>
      ) : null}
      {shown ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <PtyTerminalView key={shown} ptyId={shown} embedded label={t('shells.header', { folder: folders[shown] ?? folderOf(agent) })} />
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>{children}</div>
      )}
    </div>
  );
}
