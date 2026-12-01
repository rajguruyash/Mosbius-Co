import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from './PixelButton';
import { Icon } from './Icon';

/**
 * What a Claude Code or Codex agent's folders held that could run a program: what the app made unable to run, which
 * the person may keep, and what was already there and changed, left as it is (src/main/security/projectGuard.ts). One
 * notice for the whole floor; nothing while the list is empty.
 */
type Listed = Awaited<ReturnType<typeof window.cth.guardList>>;
type Found = Extract<Listed, { ok: true }>['items'][number];

const SHOWN = 160;
const text: React.CSSProperties = { fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-700)', margin: 0 };
const mono: React.CSSProperties = { fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-700)', wordBreak: 'break-all', direction: 'ltr', unicodeBidi: 'isolate' };
// in the title bar's empty middle, where it covers nothing; the list opens just under it
const box: React.CSSProperties & { WebkitAppRegion: 'no-drag' } = {
  position: 'fixed', left: '50%', transform: 'translateX(-50%)', zIndex: 400, WebkitAppRegion: 'no-drag',
  background: 'var(--cth-cream-50)', boxShadow: '0 0 0 2px var(--cth-coral), 4px 5px 0 0 rgba(26,19,32,0.25)'
};
const short = (s: string): string => (s.length > SHOWN ? `${s.slice(0, SHOWN)}…` : s);

export function SetAsideNotice() {
  const { t } = useTranslation();
  const [items, setItems] = useState<Found[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Record<string, string>>({});

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const listed = await window.cth.guardList();
      if (listed.ok) setItems(listed.items);
    } catch { /* main not ready */ }
  }, []);

  useEffect(() => {
    void refresh();
    return window.cth.onGuardChanged(() => { void refresh(); });
  }, [refresh]);

  if (!items.length) return null;
  const aside = items.filter((i) => i.outcome === 'set-aside').length;
  const title = aside ? t('setAside.badge', { count: aside }) : t('setAside.check', { count: items.length });

  if (!open) {
    return (
      <div style={{ ...box, top: 4, height: 28, padding: '0 4px 0 10px', display: 'flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }} role="status">
        <Icon name="bell" />
        <span style={{ ...text, color: 'var(--cth-ink-900)', fontWeight: 600 }}>{title}</span>
        <PixelButton variant="secondary" size="sm" onClick={() => setOpen(true)}>{t('setAside.open')}</PixelButton>
      </div>
    );
  }

  const act = async (item: Found, keep: boolean): Promise<void> => {
    if (keep && !window.confirm(t('setAside.keepConfirm', { name: item.name, path: item.path }))) return;
    setBusy(item.id);
    setSaid((s) => ({ ...s, [item.id]: '' }));
    try {
      const answer = keep ? await window.cth.guardKeep(item.id) : await window.cth.guardDismiss(item.id);
      if (!answer.ok) setSaid((s) => ({ ...s, [item.id]: answer.error ?? '' }));
    } catch (e) {
      setSaid((s) => ({ ...s, [item.id]: e instanceof Error ? e.message : String(e) }));
    } finally {
      await refresh();
      setBusy(null);
    }
  };

  const kind = (i: Found): string => t(`setAside.${i.kind === 'hook' ? 'hook' : i.kind === 'git-setting' ? 'setting' : i.kind === 'git-link' ? 'link' : 'tool'}`);
  const outcome = (i: Found): string => t(`setAside.${i.outcome === 'set-aside' ? 'wasSetAside' : i.outcome === 'changed' ? 'changed' : 'failed'}`);

  return (
    <section data-set-aside style={{ ...box, top: 40, width: 'min(520px, calc(100vw - 32px))', maxHeight: '75vh', display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 9, lineHeight: '14px', textTransform: 'uppercase', color: 'var(--cth-ink-900)' }}>{t('setAside.title')}</span>
        <PixelButton variant="ghost" size="sm" onClick={() => setOpen(false)}>{t('setAside.close')}</PixelButton>
      </div>
      <p style={text}>{t('setAside.intro')}</p>
      <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {[...items].reverse().map((i) => (
          <div key={i.id} data-found={i.name} style={{ background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ ...text, fontWeight: 700, color: i.outcome === 'set-aside' ? 'var(--cth-ink-900)' : 'var(--cth-coral)' }}>{`${outcome(i)} · ${kind(i)} · ${i.name}`}</span>
            <span style={mono}>{i.path}</span>
            {i.values?.map((v, n) => <span key={n} style={mono}>{short(v)}</span>)}
            {i.behind?.length ? <span style={text}>{t('setAside.behind', { names: short(i.behind.join(', ')) })}</span> : null}
            <span style={{ ...text, color: 'var(--cth-ink-500)' }}>{t('setAside.by', { agent: i.agentName })}</span>
            {(said[i.id] || i.error) && <span style={{ ...text, color: 'var(--cth-coral)' }}>{said[i.id] || i.error}</span>}
            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
              {i.outcome === 'set-aside' && (
                <PixelButton variant="destructive" size="sm" disabled={busy !== null} onClick={() => void act(i, true)}>
                  <span aria-label={t('setAside.keepAria', { name: i.name })}>{t('setAside.keep')}</span>
                </PixelButton>
              )}
              <PixelButton variant="secondary" size="sm" disabled={busy !== null} onClick={() => void act(i, false)}>
                <span aria-label={t('setAside.removeAria', { name: i.name })}>{i.outcome === 'set-aside' ? t('setAside.remove') : t('setAside.ok')}</span>
              </PixelButton>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
