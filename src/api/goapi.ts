/**
 * SQL access for knoxxr/bangdb's JSON HTTP API (`bangdb -http :18081`) and for
 * the SQL databases reached through the app's gateway (PostgreSQL, MySQL,
 * SQL Server, SQLite), which answer in the same shape. Builders take a
 * Dialect and default to BangDB's.
 */
import type { ApiResult, ColumnInfo, Connection, CreateTableSpec, GoQueryResponse, GoTableInfo, IndexSpec, StorageSpec } from './types';
import { commentEnd, quotedEnd, splitScript, splitStatements } from '../../proxy/gateway/lex.mjs';
import { t, tp } from '../i18n';
import { call, type RequestOptions } from './bangdb';
import { minifyJson, uniqueNames } from './data';
import { BANGDB, defaultSql, dialectOf, identityOf, type Dialect, type Identity } from './dialect';
import { gw } from './gateway';
import { LONG_TIMEOUT } from './http';

export { defaultSql };

/** Quote an identifier for BangDB SQL. */
export const qi = (name: string) => `"${String(name).replace(/"/g, '""')}"`;

/** BangDB literal for a JS value (other databases: Dialect.literal). */
export function literal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

// ---------- transport ----------

export async function goQuery(c: Connection, sql: string, args?: unknown[] | Record<string, unknown>, extra: Record<string, unknown> = {}, opts: RequestOptions = {}) {
  const r = await (c.db ? gw<GoQueryResponse>(c, 'query', { sql, args, ...extra }, opts) : call<GoQueryResponse>(c, 'goQuery', { body: { sql, args, ...extra }, ...opts }));
  if (DDL.test(sql)) invalidateTables(c);
  return r;
}

export async function goTables(c: Connection) {
  const r = await (c.db ? gw<{ tables: GoTableInfo[]; count: number }>(c, 'tables') : call<{ tables: GoTableInfo[]; count: number }>(c, 'goTables'));
  if (r.ok) tablesCache.set(cacheKey(c), { at: Date.now(), tables: Promise.resolve(r.data.tables) });
  return r;
}

// ---------- table list cache ----------
// The SQL console's schema panel and the quick-open palette need the table
// list often; it is reused for a minute and dropped after any statement that
// may change the schema (over-matching only costs a refetch).

const TABLES_TTL = 60_000;
const DDL = /\b(CREATE|DROP|ALTER|RENAME)\b/i;
const tablesCache = new Map<string, { at: number; tables: Promise<GoTableInfo[] | null> }>();
const cacheKey = (c: Connection) => `${c.id}\u0000${c.db?.database ?? ''}`;

/** Forget the cached table lists of a connection (every database of it). */
export function invalidateTables(c: Connection) {
  for (const k of [...tablesCache.keys()]) if (k.startsWith(`${c.id}\u0000`)) tablesCache.delete(k);
}

/** Tables and views, from the cache when fresh; null when the server could not be asked. */
export function cachedTables(c: Connection, maxAgeMs = TABLES_TTL): Promise<GoTableInfo[] | null> {
  const k = cacheKey(c);
  const hit = tablesCache.get(k);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.tables;
  const tables = goTables(c).then((r) => (r.ok ? r.data.tables : null));
  tablesCache.set(k, { at: Date.now(), tables });
  tables.then((t) => { if (!t && tablesCache.get(k)?.tables === tables) tablesCache.delete(k); });
  return tables;
}
export const goTable = (c: Connection, table: string) => (c.db ? gw<GoTableInfo>(c, 'table', { table }) : call<GoTableInfo>(c, 'goTable', { params: { table } }));
export const goStats = (c: Connection) => (c.db ? gw(c, 'stats') : call(c, 'goStats'));
export const goHealth = (c: Connection) => (c.db ? gw<{ ok: boolean; version: string }>(c, 'health') : call<{ ok: boolean; version: string }>(c, 'goHealth'));

/** `mustAffect`: matching no row is an error that undoes the whole batch (gateway only). */
export interface Stmt { sql: string; args?: unknown[]; mustAffect?: boolean }
const EMPTY: GoQueryResponse = { columns: [], types: [], rows: [], rows_affected: 0, last_insert_id: 0, truncated: false, ms: 0 };

/**
 * Run statements in one transaction: the gateway's /batch, or one BangDB
 * script (BEGIN … COMMIT, parameters renumbered to ?N). The answer is the
 * last statement's result.
 */
export async function execStatements(c: Connection, stmts: (string | Stmt)[]): Promise<ApiResult<GoQueryResponse>> {
  const list = stmts.map((s) => (typeof s === 'string' ? { sql: s, args: [] } : { ...s, args: s.args ?? [] }));
  if (c.db) {
    const r = await gw<{ results: GoQueryResponse[] }>(c, 'batch', { statements: list });
    if (list.some((x) => DDL.test(x.sql))) invalidateTables(c);
    const results = r.ok ? r.data.results : [];
    return { ...r, data: (r.ok ? { ...(results[results.length - 1] ?? EMPTY), rows_affected: results.reduce((n, x) => n + (x.rows_affected ?? 0), 0) } : r.data) as GoQueryResponse };
  }
  if (list.length === 1) return goQuery(c, list[0].sql, list[0].args.length ? list[0].args : undefined, { mode: 'exec' }, { timeoutMs: LONG_TIMEOUT });
  const { sql, args } = toScript(list);
  return goQuery(c, sql, args.length ? args : undefined, { mode: 'exec' }, { timeoutMs: LONG_TIMEOUT });
}

/** Statements with `?` → one BEGIN … COMMIT script with ?N parameters (BangDB). */
export function toScript(stmts: Stmt[]): { sql: string; args: unknown[] } {
  const args: unknown[] = [];
  const body = stmts.map((s) => {
    let i = 0;
    return renumber(s.sql, () => { args.push((s.args ?? [])[i++]); return `?${args.length}`; });
  });
  return { sql: `BEGIN;\n${body.join(';\n')};\nCOMMIT;`, args };
}

/** Replace bare `?` outside quotes and comments. */
function renumber(sql: string, next: () => string): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const e = Math.max(quotedEnd(sql, i, 'bangdb'), commentEnd(sql, i, 'bangdb'));
    if (e > i) { out += sql.slice(i, e); i = e; continue; }
    out += sql[i] === '?' && !/\d/.test(sql[i + 1] ?? '') ? next() : sql[i];
    i++;
  }
  return out;
}

