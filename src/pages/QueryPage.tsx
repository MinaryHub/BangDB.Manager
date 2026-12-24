import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { extractRows, sql } from '../api/bangdb';
import { downloadText, toCsv } from '../api/data';
import { dialectOf, isSqlKind, type Dialect } from '../api/dialect';
import { cachedTables, errorText, goQuery, invalidateTables, statementAt } from '../api/goapi';
import { LONG_TIMEOUT } from '../api/http';
import type { ApiResult, Connection, GoQueryResponse, GoTableInfo } from '../api/types';
import { MOD_KEY, TopBar } from '../components/Layout';
import { DataTable, JsonOut, ResultBadge, describeResult, press } from '../components/ui';
import { useDbConnection } from '../store/store';
import { t, tp, tx } from '../i18n';

const HIST_KEY = 'bangdb-manager.sql-history';
function loadHist(): string[] { try { const h = JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); return Array.isArray(h) ? h : []; } catch { return []; } }

/** Templates for the statements knoxxr/bangdb supports. */
const BANGDB_SNIPPETS: [string, string][] = [
  ['SELECT … WHERE … ORDER BY … LIMIT', 'SELECT *\nFROM t\nWHERE x > 0\nORDER BY x DESC\nLIMIT 20 OFFSET 0'],
  ['JOIN + GROUP BY + HAVING', 'SELECT d.name, COUNT(*) AS n, AVG(e.salary) AS avg_salary\nFROM emp e\nJOIN dept d ON d.id = e.dept_id\nGROUP BY d.name\nHAVING COUNT(*) > 1\nORDER BY n DESC'],
  ['INSERT … RETURNING', "INSERT INTO t (name, age)\nVALUES ('kim', 31)\nRETURNING *"],
  ['UPSERT (ON CONFLICT DO UPDATE)', "INSERT INTO t (id, name)\nVALUES (1, 'kim')\nON CONFLICT (id) DO UPDATE SET name = excluded.name"],
  ['INSERT OR IGNORE / REPLACE', "INSERT OR REPLACE INTO t (id, name) VALUES (1, 'kim')"],
  ['INSERT … SELECT', 'INSERT INTO archive SELECT * FROM t WHERE created_at < date(\'now\', \'-1 year\')'],
  ['UPDATE … RETURNING', "UPDATE t SET name = 'lee' WHERE id = 1 RETURNING *"],
  [tx('Transaction (BEGIN … COMMIT)'), "BEGIN;\nUPDATE account SET balance = balance - 100 WHERE id = 1;\nUPDATE account SET balance = balance + 100 WHERE id = 2;\nCOMMIT;"],
  [tx('Window functions'), 'SELECT name, salary,\n  RANK() OVER (PARTITION BY dept_id ORDER BY salary DESC) AS rnk,\n  SUM(salary) OVER (ORDER BY id ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS moving\nFROM emp'],
  [tx('Subquery / EXISTS / UNION'), 'SELECT * FROM dept d\nWHERE EXISTS (SELECT 1 FROM emp e WHERE e.dept_id = d.id)\nUNION\nSELECT * FROM dept WHERE code IN (SELECT code FROM legacy)'],
  [tx('JSON functions · -> / ->>'), "SELECT id, meta ->> '$.lvl' AS lvl, json_extract(meta, '$.tags[0]') AS tag\nFROM emp\nWHERE json_valid(meta)"],
  [tx('Date functions'), "SELECT date('now'), datetime('now', '+9 hours'), strftime('%Y-%m', 'now'), unixepoch('now', '-1 day')"],
  [tx('Create time-series table'), "CREATE TABLE cpu (ts INTEGER NOT NULL, host TEXT, usage REAL)\n  USING timeseries WITH (time_column = ts, time_unit = 's', retention = '30 days')"],
  [tx('Time-series aggregation (time_bucket)'), "SELECT time_bucket('5 minutes', ts) AS t, host, avg(usage)\nFROM cpu\nWHERE ts >= unixepoch('now', '-1 hour')\nGROUP BY t, host\nORDER BY t"],
  [tx('Create in-memory table'), 'CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INT, hits INT)\n  USING memory WITH (persist = true)'],
  [tx('Table with foreign keys and CHECK'), 'CREATE TABLE emp (\n  id INTEGER PRIMARY KEY,\n  dept_id INT REFERENCES dept ON DELETE CASCADE,\n  email TEXT NOT NULL COLLATE NOCASE,\n  salary INT CHECK (salary >= 0),\n  UNIQUE (dept_id, email)\n)'],
  ['ALTER TABLE', 'ALTER TABLE t ADD COLUMN note TEXT DEFAULT \'\';\n-- ALTER TABLE t RENAME COLUMN note TO memo;\n-- ALTER TABLE t DROP COLUMN memo;\n-- ALTER TABLE t RENAME TO t2;'],
  ['CREATE INDEX / VIEW', 'CREATE UNIQUE INDEX idx_t_email ON t (email);\nCREATE VIEW v_active AS SELECT * FROM t WHERE active = 1;'],
  ['EXPLAIN ANALYZE', 'EXPLAIN ANALYZE SELECT * FROM t WHERE id = 1'],
  ['ANALYZE / VACUUM', 'ANALYZE;\n-- VACUUM;']
];

