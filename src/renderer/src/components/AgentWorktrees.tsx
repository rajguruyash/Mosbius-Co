import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from './PixelButton';

/**
 * Every worktree the app made for an agent, what each holds, and the one place a person deletes one. Nothing else
 * does: ending an agent, however it ends, leaves its worktree, and only a finished worker's empty one is cleared.
 */
type Listed = Awaited<ReturnType<typeof window.cth.agentWorktrees>>;
type View = Extract<Listed, { ok: true }>['worktrees'][number];

const REFRESH_MS = 15_000;
const SHOWN = 6;

const card: React.CSSProperties = {
  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6
};
const meta: React.CSSProperties = { fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-700)', wordBreak: 'break-all' };
const text: React.CSSProperties = { fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-700)', margin: 0 };

export function AgentWorktrees() {
  const { t } = useTranslation();
  const [views, setViews] = useState<View[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Record<string, string>>({});

  // one look at a time: each runs git in every worktree, which can outlast the interval. A look asked for after a
  // change (`fresh`) waits for the one under way, then looks again.
  const looking = useRef<Promise<void> | null>(null);
  const refresh = useCallback(async (fresh = false): Promise<void> => {
    if (fresh) await looking.current;
    looking.current ??= (async () => {
      try {
        const listed = await window.cth.agentWorktrees();
        if (listed.ok) setViews(listed.worktrees);
      } catch { /* main not ready */ }
    })().finally(() => { looking.current = null; });
    await looking.current;
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { void refresh(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  /** What it holds, as counts: shown on the row. */
  const summary = (w: View): string => {
    const h = w.holds;
    if (!h) return w.broken ?? '';
    const parts = [
      h.changed.length ? t('workersTab.holdsChanged', { count: h.changed.length }) : '',
      h.untracked.length ? t('workersTab.holdsNew', { count: h.untracked.length }) : '',
      h.ignored.length ? t('workersTab.holdsIgnored', { count: h.ignored.length }) : '',
      h.nested.length ? t('workersTab.holdsNested', { count: h.nested.length }) : '',
      h.operation ? t('workersTab.holdsOperation', { operation: h.operation }) : '',
      h.loneCommits ? t('workersTab.holdsLone', { count: h.loneCommits }) : '',
      h.unknown ?? ''
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : t('workersTab.holdsNothing');
  };

  /** What deleting it would lose, by name: shown before the person agrees. */
  const lost = (w: View): string => {
    const h = w.holds;
    if (!h) return '';
    const names = (list: string[]): string => list.slice(0, SHOWN).join(', ') + (list.length > SHOWN ? ` +${list.length - SHOWN}` : '');
    return [
      h.changed.length ? `${t('workersTab.holdsChanged', { count: h.changed.length })}: ${names(h.changed)}` : '',
      h.untracked.length ? `${t('workersTab.holdsNew', { count: h.untracked.length })}: ${names(h.untracked)}` : '',
      h.ignored.length ? `${t('workersTab.holdsIgnored', { count: h.ignored.length })}: ${names(h.ignored)}` : '',
      h.nested.length ? `${t('workersTab.holdsNested', { count: h.nested.length })}: ${names(h.nested)}` : '',
      h.operation ? t('workersTab.holdsOperation', { operation: h.operation }) : '',
      h.loneCommits ? t('workersTab.holdsLone', { count: h.loneCommits }) : '',
      h.unknown ?? ''
    ].filter(Boolean).join('\n');
  };

  const remove = async (w: View): Promise<void> => {
    const first = t('workersTab.deleteConfirm', { folder: w.folder, branch: w.branch ?? '—' });
    if (!window.confirm(w.holdsWork ? `${first}\n\n${t('workersTab.deleteLoses')}\n${lost(w)}` : first)) return;
    // work that exists nowhere else needs a second, separate yes
    if (w.holdsWork && !window.confirm(t('workersTab.deleteDiscardConfirm', { folder: w.folder }))) return;
    setBusy(w.path);
    setSaid((s) => ({ ...s, [w.path]: '' }));
    try {
      const answer = await window.cth.deleteAgentWorktree({ path: w.path, fingerprint: w.fingerprint, discard: w.holdsWork });
      if (!answer.ok) {
        const why = answer.reason === 'changed' ? t('workersTab.deleteChanged') : answer.reason === 'in-use' ? t('workersTab.deleteInUse') : answer.error;
        setSaid((s) => ({ ...s, [w.path]: why }));
      }
    } catch (e) {
      setSaid((s) => ({ ...s, [w.path]: e instanceof Error ? e.message : String(e) }));
    } finally {
      await refresh(true);
      setBusy(null);
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: 'var(--cth-ink-900)' }}>
          {t('workersTab.worktrees', { count: views?.length ?? 0 })}
        </span>
        <PixelButton variant="ghost" size="sm" onClick={() => void refresh(true)}>{t('workersTab.refresh')}</PixelButton>
      </div>
      <p style={{ ...text, margin: '2px 0 8px' }}>{t('workersTab.worktreesIntro')}</p>
      {views && views.length === 0 && <div style={{ ...card, ...text }}>{t('workersTab.noWorktrees')}</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {(views ?? []).map((w) => (
          <div key={w.path} style={card} data-worktree={w.folder}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, fontWeight: 600, color: 'var(--cth-ink-900)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {w.owner ? `${w.owner.name} · ${w.folder}` : w.folder}
              </span>
              <PixelButton variant="destructive" size="sm" disabled={busy !== null || w.inUse || !!w.broken} onClick={() => void remove(w)}>
                <span aria-label={t('workersTab.deleteAria', { folder: w.folder })}>
                  {busy === w.path ? t('workersTab.deleting') : t('workersTab.delete')}
                </span>
              </PixelButton>
            </div>
            <div style={meta}>{w.path}</div>
            {w.repo && <div style={meta}>{t('workersTab.project', { repo: w.repo, branch: w.branch ?? '—' })}</div>}
            <div style={{ ...text, color: w.holdsWork ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)' }}>
              {w.inUse ? `${t('workersTab.inUse')} · ` : ''}{summary(w)}
            </div>
            {said[w.path] && <div style={{ ...text, color: 'var(--cth-coral)' }}>{said[w.path]}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