/** Rows of a /v1/query answer as objects keyed by column name (a repeated name gets a number). */
export function goRows(data: unknown): Record<string, unknown>[] {
  if (!data || typeof data !== 'object') return [];
  const d = data as Partial<GoQueryResponse>;
  if (!Array.isArray(d.columns) || !Array.isArray(d.rows)) return [];
  const cols = uniqueNames(d.columns);
  return d.rows.map((r) => {
    const o: Record<string, unknown> = {};
    cols.forEach((c, i) => { o[c] = r[i]; });
    return o;
  });
}

/** Primary key columns of a table (INTEGER PRIMARY KEY, column flags or a composite key). */
export function primaryKeyColumns(info: GoTableInfo | undefined): string[] {
  if (!info) return [];
  if (info.primaryKey?.length) return info.primaryKey;
  return (info.columns ?? []).filter((c) => c.pk).map((c) => c.name);
}

// ---------- DDL ----------

/**
 * One column definition. `inTable` false is for ALTER TABLE ADD COLUMN: the
 * clauses the dialect refuses there are left out. `pkInline` false leaves
 * PRIMARY KEY to a table constraint (composite keys).
 */
export function columnDefSql(c: ColumnInfo, opts: { inTable?: boolean; pkInline?: boolean } = {}, d: Dialect = BANGDB): string {
  const inTable = opts.inTable ?? true;
  const pkInline = opts.pkInline ?? true;
  const type = (c.decl ?? c.type ?? '').trim();
  const ai = c.autoinc && c.pk ? d.autoIncrement(c) : null;
  let s = d.q(c.name.trim()) + (type && type.toUpperCase() !== 'ANY' ? ` ${type}` : '') + (ai ? ai.typeSuffix : '');
  if (inTable && c.pk && pkInline) s += ` PRIMARY KEY${ai ? ai.afterPk : ''}`;
  if (c.notNull && !(c.pk && pkInline && inTable)) s += ' NOT NULL';
  if (c.unique && !c.pk && (inTable || d.addColumn.unique)) s += ' UNIQUE';
  if (c.default?.trim()) s += ` DEFAULT ${defaultSql(c.default.trim())}`;
  if (c.collate) s += ` COLLATE ${c.collate}`;
  if (c.check?.trim() && (inTable || d.addColumn.check)) s += ` CHECK (${c.check.trim()})`;
  if (c.refTable?.trim() && (inTable || d.addColumn.references)) {
    s += ` REFERENCES ${d.qt(c.refTable.trim())}${c.refColumn?.trim() ? ` (${d.q(c.refColumn.trim())})` : ''}`;
    if (c.onDelete) s += ` ON DELETE ${c.onDelete}`;
  }
  return s;
}

export function storageSql(s: StorageSpec | undefined): string {
  if (!s?.using) return '';
  const opts: string[] = [];
  if (s.using === 'memory' && s.persist) opts.push('persist = true');
  if (s.using === 'timeseries') {
    if (!s.timeColumn?.trim()) throw new Error(t('Time-series tables require a time column'));
    opts.push(`time_column = ${qi(s.timeColumn.trim())}`);
    if (s.timeUnit) opts.push(`time_unit = '${s.timeUnit}'`);
    if (s.retention?.trim()) opts.push(`retention = '${s.retention.trim().replace(/'/g, "''")}'`);
    if (s.blockRows) opts.push(`block_rows = ${Math.floor(s.blockRows)}`);
  }
  return ` USING ${s.using}${opts.length ? ` WITH (${opts.join(', ')})` : ''}`;
}

export interface CreateTableOptions {
  columns?: ColumnInfo[];
  sql?: string;
  storage?: StorageSpec;
  ifNotExists?: boolean;
  /** Table-level UNIQUE (a, b) constraints. */
  uniques?: string[][];
  /** Table-level CHECK expressions. */
  checks?: string[];
}

export function createTableSql(spec: CreateTableSpec & CreateTableOptions, d: Dialect = BANGDB): string {
  if (spec.sql?.trim()) return spec.sql.trim();
  if (!spec.table_name?.trim()) throw new Error(t('Enter a table name'));
  const cols = (spec.columns ?? []).filter((c) => c.name.trim());
  if (!cols.length) throw new Error(t('Specify at least one column'));
  const pkCols = cols.filter((c) => c.pk);
  const composite = pkCols.length > 1;
  const defs = cols.map((c) => columnDefSql(c, { pkInline: !composite }, d));
  if (composite) defs.push(`PRIMARY KEY (${pkCols.map((c) => d.q(c.name.trim())).join(', ')})`);
  for (const u of spec.uniques ?? []) if (u.length) defs.push(`UNIQUE (${u.map(d.q).join(', ')})`);
  for (const ch of spec.checks ?? []) if (ch.trim()) defs.push(`CHECK (${ch.trim()})`);
  const ine = spec.ifNotExists && d.id !== 'mssql' ? 'IF NOT EXISTS ' : '';
  return `CREATE TABLE ${ine}${d.qt(spec.table_name.trim())} (\n  ${defs.join(',\n  ')}\n)${d.storage ? storageSql(spec.storage) : ''}`;
}

const execSql = (c: Connection, sql: string, args?: unknown[]) => goQuery(c, sql, args, { mode: 'exec' }, { timeoutMs: LONG_TIMEOUT });

export const createTable = (c: Connection, spec: CreateTableSpec & CreateTableOptions) => execSql(c, createTableSql(spec, dialectOf(c)));
export const dropTable = (c: Connection, table: string) => execSql(c, `DROP TABLE ${dialectOf(c).qt(table)}`);
export const renameTable = (c: Connection, table: string, to: string) => execSql(c, dialectOf(c).renameTable(table, to));
export const addColumnSql = (table: string, col: ColumnInfo, d: Dialect = BANGDB) => `ALTER TABLE ${d.qt(table)} ${d.addColumn.keyword} ${columnDefSql(col, { inTable: false }, d)}`;
export const addColumn = (c: Connection, table: string, col: ColumnInfo) => execSql(c, addColumnSql(table, col, dialectOf(c)));
export const renameColumn = (c: Connection, table: string, from: string, to: string) => execSql(c, dialectOf(c).renameColumn(table, from, to));
export const dropColumn = (c: Connection, table: string, col: string) => { const d = dialectOf(c); return execSql(c, `ALTER TABLE ${d.qt(table)} DROP COLUMN ${d.q(col)}`); };