const TX: Record<string, string> = { mssql: 'BEGIN TRANSACTION', mysql: 'START TRANSACTION' };

/** Database-specific templates for the gateway's SQL databases. */
const OWN_SNIPPETS: Record<string, [string, string][]> = {
  postgres: [
    ['UPSERT (ON CONFLICT)', "INSERT INTO t (id, name) VALUES (1, 'kim')\nON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name\nRETURNING *"],
    [tx('JSONB query'), "SELECT id, meta->>'lvl' AS lvl FROM emp WHERE meta @> '{\"lvl\": 3}'"],
    [tx('Table sizes'), "SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS size\nFROM pg_class WHERE relkind = 'r'\nORDER BY pg_total_relation_size(oid) DESC LIMIT 20"],
    [tx('Running queries'), "SELECT pid, state, now() - query_start AS running, query\nFROM pg_stat_activity WHERE state <> 'idle'"],
    [tx('Schemas · extensions'), 'CREATE SCHEMA IF NOT EXISTS app;\nSELECT * FROM pg_extension;']
  ],
  mysql: [
    ['UPSERT (ON DUPLICATE KEY)', "INSERT INTO t (id, name) VALUES (1, 'kim')\nON DUPLICATE KEY UPDATE name = VALUES(name)"],
    [tx('JSON query'), "SELECT id, meta->>'$.lvl' AS lvl FROM emp WHERE JSON_EXTRACT(meta, '$.lvl') = 3"],
    [tx('Table sizes'), 'SELECT TABLE_NAME, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS mb\nFROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()\nORDER BY mb DESC'],
    [tx('Running queries'), 'SHOW FULL PROCESSLIST'],
    [tx('Variables · grants'), "SHOW VARIABLES LIKE 'max_connections';\nSHOW GRANTS;"]
  ],
  mssql: [
    ['MERGE (UPSERT)', "MERGE t AS tgt\nUSING (SELECT 1 AS id, N'kim' AS name) AS src ON tgt.id = src.id\nWHEN MATCHED THEN UPDATE SET name = src.name\nWHEN NOT MATCHED THEN INSERT (id, name) VALUES (src.id, src.name);"],
    [tx('Results via OUTPUT'), "INSERT INTO t (name) OUTPUT INSERTED.* VALUES (N'kim')"],
    [tx('Database size'), 'EXEC sp_spaceused'],
    [tx('Running requests'), 'SELECT session_id, status, command, wait_type, total_elapsed_time FROM sys.dm_exec_requests'],
    [tx('JSON query'), "SELECT id, JSON_VALUE(meta, '$.lvl') AS lvl FROM emp"]
  ],
  sqlite: [
    ['UPSERT (ON CONFLICT)', "INSERT INTO t (id, name) VALUES (1, 'kim')\nON CONFLICT (id) DO UPDATE SET name = excluded.name\nRETURNING *"],
    [tx('JSON query'), "SELECT id, meta ->> '$.lvl' AS lvl FROM emp WHERE json_valid(meta)"],
    [tx('Show schema'), 'SELECT type, name, sql FROM sqlite_master'],
    [tx('Integrity check'), 'PRAGMA integrity_check'],
    [tx('Settings'), 'PRAGMA journal_mode;']
  ]
};

