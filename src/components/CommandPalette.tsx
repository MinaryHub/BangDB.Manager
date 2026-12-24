import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { isSqlKind } from '../api/dialect';
import { cachedTables } from '../api/goapi';
import type { GoTableInfo } from '../api/types';
import { useConnections, useDbConnection } from '../store/store';
import { SPONSOR_URL, openExternal } from '../appinfo';
import { getLang, setLang, t, tp, tx, useLang } from '../i18n';
import { nextTheme, setTheme, useTheme } from '../theme';
import { checkForUpdates } from '../update';
import { confirmLeave } from './unsaved';
import { Icons, KindBadge, KIND_STYLE } from './kinds';

const THEME_NAME = { auto: tx('system'), light: tx('light'), dark: tx('dark') } as const;

/** Event that opens the palette from anywhere (buttons outside the layout). */
export const OPEN_PALETTE = 'bangdb:palette';
export const openPalette = () => window.dispatchEvent(new Event(OPEN_PALETTE));

interface Item { id: string; label: string; /** English label, so English words still find translated items */ alt?: string; hint?: string; group: string; icon?: ReactNode; run: () => void }

/** Translated label plus its English source for searching. */
const L = (en: string, vars?: Record<string, unknown>) => ({ label: t(en, vars), alt: en });

/**
 * Score of `query` as a subsequence of `text` (higher is better), or -1.
 * Consecutive and word-start matches count more, so "ord" ranks "orders" above "o_r_d".
 */
export function fuzzyScore(text: string, query: string): number {
  const t = text.toLowerCase(), q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  let score = 0, ti = 0, run = 0;
  for (let i = 0; i < q.length; i++) {
    const at = t.indexOf(q[i], ti);
    if (at < 0) return -1;
    const wordStart = at === 0 || /[\s_./·-]/.test(t[at - 1]);
    run = at === ti && i > 0 ? run + 1 : 1;
    // a jump into the middle of a word ("ord" → spOnsoR Development) is a weak match
    score += run * 2 + (wordStart ? 3 : 0) - Math.min(at - ti, 5) * 0.2 - (run === 1 && !wordStart ? (i > 0 ? 6 : 2) : 0);
    ti = at + 1;
  }
  return score - t.length * 0.01;
}

/** Ctrl/⌘+K quick open: jump to a server, a table of the current server, or a page. */
export default function CommandPalette() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_PALETTE, onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener(OPEN_PALETTE, onOpen); };
  }, []);
  return open ? <Palette onClose={() => setOpen(false)} /> : null;
}