export const createViewSql = (name: string, select: string, d: Dialect = BANGDB) => `CREATE VIEW ${d.qt(name)} AS ${select.trim().replace(/;\s*$/, '')}`;
export const createView = (c: Connection, name: string, select: string) => execSql(c, createViewSql(name, select, dialectOf(c)));
export const dropView = (c: Connection, name: string) => execSql(c, `DROP VIEW ${dialectOf(c).qt(name)}`);

export function createIndexSql(table: string, columns: string[], opts: { name?: string; unique?: boolean } = {}, d: Dialect = BANGDB): string {
  if (!columns.length) throw new Error(t('Select at least one index column'));
  const base = table.includes('.') ? table.slice(table.indexOf('.') + 1) : table;
  const name = opts.name?.trim() || `idx_${base}_${columns.join('_')}`.replace(/[^\w]/g, '_');
  return `CREATE ${opts.unique ? 'UNIQUE ' : ''}INDEX ${d.q(name)} ON ${d.qt(table)} (${columns.map(d.q).join(', ')})`;
}

export function addIndex(c: Connection, table: string, spec: IndexSpec & { columns?: string[] }) {
  const cols = spec.columns ?? spec.idx_name.split(',').map((s) => s.trim()).filter(Boolean);
  return execSql(c, createIndexSql(table, cols, { name: spec.columns ? spec.idx_name : undefined, unique: spec.allow_duplicate === false }, dialectOf(c)));
}

export const dropIndex = (c: Connection, index: string, table = '') => execSql(c, dialectOf(c).dropIndex(table, index));

// ---------- maintenance ----------

export const vacuum = (c: Connection) => execSql(c, 'VACUUM');
export const analyze = (c: Connection, table?: string) => execSql(c, table ? dialectOf(c).analyzeTable(table) : 'ANALYZE');

// ---------- DML ----------

export async function rowCount(c: Connection, table: string): Promise<ApiResult<{ count?: number }>> {
  const r = await goQuery(c, countSql(table, undefined, dialectOf(c)));
  const n = r.ok ? (goRows(r.data)[0]?.count as number | undefined) : undefined;
  return { ...r, data: { count: n } };
}