/** Example statements for the connection's database. */
function snippetsFor(d: Dialect): [string, string][] {
  if (d.id === 'bangdb') return BANGDB_SNIPPETS;
  const tq = d.qt('t');
  return [
    ['SELECT … WHERE … ORDER BY', d.page(`SELECT *\nFROM ${tq}\nWHERE ${d.q('x')} > 0`, `${d.q('x')} DESC`, 20, 0)],
    ['JOIN + GROUP BY + HAVING', 'SELECT d.name, COUNT(*) AS n, AVG(e.salary) AS avg_salary\nFROM emp e\nJOIN dept d ON d.id = e.dept_id\nGROUP BY d.name\nHAVING COUNT(*) > 1'],
    [tx('Window functions'), 'SELECT name, salary,\n  RANK() OVER (PARTITION BY dept_id ORDER BY salary DESC) AS rnk\nFROM emp'],
    ['CTE (WITH)', 'WITH top AS (\n  SELECT dept_id, MAX(salary) AS m FROM emp GROUP BY dept_id\n)\nSELECT * FROM top'],
    [tx('Transaction (within one request)'), `${TX[d.id] ?? 'BEGIN'};\nUPDATE account SET balance = balance - 100 WHERE id = 1;\nUPDATE account SET balance = balance + 100 WHERE id = 2;\nCOMMIT;`],
    ...(OWN_SNIPPETS[d.id] ?? [])
  ];
}