function Palette({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const { connId, db: routeDb } = useParams();
  const connections = useConnections();
  const active = connections.find((c) => c.id === connId);
  const db = routeDb ?? active?.defaultDb;
  const conn = useDbConnection(active?.id, db);
  const theme = useTheme();
  const lang = useLang();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [tables, setTables] = useState<GoTableInfo[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    if (conn && isSqlKind(conn.kind)) cachedTables(conn).then((t) => { if (alive) setTables(t); });
    return () => { alive = false; };
  }, [conn]);

  const items = useMemo((): Item[] => {
    const out: Item[] = [];
    // the page being left may hold unsaved edits
    const go = (to: string, state?: unknown) => () => { if (confirmLeave()) { nav(to, { state }); onClose(); } };
    if (conn && db !== undefined) {
      const base = `/c/${conn.id}/db/${encodeURIComponent(db)}`;
      for (const tb of tables ?? []) {
        out.push({ id: `t:${tb.name}`, label: tb.name, hint: tb.kind === 'view' ? t('View') : tp(tb.columns?.length ?? 0, '{n} column', '{n} columns'), group: conn.name, icon: Icons.db, run: go(`${base}/t/${encodeURIComponent(tb.name)}`) });
      }
      if (isSqlKind(conn.kind)) out.push({ id: 'sql', ...L(tx('SQL console')), hint: conn.name, group: t('Pages'), icon: Icons.code, run: go(`${base}/query`) });
    }
    for (const c of connections) {
      out.push({ id: `c:${c.id}`, label: c.name, hint: KIND_STYLE[c.kind]?.label, group: t('Servers'), icon: <KindBadge kind={c.kind} small />, run: go(`/c/${c.id}/dbs`) });
    }
    out.push(
      { id: 'servers', ...L(tx('All servers')), group: t('Pages'), icon: Icons.server, run: go('/connections') },
      { id: 'about', ...L(tx('About · updates')), group: t('Pages'), icon: Icons.info, run: go('/about') },
      { id: 'theme', label: t('Theme: {from} → {to}', { from: t(THEME_NAME[theme]), to: t(THEME_NAME[nextTheme(theme)]) }), hint: t('Switch colour theme'), group: t('Settings'), icon: Icons.theme, run: () => setTheme(nextTheme(theme)) },
      // both names, so either "language" or "언어" / "English" / "한국어" finds it
      { id: 'lang', label: getLang() === 'en' ? '한국어로 보기 · Korean' : 'English · 영어로 보기', hint: 'Language · 언어', group: t('Settings'), icon: Icons.globe, run: () => { void setLang(getLang() === 'en' ? 'ko' : 'en'); onClose(); } },
      { id: 'update', ...L(tx('Check for updates')), group: t('App'), icon: Icons.refresh, run: () => { void checkForUpdates(); go('/about')(); } },
      { id: 'versions', ...L(tx("Version history · what's new")), group: t('App'), icon: Icons.history, run: go('/about/versions') },
      { id: 'bug', ...L(tx('Report a bug')), hint: 'GitHub Issues', group: t('App'), icon: Icons.bug, run: go('/about', { feedback: 'bug' }) },
      { id: 'feature', ...L(tx('Request a feature')), hint: 'GitHub Issues', group: t('App'), icon: Icons.bulb, run: go('/about', { feedback: 'feature' }) },
      { id: 'question', ...L(tx('Ask a question')), hint: 'GitHub Issues', group: t('App'), icon: Icons.help, run: go('/about', { feedback: 'question' }) },
      { id: 'sponsor', ...L(tx('Sponsor development')), hint: 'GitHub Sponsors', group: t('App'), icon: Icons.heart, run: () => { openExternal(SPONSOR_URL); onClose(); } }
    );
    return out;
  }, [conn, db, tables, connections, theme, lang, nav, onClose]);

  const shown = useMemo(() => {
    if (!q.trim()) return items.slice(0, 60);
    return items
      // the group (server name) counts only when the query has several words, e.g. "prod ord"
      .map((it) => ({ it, s: Math.max(fuzzyScore(it.label, q), it.alt ? fuzzyScore(it.alt, q) - 0.5 : -1, /\s/.test(q.trim()) ? fuzzyScore(`${it.group} ${it.label}`, q) - 2 : -1) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60)
      .map((x) => x.it);
  }, [items, q]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); shown[sel]?.run(); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
  }

  let lastGroup = '';
  return (
    <div className="modal-bg palette-bg" onClick={onClose}>
      <div className="palette" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t('Quick open')}>
        <div className="palette-in">
          {Icons.search}
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} spellCheck={false}
            placeholder={tables?.length ? t('Jump to a table, server or page…') : t('Jump to a server or page…')}
            role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[sel] ? `pi-${sel}` : undefined} />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {shown.map((it, i) => {
            const head = it.group !== lastGroup ? (lastGroup = it.group) : null;
            return (
              <div key={it.id}>
                {head && !q.trim() && <div className="palette-group">{head}</div>}
                <div id={`pi-${i}`} role="option" aria-selected={i === sel} className={`palette-item${i === sel ? ' on' : ''}`}
                  onMouseMove={() => i !== sel && setSel(i)} onClick={it.run}>
                  <span className="pi-ico">{it.icon}</span>
                  <span className="pi-label">{it.label}</span>
                  {it.hint && <span className="pi-hint">{q.trim() ? `${it.group} · ${it.hint}` : it.hint}</span>}
                </div>
              </div>
            );
          })}
          {!shown.length && <div className="empty">{t('No matches')}</div>}
        </div>
        <div className="palette-foot"><span><kbd>↑</kbd><kbd>↓</kbd> {t('move')}</span><span><kbd>Enter</kbd> {t('open')}</span><span><kbd>Ctrl</kbd><kbd>K</kbd> {t('toggle')}</span></div>
      </div>
    </div>
  );
}