export function insertRow(c: Connection, table: string, doc: Record<string, unknown>) {
  const d = dialectOf(c);
  const cols = Object.keys(doc);
  if (!cols.length) throw new Error(t('Enter at least one value'));
  const sql = `INSERT INTO ${d.qt(table)} (${cols.map(d.q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  return goQuery(c, sql, cols.map((k) => sqlValue(doc[k])), { mode: 'exec' });
}

export function updateRow(c: Connection, table: string, doc: Record<string, unknown>, original: Record<string, unknown>, pk: string[]) {
  if (!pk.length) throw new Error(t('Rows cannot be updated in a table without a primary key. Use the SQL console.'));
  const d = dialectOf(c);
  const cols = Object.keys(doc).filter((k) => !pk.includes(k) || doc[k] !== original[k]);
  if (!cols.length) throw new Error(t('No values changed'));
  const sql = `UPDATE ${d.qt(table)} SET ${cols.map((k) => `${d.q(k)} = ?`).join(', ')} WHERE ${pk.map((k) => `${d.q(k)} = ?`).join(' AND ')}`;
  return goQuery(c, sql, [...cols.map((k) => sqlValue(doc[k])), ...pk.map((k) => sqlValue(original[k]))], { mode: 'exec' });
}

export function deleteRow(c: Connection, table: string, original: Record<string, unknown>, pk: string[]) {
  if (!pk.length) throw new Error(t('Rows cannot be deleted in a table without a primary key. Use the SQL console.'));
  const d = dialectOf(c);
  const sql = `DELETE FROM ${d.qt(table)} WHERE ${pk.map((k) => `${d.q(k)} = ?`).join(' AND ')}`;
  return goQuery(c, sql, pk.map((k) => sqlValue(original[k])), { mode: 'exec' });
}

export function getRow(c: Connection, table: string, pk: string[], key: string) {
  if (!pk.length) throw new Error(t('Table has no primary key'));
  const d = dialectOf(c);
  return goQuery(c, `SELECT * FROM ${d.qt(table)} WHERE ${d.q(pk[0])} = ?`, [coerceKey(key)], { limit: 1 });
}

export function deleteByKey(c: Connection, table: string, pk: string[], key: string) {
  if (!pk.length) throw new Error(t('Table has no primary key'));
  const d = dialectOf(c);
  return goQuery(c, `DELETE FROM ${d.qt(table)} WHERE ${d.q(pk[0])} = ?`, [coerceKey(key)], { mode: 'exec' });
}

/** A typed key from user input: integers stay numbers, everything else is text. */
export function coerceKey(key: string): unknown {
  return /^-?\d{1,15}$/.test(key.trim()) ? Number(key) : key;
}

/** JSON value → SQL argument: nested objects/arrays are stored as JSON text. */
export function sqlValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v && typeof v === 'object' && !('blob' in (v as object))) return JSON.stringify(v);
  return v;
}

// ---------- browsing and editing ----------

/**
 * Column alias of the hidden row identifier the grid selects: BangDB and
 * SQLite rowid, PostgreSQL ctid. Tables without one are edited by primary key.
 */
export const ROWID = '__rowid';

export interface PageSpec {
  where?: string;
  orderBy?: string;
  desc?: boolean;
  limit: number;
  offset: number;
}

/** Default ORDER BY for stable paging. */
export function identityOrder(ident: Identity, d: Dialect): string {
  if (!ident) return '';
  if (ident.kind === 'rowid') return ident.expr;
  if (ident.kind === 'ctid') return 'ctid';
  return ident.columns.map(d.q).join(', ');
}

/** Columns whose values are written: not the ones the database computes. */
export const writableColumns = (cols: ColumnInfo[] | undefined) => (cols ?? []).filter((c) => c.generated === undefined);
/** Names of the writable columns when a table also has generated ones; undefined: all of them. */
export function copyColumns(info: GoTableInfo): string[] | undefined {
  const w = writableColumns(info.columns);
  return w.length && w.length < (info.columns?.length ?? 0) ? w.map((c) => c.name) : undefined;
}

/** `*`, or a column list when the dialect needs an expression to read some column exactly. */
function selectList(table: string, cols: ColumnInfo[], d: Dialect): string {
  if (!d.exact || !cols.some((c) => d.exact!(c, ''))) return '*';
  const T = d.qt(table);
  return cols.map((c) => { const e = d.exact!(c, `${T}.${d.q(c.name)}`); return e ? `${e} AS ${d.q(c.name)}` : `${T}.${d.q(c.name)}`; }).join(', ');
}

/** One page of a table; `ident` true means BangDB's rowid, false a view. `cols` are the table's columns, where known. */
export function pageSql(table: string, p: PageSpec, ident: Identity | boolean = true, d: Dialect = BANGDB, cols: ColumnInfo[] = []): string {
  const id: Identity = ident === true ? { kind: 'rowid', expr: 'rowid' } : ident === false ? null : ident;
  const list = selectList(table, cols, d);
  const sel = id?.kind === 'rowid' ? `${id.expr} AS ${d.q(ROWID)}, *` : id?.kind === 'ctid' ? `ctid::text AS ${d.q(ROWID)}, *` : list;
  // a converted column must be sorted by its value, not by the text selected under the same name
  const order1 = (c: string) => (list === '*' ? d.q(c) : `${d.qt(table)}.${d.q(c)}`);
  let s = `SELECT ${sel} FROM ${d.qt(table)}`;
  if (p.where?.trim()) s += ` WHERE ${p.where.trim()}`;
  const byId = id?.kind === 'pk' ? id.columns.map(order1).join(', ') : identityOrder(id, d);
  let order = byId;
  if (p.orderBy) order = `${p.orderBy === ROWID ? byId || d.q(p.orderBy) : order1(p.orderBy)}${p.desc ? ' DESC' : ''}`;
  return d.page(s, order, Math.max(1, Math.floor(p.limit)), Math.max(0, Math.floor(p.offset)));
}

export const countSql = (table: string, where?: string, d: Dialect = BANGDB) =>
  `SELECT COUNT(*) AS count FROM ${d.qt(table)}${where?.trim() ? ` WHERE ${where.trim()}` : ''}`;

// identical counts asked for at the same time (the table header and its
// data tab on open) share one query; nothing is kept once it is answered
const countsInFlight = new Map<string, Promise<number | undefined>>();

export function countWhere(c: Connection, table: string, where?: string): Promise<number | undefined> {
  const sql = countSql(table, where, dialectOf(c));
  const k = `${cacheKey(c)}\u0000${sql}`;
  const running = countsInFlight.get(k);
  if (running) return running;
  const p = goQuery(c, sql).then((r) => {
    if (!r.ok) return undefined;
    const v = Object.values(goRows(r.data)[0] ?? {})[0];
    return v === undefined || v === null ? undefined : Number(v);
  }).finally(() => countsInFlight.delete(k));
  countsInFlight.set(k, p);
  return p;
}

/**
 * Row counts from the database's statistics, for the dialects that keep
 * them (no table scan): name → estimated rows. Unknown tables are absent.
 */
export async function estimateCounts(c: Connection): Promise<Map<string, number> | null> {
  const sql = dialectOf(c).estimateRows;
  if (!sql) return null;
  const r = await goQuery(c, sql);
  if (!r.ok) return null;
  const out = new Map<string, number>();
  for (const [name, n] of r.data.rows) {
    const v = Number(n);
    if (typeof name === 'string' && Number.isFinite(v) && v >= 0) out.set(name, v);
  }
  return out;
}

/** Where a changed row is: its rowid / ctid, or its primary key values. */
export type RowRef = { rowid: number | string } | { pk: Record<string, unknown> };

export type RowChange =
  | ({ kind: 'update'; values: Record<string, unknown> } & RowRef)
  | { kind: 'insert'; values: Record<string, unknown> }
  | ({ kind: 'delete' } & RowRef);

function whereOf(ref: RowRef, ident: Identity, d: Dialect): { sql: string; args: unknown[] } {
  if ('pk' in ref) {
    const cols = Object.keys(ref.pk);
    return { sql: cols.map((k) => `${d.q(k)} = ?`).join(' AND '), args: cols.map((k) => sqlValue(ref.pk[k])) };
  }
  if (ident?.kind === 'ctid') return { sql: 'ctid = ?::tid', args: [ref.rowid] };
  return { sql: `${ident?.kind === 'rowid' ? ident.expr : 'rowid'} = ?`, args: [ref.rowid] };
}

/** Grid edits as parameterized statements (`?`), in order: the caller runs them in one transaction. */
export function changeStatements(table: string, changes: RowChange[], d: Dialect = BANGDB, ident: Identity = { kind: 'rowid', expr: 'rowid' }): Stmt[] {
  const T = d.qt(table);
  const out: Stmt[] = [];
  for (const ch of changes) {
    if (ch.kind === 'delete') {
      const w = whereOf(ch, ident, d);
      out.push({ sql: `DELETE FROM ${T} WHERE ${w.sql}`, args: w.args });
    } else if (ch.kind === 'update') {
      const cols = Object.keys(ch.values);
      if (!cols.length) continue;
      const w = whereOf(ch, ident, d);
      out.push({ sql: `UPDATE ${T} SET ${cols.map((k) => `${d.q(k)} = ?`).join(', ')} WHERE ${w.sql}`, args: [...cols.map((k) => sqlValue(ch.values[k])), ...w.args] });
    } else {
      const cols = Object.keys(ch.values);
      if (!cols.length) throw new Error(t('Enter at least one value for the new row'));
      out.push({ sql: `INSERT INTO ${T} (${cols.map(d.q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, args: cols.map((k) => sqlValue(ch.values[k])) });
    }
  }
  if (!out.length) throw new Error(t('No changes to save'));
  return out;
}