export default function QueryPage() {
  const { connId, db = '' } = useParams();
  const conn = useDbConnection(connId, db);
  const loc = useLocation();
  const isGo = isSqlKind(conn?.kind);
  const d = dialectOf(conn);
  const snippets = snippetsFor(d);
  const [stmt, setStmt] = useState<string>((loc.state as { sql?: string } | null)?.sql ?? (isGo ? (d.id === 'mssql' ? 'SELECT TOP 20 * FROM ' : 'SELECT * FROM  LIMIT 20') : 'select * from  limit 20'));
  const [res, setRes] = useState<ApiResult | null>(null);
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hist, setHist] = useState<string[]>(loadHist);
  const [args, setArgs] = useState('');
  const [limit, setLimit] = useState(1000);
  const [argErr, setArgErr] = useState('');
  const [schemaVer, setSchemaVer] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const rows = useMemo(() => (res?.ok ? extractRows(res.data) : []), [res]);
  if (!conn) return <div className="empty">{t('Connection not found.')}</div>;

  function insert(text: string) {
    const el = ta.current;
    if (!el) { setStmt((s) => s + text); return; }
    const a = el.selectionStart, b = el.selectionEnd;
    const next = stmt.slice(0, a) + text + stmt.slice(b);
    setStmt(next);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + text.length, a + text.length); });
  }

  /** Run the selection (or everything); `current` runs only the statement under the cursor. */
  async function run(prefix = '', current = false) {
    if (!conn || running.current) return;
    const el = ta.current;
    let sel = el && el.selectionEnd > el.selectionStart ? stmt.slice(el.selectionStart, el.selectionEnd) : stmt;
    if (current && el && el.selectionEnd === el.selectionStart) {
      const at = statementAt(stmt, el.selectionStart, d);
      sel = at.text;
      // show what runs: select it, as editors do
      if (at.text) el.setSelectionRange(at.start, at.end);
    }
    const s = sel.trim();
    if (!s) return;
    let a: unknown;
    setArgErr('');
    if (isGo && args.trim()) {
      try { a = JSON.parse(args); } catch (e) { setArgErr(t('Parameter JSON error: {error}', { error: (e as Error).message })); return; }
    }
    const ctrl = new AbortController();
    const opts = { timeoutMs: LONG_TIMEOUT, signal: ctrl.signal };
    running.current = ctrl;
    setBusy(true);
    const r: ApiResult = isGo ? await goQuery(conn, prefix + s, a as unknown[] | undefined, { limit }, opts) : await sql(conn, db, s, opts);
    if (running.current === ctrl) { running.current = null; setRes(r); setBusy(false); }
    if (r.ok && /\b(CREATE|DROP|ALTER|RENAME)\b/i.test(s)) setSchemaVer((v) => v + 1);
    const h = [s, ...hist.filter((x) => x !== s)].slice(0, 50);
    setHist(h); try { localStorage.setItem(HIST_KEY, JSON.stringify(h)); } catch { /* ignore */ }
  }

  /** Ctrl+Enter runs, Ctrl+Shift+Enter runs the statement at the cursor, Tab / Shift+Tab indent. */
  function onEditorKey(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run('', e.shiftKey); return; }
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.currentTarget;
    const a = el.selectionStart, b = el.selectionEnd;
    const lineStart = stmt.lastIndexOf('\n', a - 1) + 1;
    e.preventDefault();
    if (!e.shiftKey && a === b) { insert('  '); return; }
    // indent / outdent every selected line
    const block = stmt.slice(lineStart, b);
    const lines = block.split('\n');
    const next = e.shiftKey ? lines.map((l) => l.replace(/^ {1,2}|^\t/, '')) : lines.map((l) => `  ${l}`);
    const out = next.join('\n');
    const firstDelta = next[0].length - lines[0].length;
    setStmt(stmt.slice(0, lineStart) + out + stmt.slice(b));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(Math.max(lineStart, a + firstDelta), b + out.length - block.length); });
  }

  const g = isGo && res?.ok ? (res.data as GoQueryResponse) : null;
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  const editor = (
    <div>
      <div className="field" style={{ marginBottom: 8 }}>
        <textarea ref={ta} className="mono" value={stmt} onChange={(e) => setStmt(e.target.value)} spellCheck={false} rows={8} style={{ minHeight: 160 }}
          onKeyDown={onEditorKey} placeholder="SELECT * FROM mytable WHERE age > 30 LIMIT 20" />
      </div>
      <div className="toolbar">
        <button className="btn primary" onClick={() => run()} disabled={busy} title={t('Runs the selection, or the whole editor')}>{busy ? t('Running…') : t('Run ({key}+Enter)', { key: MOD_KEY })}</button>
        {busy && <button className="btn sm" onClick={() => running.current?.abort()} title={t('Stop waiting; the gateway also cancels the statement in PostgreSQL, MySQL and SQL Server')}>{t('Cancel')}</button>}
        <button className="btn sm" onClick={() => run('', true)} disabled={busy} title={t('Runs only the statement the cursor is in ({key}+Shift+Enter)', { key: MOD_KEY })}>{t('Run statement')}</button>
        {isGo && d.explain && <button className="btn sm" onClick={() => run(d.explain!.plan)} disabled={busy} title={t('Execution plan')}>{d.explain.plan.trim()}</button>}
        {isGo && d.explain?.analyze && <button className="btn sm" onClick={() => run(d.explain!.analyze!)} disabled={busy} title={t('Actually run and show rows and time per step')}>{d.explain.analyze.trim()}</button>}
        {isGo && (
          <select className="inp" value="" onChange={(e) => { if (e.target.value) setStmt(snippets[Number(e.target.value)][1]); }} style={{ maxWidth: 220 }}>
            <option value="">{t('Example SQL…')}</option>
            {snippets.map(([l], i) => <option key={i} value={i}>{t(l)}</option>)}
          </select>
        )}
        {hist.length > 0 && (
          <select className="inp grow" value="" onChange={(e) => e.target.value && setStmt(e.target.value)} style={{ minWidth: 140 }}>
            <option value="">{t('History…')}</option>
            {hist.map((h, i) => <option key={i} value={h}>{h.replace(/\s+/g, ' ').slice(0, 90)}</option>)}
          </select>
        )}
      </div>
      {isGo && (
        <details className="adv">
          <summary>{t('Parameters · row limit')}</summary>
          <div className="row wrap">
            <input className="inp mono grow" value={args} onChange={(e) => setArgs(e.target.value)} placeholder={t('Parameter JSON: [30, "kim"] (?, ?1) or {"name": "kim"} (:name)')} />
            <label className="small muted">{t('Max rows')} <input className="inp" type="number" min={1} value={limit} onChange={(e) => setLimit(Number(e.target.value) || 1000)} style={{ width: 90 }} /></label>
          </div>
          {argErr && <p className="danger small">{argErr}</p>}
        </details>
      )}
      <p className="muted small" style={{ margin: '4px 0 10px' }}>{t('Select part of the text to run only that part, or use Run statement for the one at the cursor.')} {d.id === 'bangdb' ? t('Separate statements with ; — the last result is shown. BEGIN … COMMIT within one request runs as a transaction.') : t('Separate statements with ; — the last result is shown (run in a single {db} session).', { db: d.label })}</p>

      {res && !res.ok && <div className="card danger">{isGo ? errorText(res) : describeResult(res)}</div>}
      {res?.ok && (
        <div className="toolbar">
          <ResultBadge r={res} />
          {g && <span className="small">{g.columns.length ? tp(g.rows.length, '{n} row', '{n} rows') : t('Executed')}{g.rows_affected ? ` · ${tp(g.rows_affected, '{n} row affected', '{n} rows affected')}` : ''}{g.last_insert_id ? ` · last_insert_id ${g.last_insert_id}` : ''} · {g.ms}ms</span>}
          <span className="grow" />
          <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> {t('Raw JSON')}</label>
          {rows.length > 0 && <button className="btn sm ghost" onClick={() => downloadText(`query-${stamp()}.csv`, '﻿' + toCsv(rows), 'text/csv')}>CSV</button>}
          {rows.length > 0 && <button className="btn sm ghost" onClick={() => downloadText(`query-${stamp()}.json`, JSON.stringify(rows, null, 2))}>JSON</button>}
        </div>
      )}
      {g?.notice && <p className="warn small">{g.notice.split('\n').map((x) => t(x)).join(' ')}</p>}
      {res?.ok && (raw ? <JsonOut value={res.data} /> : g && !g.columns.length ? null : <DataTable rows={rows} />)}
      {g?.truncated && <p className="warn small">{t('Results were truncated by the row limit ({limit}). Use LIMIT or raise Max rows (server cap: MaxRows).', { limit })}</p>}
    </div>
  );

  return (
    <>
      <TopBar title={t('SQL console')} crumbs={[{ to: `/c/${conn.id}/dbs`, label: conn.name }, { to: `/c/${conn.id}/db/${encodeURIComponent(db)}`, label: conn.kind === 'go' || conn.kind === 'sqlite' ? t('Tables') : db }]} />
      {isGo ? <div className="split"><SchemaPanel conn={conn} d={d} version={schemaVer} onInsert={insert} onSelect={(name) => setStmt(d.page(`SELECT * FROM ${d.qt(name)}`, '', 100, 0))} />{editor}</div> : editor}
      {!isGo && <p className="muted small" style={{ marginTop: 12 }}>{t('Sent to POST /db/{db}/query as {body}. Follows BangDB\'s SQL-like syntax (select/where/limit, etc.).', { db, body: '{"sql": "..."}' })}</p>}
    </>
  );
}

function SchemaPanel({ conn, d, version, onInsert, onSelect }: { conn: Connection; d: Dialect; version: number; onInsert: (text: string) => void; onSelect: (table: string) => void }) {
  const [tables, setTables] = useState<GoTableInfo[]>([]);
  const [filter, setFilter] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    cachedTables(conn).then((list) => { if (alive && list) setTables(list); });
    return () => { alive = false; };
  }, [conn, tick, version]);
  const f = filter.trim().toLowerCase();
  const shown = f ? tables.filter((x) => x.name.toLowerCase().includes(f) || (x.columns ?? []).some((c) => c.name.toLowerCase().includes(f))) : tables;
  return (
    <div className="schema">
      <div className="row" style={{ gap: 4, padding: '0 2px 6px' }}>
        <input type="search" className="inp grow" style={{ minHeight: 30, padding: '4px 8px', fontSize: 12.5 }} placeholder={t('Filter {n} tables / columns', { n: tables.length })} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button className="btn sm ghost icon" title={t('Reload schema')} aria-label={t('Reload schema')} onClick={() => { invalidateTables(conn); setTick((x) => x + 1); }}>↻</button>
      </div>
      <div className="muted small" style={{ padding: '2px 6px 6px' }}>{t('Click a name to insert it at the cursor')}</div>
      {shown.map((tb) => (
        <details key={tb.name} open={!!f && (tb.columns ?? []).some((c) => c.name.toLowerCase().includes(f)) ? true : undefined}>
          <summary>
            <span onClick={(e) => { e.preventDefault(); onInsert(d.qt(tb.name)); }} title={t('Insert name')}>{tb.name}</span>
            {tb.kind === 'view' && <span className="badge" style={{ marginLeft: 6 }}>{t('View')}</span>}
            <a href="#" className="small" style={{ float: 'right' }} onClick={(e) => { e.preventDefault(); onSelect(tb.name); }} title={t('Build SELECT statement')}>▶</a>
          </summary>
          {(tb.columns ?? []).map((c) => (
            <div key={c.name} className="colname" {...press(() => onInsert(d.q(c.name)))}><span>{c.pk ? '🔑 ' : ''}{c.name}</span><span>{c.decl || c.type}</span></div>
          ))}
        </details>
      ))}
      {f && !shown.length && <div className="muted small" style={{ padding: 6 }}>{t('No match')}</div>}
    </div>
  );
}