/** BangDB: grid edits as one transactional script with ?N parameters. */
export function changeScript(table: string, changes: RowChange[]): { sql: string; args: unknown[] } {
  return toScript(changeStatements(table, changes));
}

export function applyChanges(c: Connection, table: string, changes: RowChange[], ident?: Identity) {
  const stmts = changeStatements(table, changes, dialectOf(c), ident ?? { kind: 'rowid', expr: 'rowid' });
  return execStatements(c, stmts.map((s) => (/^(UPDATE|DELETE)\b/.test(s.sql) ? { ...s, mustAffect: true } : s)));
}

// ---------- typed values ----------

export type Affinity = 'INTEGER' | 'REAL' | 'TEXT' | 'BLOB' | 'ANY';

/** Storage class of a column, as the engine derives it from the declared type. */
export function affinity(col: ColumnInfo | undefined): Affinity {
  const t = (col?.type ?? '').toUpperCase();
  if (t === 'INTEGER' || t === 'REAL' || t === 'TEXT' || t === 'BLOB') return t;
  const d = (col?.decl ?? '').toUpperCase();
  if (!d) return 'ANY';
  if (/INT|BOOL|^BIT$/.test(d)) return 'INTEGER';
  if (/REAL|FLOA|DOUB|NUMERIC|DECIMAL|MONEY/.test(d)) return 'REAL';
  if (/BLOB|BINARY|BYTEA|IMAGE/.test(d)) return 'BLOB';
  return 'TEXT';
}

export const isBoolColumn = (col: ColumnInfo | undefined) => /BOOL|^BIT$/i.test(col?.decl ?? '');
export const isJsonColumn = (col: ColumnInfo | undefined) => /JSON/i.test(col?.decl ?? '');
export const isBlob = (v: unknown): v is { blob: string } => !!v && typeof v === 'object' && typeof (v as { blob?: unknown }).blob === 'string';

/** Text typed into an editor → value for the column; throws on a bad number. */
export function parseInput(text: string, col: ColumnInfo | undefined): unknown {
  const a = affinity(col);
  const v = text.trim();
  if (a === 'INTEGER') {
    if (!v) return null;
    if (!/^[-+]?\d+$/.test(v)) throw new Error(t('{name}: not an integer', { name: col?.name ?? t('value') }));
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  }
  if (a === 'REAL') {
    if (!v) return null;
    if (/^([-+]?infinity|nan)$/i.test(v)) return v;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(t('{name}: not a number', { name: col?.name ?? t('value') }));
    // more digits than a JS number holds: leave the conversion to the database
    return digits(v) > 15 ? v : n;
  }
  // no declared type: only what is written like a number is one (not 007)
  if (a === 'ANY' && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) && digits(v) <= 15) return Number(v);
  return text;
}

/** Significant digits of a number as written. */
const digits = (t: string) => t.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+/, '').length;

/** Value → text for an editor input. */
export function editText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (isBlob(v)) return v.blob;
  if (typeof v === 'boolean') return v ? '1' : '0'; // what the boolean editors use
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// ---------- dump and import ----------

/** SQL literal for dumps (BangDB). */
export const dumpLiteral = (v: unknown) => BANGDB.literal(v);

/** Tables ordered so that a table comes after the tables its foreign keys name. */
export function orderByDependencies(tables: GoTableInfo[]): GoTableInfo[] {
  const byName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  const out: GoTableInfo[] = [];
  const seen = new Set<string>();
  const visit = (t: GoTableInfo, stack: Set<string>) => {
    const k = t.name.toLowerCase();
    if (seen.has(k) || stack.has(k)) return;
    stack.add(k);
    for (const m of (t.sql ?? '').matchAll(/REFERENCES\s+((?:"(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|\w+)(?:\.(?:"(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|\w+))?)/gi)) {
      const parts = m[1].split('.').map((p) => p.replace(/^["`[]|["`\]]$/g, '').replace(/""/g, '"'));
      const dep = byName.get(parts.join('.').toLowerCase()) ?? byName.get(parts[parts.length - 1].toLowerCase());
      if (dep && dep !== t) visit(dep, stack);
    }
    stack.delete(k);
    seen.add(k);
    out.push(t);
  };
  tables.forEach((t) => visit(t, new Set()));
  return out;
}

/** Views ordered so that a view comes after the views it selects from. */
export function orderViews(views: GoTableInfo[]): GoTableInfo[] {
  const out: GoTableInfo[] = [];
  const seen = new Set<string>();
  const visit = (v: GoTableInfo) => {
    if (seen.has(v.name)) return;
    seen.add(v.name);
    const sql = v.sql ?? '';
    for (const o of views) {
      const base = o.name.slice(o.name.indexOf('.') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (o !== v && new RegExp(`(^|[^\\p{L}\\p{N}_])${base}($|[^\\p{L}\\p{N}_])`, 'iu').test(sql)) visit(o);
    }
    out.push(v);
  };
  views.forEach(visit);
  return out;
}

/**
 * ORDER BY that keeps LIMIT / OFFSET pages from overlapping: the row id, the
 * primary key, or else every column that can be sorted.
 */
export function stableOrder(info: GoTableInfo, d: Dialect): string {
  if (info.kind === 'view') return '';
  if (d.id === 'bangdb' || info.rowid === 'rowid') return 'rowid';
  const pk = primaryKeyColumns(info);
  if (pk.length) return pk.map(d.q).join(', ');
  if (info.rowid) return info.rowid;
  return (info.columns ?? []).filter((c) => affinity(c) !== 'BLOB' && !/json|xml|text|\(max\)|geo|variant/i.test(c.decl ?? '')).map((c) => d.q(c.name)).join(', ');
}

export interface ReadOptions {
  onPage?: (rowsSoFar: number) => void;
  pageSize?: number;
  where?: string;
  signal?: AbortSignal;
}

/**
 * Whether `key > literal` agrees with ORDER BY key, so that paging by key
 * neither skips nor repeats rows. Not so for floats (the text is not the
 * stored value), MySQL ENUM (sorted by position, compared as text) and SQL
 * Server varchar (sorted by the column's rules, compared by Unicode's), among
 * others; so only types known to work are listed.
 */
function keyComparable(c: ColumnInfo | undefined, d: Dialect): boolean {
  if (d.id === 'sqlite' || d.id === 'bangdb') return true; // values carry their own type
  const decl = c?.decl ?? '';
  if (d.id === 'mssql' && /^(char|varchar|text)/i.test(decl)) return false;
  if (d.id === 'postgres' && /^numeric/i.test(decl)) return true;
  return /^((tiny|small|medium|big)?int|integer|boolean|(small|big)?serial|bit$|n?(var)?char|character|text|uuid|uniqueidentifier|date|time|smalldatetime)/i.test(decl);
}

/** Key values that survive the trip through JSON and a SQL literal exactly. */
const keyExact = (v: unknown, d: Dialect) => (typeof v === 'number' ? Number.isSafeInteger(v)
  : typeof v === 'boolean' || (typeof v === 'string' && !((d.id === 'sqlite' || d.id === 'bangdb') && /^-?\d{16,}$/.test(v)))); // there, an integer too big for JSON

/** Key columns for keyset paging: what to ORDER BY, and where each key is in the answer. */
export function keysetOf(ident: Identity | undefined, d: Dialect, columns: ColumnInfo[] = []): { select: string; exprs: string[]; names: string[]; hidden?: string } | null {
  if (ident?.kind === 'rowid') return { select: `${ident.expr} AS ${d.q(ROWID)}, *`, exprs: [ident.expr], names: [ROWID], hidden: ROWID };
  if (ident?.kind === 'pk' && ident.columns.length && ident.columns.every((k) => keyComparable(columns.find((c) => c.name === k), d))) {
    return { select: '*', exprs: ident.columns.map(d.q), names: ident.columns };
  }
  return null;
}

/**
 * Rows after `last` in key order: k1 > v1 OR (k1 = v1 AND k2 > v2) OR …
 * (spelled out, since SQL Server has no row-value comparison).
 */
export function afterKeySql(exprs: string[], last: unknown[], d: Dialect): string {
  const terms = exprs.map((e, i) => [...exprs.slice(0, i).map((p, j) => `${p} = ${d.literal(last[j])}`), `${e} > ${d.literal(last[i])}`].join(' AND '));
  return terms.length === 1 ? terms[0] : terms.map((x) => `(${x})`).join(' OR ');
}

/**
 * Read a whole table page by page (servers cap one answer); `only` names the
 * columns to read.
 *
 * With a rowid or primary key each page starts after the previous page's
 * last key (WHERE key > …), so every page costs the same; OFFSET paging,
 * used otherwise, re-reads all earlier rows for each page and slows down
 * quadratically on big tables. Falls back to OFFSET (continuing where it
 * was) when the database rejects the key query or a key cannot be compared
 * reliably.
 */
export async function readAll(c: Connection, info: GoTableInfo, { onPage, pageSize = 500, where, signal }: ReadOptions = {}, only?: string[]): Promise<{ columns: string[]; rows: unknown[][] }> {
  const d = dialectOf(c);
  const cols = (info.columns ?? []).filter((x) => !only || only.includes(x.name));
  const exact = selectList(info.name, cols, d);
  const T = d.qt(info.name);
  const list = exact === '*' && only ? only.map(d.q).join(', ') : exact;
  // a converted column is sorted and compared by its value, not by the text selected under the same name
  const ref = (x: string) => (exact === '*' ? x : `${T}.${x}`);
  const order = stableOrder(info, d).split(', ').filter(Boolean).map(ref).join(', ');
  const ks = info.kind === 'view' ? null : keysetOf(identityOf(d, info), d, info.columns);
  const userWhere = where?.trim() ? `(${where.trim()}\n)` : '';
  let columns: string[] = [];
  const rows: unknown[][] = [];
  let keyset = !!ks;
  let last: unknown[] | null = null;
  for (;;) {
    let sql: string;
    if (keyset && ks) {
      const conds = [userWhere, last ? `(${afterKeySql(ks.exprs.map(ref), last, d)})` : ''].filter(Boolean);
      sql = d.page(`SELECT ${ks.hidden ? `${ks.exprs[0]} AS ${d.q(ks.hidden)}, ` : ''}${list} FROM ${T}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''}`, ks.exprs.map(ref).join(', '), pageSize, 0);
    } else {
      sql = d.page(`SELECT ${list} FROM ${T}${userWhere ? ` WHERE ${userWhere}` : ''}`, order, pageSize, rows.length);
    }
    const r = await goQuery(c, sql, undefined, { limit: pageSize }, { timeoutMs: LONG_TIMEOUT, signal });
    if (!r.ok) {
      if (keyset && !last && !signal?.aborted) { keyset = false; continue; }
      throw new Error(`${info.name}: ${errorText(r)}`);
    }
    let cols = r.data.columns;
    let page = r.data.rows;
    if (keyset && ks) {
      const at = ks.names.map((n) => cols.indexOf(n));
      const tail = page[page.length - 1];
      if (tail) {
        last = at.map((i) => (i < 0 ? null : tail[i]));
        if (!last.every((v) => keyExact(v, d))) keyset = false; // carry on by OFFSET
      }
      if (ks.hidden) {
        const h = cols.indexOf(ks.hidden);
        if (h >= 0) { cols = cols.filter((_, i) => i !== h); page = page.map((row) => row.filter((_, i) => i !== h)); }
      }
    }
    columns = cols;
    for (const row of page) rows.push(row);
    onPage?.(rows.length);
    if (r.data.rows.length < pageSize) break;
  }
  return { columns, rows };
}

/** Rows as objects for a JSON export: JSON columns become nested values unless that would change their numbers. */
export function exportDocs(columns: string[], rows: unknown[][], info: GoTableInfo): Record<string, unknown>[] {
  const json = columns.map((n) => isJsonColumn(info.columns?.find((c) => c.name === n)));
  const nest = (v: unknown) => {
    if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v;
    try { const o = JSON.parse(v); return JSON.stringify(o) === minifyJson(v) ? o : v; } catch { return v; }
  };
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, json[i] ? nest(r[i]) : r[i]])));
}

/** SQL script with the schema and data of every table (or `only`), then the views. */
export async function dumpSql(c: Connection, onProgress?: (msg: string) => void, only?: string[]): Promise<string> {
  const d = dialectOf(c);
  const r = await goTables(c);
  if (!r.ok) throw new Error(errorText(r));
  const all = r.data.tables.filter((tb) => !only || only.includes(tb.name));
  const tables = orderByDependencies(all.filter((tb) => tb.kind === 'table'));
  const out: string[] = [`-- ${d.label} dump ${new Date().toISOString()}`, ''];
  const schemas = new Set(d.createSchema ? all.filter((tb) => tb.name.includes('.')).map((tb) => tb.name.slice(0, tb.name.indexOf('.'))) : []);
  for (const s of schemas) out.push(endStmt(d.createSchema!(s)), '');
  for (const tb of tables) {
    onProgress?.(t('Reading {table}…', { table: tb.name }));
    out.push(`-- ${tb.name}`, endStmt(tb.sql ?? ''));
    const { columns, rows } = await readAll(c, tb, { onPage: (n) => onProgress?.(tp(n, '{table}: {n} row', '{table}: {n} rows', { table: tb.name })) }, copyColumns(tb));
    const wrap = d.dumpIdentity?.(tb.name, tb.columns ?? []) ?? { before: [], after: [] };
    if (rows.length) out.push(...wrap.before.map(endStmt));
    const head = `INSERT INTO ${d.qt(tb.name)} (${columns.map(d.q).join(', ')}) VALUES`;
    for (let i = 0; i < rows.length; i += 100) {
      out.push(`${head}\n  ${rows.slice(i, i + 100).map((row) => `(${row.map(d.literal).join(', ')})`).join(',\n  ')};`);
    }
    if (rows.length) out.push(...wrap.after.map(endStmt));
    out.push('');
  }
  for (const v of orderViews(all.filter((tb) => tb.kind === 'view'))) out.push(`-- view ${v.name}`, endStmt(v.sql ?? ''), '');
  return out.join('\n');
}

const endStmt = (s: string) => (s.trim().endsWith(';') ? s.trim() : `${s.trim()};`);

/** Split a script into the statements (SQL Server: GO batches) an import sends. */
export const splitSql = (script: string, d: Dialect = BANGDB): string[] => splitScript(script, d.id);

/**
 * The statement the cursor is in (for "run current statement"): the text
 * between the surrounding separators. A cursor right after a `;` or on a
 * blank line after one belongs to the statement before it.
 */
export function statementAt(script: string, cursor: number, d: Dialect = BANGDB): { text: string; start: number; end: number } {
  const cuts: [number, number][] = [];
  splitStatements(script, d.id, cuts);
  const bounds: [number, number][] = [];
  let from = 0;
  for (const [a, b] of cuts) { bounds.push([from, a]); from = b; }
  bounds.push([from, script.length]);
  const hasCode = ([a, b]: [number, number]) => splitStatements(script.slice(a, b), d.id).length > 0;
  let k = bounds.findIndex(([, b]) => cursor <= b);
  if (k < 0) k = bounds.length - 1;
  if (k > 0 && cursor <= bounds[k][0] && hasCode(bounds[k - 1])) k--; // in or just after the separator
  if (!hasCode(bounds[k])) {
    // blank/comment-only piece: take the nearest statement before, else after
    let j = k - 1;
    while (j >= 0 && !hasCode(bounds[j])) j--;
    if (j < 0) { j = k + 1; while (j < bounds.length && !hasCode(bounds[j])) j++; }
    if (j >= 0 && j < bounds.length) k = j;
  }
  const [a, b] = bounds[k];
  const raw = script.slice(a, b);
  const lead = raw.length - raw.trimStart().length;
  const text = raw.trim();
  return { text, start: a + lead, end: a + lead + text.length };
}

/** Transaction control, which an import leaves out because every batch is a transaction already. */
const TX = /^(BEGIN(\s+(TRAN|TRANSACTION|WORK|DEFERRED|IMMEDIATE|EXCLUSIVE|ISOLATION|READ)\b[\s\S]*)?|START\s+TRANSACTION\b[\s\S]*|(COMMIT|END|ROLLBACK)(\s+(TRAN|TRANSACTION|WORK)(\s+\w+)?)?)$/i;
/** Other dump boilerplate. MySQL: locks and saved session variables only work on the connection that set them. */
const BOILERPLATE: Partial<Record<Dialect['id'], RegExp>> = {
  bangdb: /^PRAGMA\b/i,
  sqlite: /^PRAGMA\s+foreign_keys\b/i,
  mysql: /^((UN)?LOCK\s+TABLES\b|(\/\*!\d*\s*)?SET\s+[^;]*@(OLD_|saved_))/i
};
const skipped = (s: string, d: Dialect) => TX.test(s) || !!BOILERPLATE[d.id]?.test(s);

export interface ScriptProgress { done: number; total: number; error?: string; failedSql?: string }

/**
 * Run a script (e.g. a dump) in chunks small enough for one request, each
 * chunk in its own transaction. Stops at the first failing chunk.
 * SQL Server's SET IDENTITY_INSERT … ON/OFF pairs stay in one chunk.
 */
export async function runScript(c: Connection, script: string, onProgress?: (p: ScriptProgress) => void, chunkBytes = 256 * 1024, shouldStop?: () => boolean): Promise<ScriptProgress> {
  const d = dialectOf(c);
  if (d.id === 'postgres' && /^COPY\s[^;]+\sFROM\s+stdin\b/im.test(script)) {
    return { done: 0, total: 0, error: t('This dump loads its rows with COPY … FROM stdin, which only psql can run. Create it with "pg_dump --inserts" instead.') };
  }
  // pg_dump brackets its output with these psql commands
  const text = d.id === 'postgres' ? script.replace(/^\\(un)?restrict .*$/gm, '') : script;
  const stmts = splitSql(text, d).filter((s) => !skipped(s, d));
  const p: ScriptProgress = { done: 0, total: stmts.length };
  let i = 0;
  while (i < stmts.length) {
    if (shouldStop?.()) break;
    const chunk: string[] = [];
    let size = 0;
    let identity = false;
    while (i < stmts.length && (chunk.length === 0 || identity || size + stmts[i].length < chunkBytes)) {
      if (/^SET\s+IDENTITY_INSERT\b[\s\S]*\bON\s*;?$/i.test(stmts[i])) identity = true;
      if (/^SET\s+IDENTITY_INSERT\b[\s\S]*\bOFF\s*;?$/i.test(stmts[i])) identity = false;
      size += stmts[i].length + 2;
      chunk.push(stmts[i++]);
    }
    const r = c.db ? await execStatements(c, chunk) : await goQuery(c, `BEGIN;\n${chunk.join(';\n')};\nCOMMIT;`, undefined, { mode: 'exec' }, { timeoutMs: LONG_TIMEOUT });
    if (!r.ok) {
      const at = (r.data as { statement?: number } | null)?.statement;
      p.error = errorText(r);
      p.failedSql = at !== undefined && chunk[at] ? chunk[at].slice(0, 500) : chunk.length === 1 ? chunk[0] : `${chunk[0].slice(0, 200)} … (batch of ${chunk.length} statements)`;
      onProgress?.({ ...p });
      return p;
    }
    p.done += chunk.length;
    onProgress?.({ ...p });
  }
  return p;
}

export type InsertMode = 'insert' | 'ignore' | 'replace';

/** Duplicate handling each dialect supports for bulk inserts. */
export const insertModes = (d: Dialect): InsertMode[] =>
  d.id === 'mssql' ? ['insert'] : d.id === 'postgres' ? ['insert', 'ignore'] : ['insert', 'ignore', 'replace'];

export function insertBatchSql(table: string, cols: string[], rows: unknown[][], mode: InsertMode = 'insert', d: Dialect = BANGDB): { sql: string; args: unknown[] } {
  if (!insertModes(d).includes(mode)) throw new Error(t('{db} does not support this duplicate handling mode', { db: d.label }));
  const verb = mode === 'insert' ? 'INSERT'
    : d.id === 'mysql' ? (mode === 'ignore' ? 'INSERT IGNORE' : 'REPLACE')
    : d.id === 'postgres' ? 'INSERT'
    : mode === 'ignore' ? 'INSERT OR IGNORE' : 'INSERT OR REPLACE';
  const tuple = `(${cols.map(() => '?').join(', ')})`;
  return {
    sql: `${verb} INTO ${d.qt(table)} (${cols.map(d.q).join(', ')}) VALUES ${rows.map(() => tuple).join(', ')}${d.id === 'postgres' && mode === 'ignore' ? ' ON CONFLICT DO NOTHING' : ''}`,
    args: rows.flatMap((r) => r.map(sqlValue))
  };
}

export interface BulkProgress { done: number; total: number; inserted: number; error?: string }

/** Insert documents with multi-row INSERTs, `batch` rows per request (each atomic). */
export async function bulkInsert(c: Connection, table: string, docs: Record<string, unknown>[], opts: { mode?: InsertMode; batch?: number; onProgress?: (p: BulkProgress) => void; shouldStop?: () => boolean } = {}): Promise<BulkProgress> {
  const d = dialectOf(c);
  const cols: string[] = [];
  docs.forEach((doc) => Object.keys(doc).forEach((k) => { if (!cols.includes(k)) cols.push(k); }));
  const p: BulkProgress = { done: 0, total: docs.length, inserted: 0 };
  if (!cols.length) return { ...p, error: t('No columns') };
  // SQL Server takes at most 1000 rows per VALUES
  const batch = Math.max(1, Math.min(opts.batch ?? 200, 1000, Math.floor((d.maxParams ?? Infinity) / cols.length)));
  for (let i = 0; i < docs.length; i += batch) {
    if (opts.shouldStop?.()) break;
    const part = docs.slice(i, i + batch);
    const { sql, args } = insertBatchSql(table, cols, part.map((doc) => cols.map((k) => (k in doc ? doc[k] : null))), opts.mode, d);
    const r = await goQuery(c, sql, args, { mode: 'exec' }, { timeoutMs: LONG_TIMEOUT });
    if (!r.ok) {
      p.error = `rows ${i + 1}–${i + part.length}: ${errorText(r)}`;
      opts.onProgress?.({ ...p });
      return p;
    }
    p.done += part.length;
    p.inserted += r.data.rows_affected ?? part.length;
    opts.onProgress?.({ ...p });
  }
  return p;
}

/**
 * Match the column names of an import to the table's (exactly, else ignoring
 * case): name in the file → column, computed columns, and names of no column.
 */
export function importColumns(keys: string[], columns: ColumnInfo[]): { target: Map<string, string>; computed: string[]; unknown: string[] } {
  const exact = new Map(columns.map((c) => [c.name, c]));
  const loose = new Map(columns.map((c) => [c.name.toLowerCase(), c]));
  const target = new Map<string, string>();
  const computed: string[] = [];
  const unknown: string[] = [];
  for (const k of keys) {
    const c = exact.get(k) ?? loose.get(k.toLowerCase());
    if (!c) unknown.push(k);
    else if (c.generated !== undefined) computed.push(k);
    else target.set(k, c.name);
  }
  return { target, computed, unknown };
}

const IDENT = '(?:"(?:[^"]|"")+"|\\[[^\\]]+\\]|`[^`]+`|[^\\s("`[]+)';
/** A table's CREATE TABLE / CREATE INDEX statements renamed for a copy (BangDB, SQLite). */
export function copyDdl(sql: string, to: string, d: Dialect): string[] {
  const table = new RegExp(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT}`, 'i');
  const index = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})\\s+ON\\s+${IDENT}`, 'i');
  return splitSql(sql, d).filter((s) => table.test(s) || index.test(s)).map((s) => s
    .replace(table, () => `CREATE TABLE ${d.qt(to)}`)
    .replace(index, (_m, u, name: string) => `CREATE ${u ? 'UNIQUE ' : ''}INDEX ${d.q(`${name.replace(/^["[`]|["\]`]$/g, '')}_${to}`)} ON ${d.qt(to)}`));
}

/** Error message of a failed answer ({"error","code"}). */
export function errorText(r: ApiResult): string {
  if (r.error) return r.error;
  const d = r.data as { error?: string; code?: string } | null;
  if (d && typeof d === 'object' && d.error) return t(d.error.replace(/^bangdb: /, '')); // the gateway's own messages have translations
  return `HTTP ${r.status} ${r.text.slice(0, 160)}`.trim();
}
