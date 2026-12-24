// Placeholder translation. The app writes `?`, `?N` or `:name` (as BangDB
// does); each driver wants its own style: PostgreSQL $1, SQL Server @p1,
// MySQL ? (positional only), SQLite accepts the app's forms natively.
import { commentEnd, quotedEnd, splitStatements } from './lex.mjs';

export { splitStatements };

const LEX = { pg: 'postgres', mssql: 'mssql', mysql: 'mysql' };

/**
 * Rewrite placeholders outside quotes and comments.
 * @param {string} sql
 * @param {unknown[] | Record<string, unknown> | undefined} args
 * @param {'pg' | 'mssql' | 'mysql'} style
 * @param {(v: unknown) => string} [literal] write the values into the SQL instead (MySQL)
 * @returns {{ sql: string, args: unknown[] }}
 */
export function bindParams(sql, args, style, literal) {
  if (args === undefined || args === null) return { sql, args: [] };
  const named = !Array.isArray(args);
  const out = [];
  let next = 0; // for bare `?`
  const slot = new Map(); // key -> output index (pg/mssql reuse a slot for ?N / :name)
  const place = (key, value) => {
    if (literal) return literal(value);
    // a parameter has a type even when it is NULL, and nvarchar does not convert to varbinary
    if (style === 'mssql' && (value === null || value === undefined)) return 'NULL';
    if (style !== 'mysql' && slot.has(key)) return mark(slot.get(key));
    out.push(value);
    if (style !== 'mysql') slot.set(key, out.length);
    return mark(out.length);
  };
  const mark = (n) => (style === 'pg' ? `$${n}` : style === 'mssql' ? `@p${n}` : '?');
  let s = '';
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i];
    const e = Math.max(quotedEnd(sql, i, LEX[style]), commentEnd(sql, i, LEX[style]));
    if (e > i) { s += sql.slice(i, e); i = e; continue; }
    if (ch === '?' && !named) {
      const m = /^\?(\d+)/.exec(sql.slice(i));
      if (m) { const n = Number(m[1]); s += place(`#${n}`, args[n - 1]); i += m[0].length; continue; }
      s += place(`#${next + 1}`, args[next]); next++; i++; continue;
    }
    if (ch === ':' && named && sql[i - 1] !== ':' && sql[i + 1] !== ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
      const m = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i));
      s += place(`:${m[1]}`, args[m[1]]); i += m[0].length; continue;
    }
    s += ch; i++;
  }
  return { sql: s, args: out };
}

/**
 * Statements that change the connection they run on (settings, current
 * database, an open transaction). Pooled connections are shared, so the
 * console must not hand such a connection back as if nothing had happened.
 */
const SESSION = {
  postgres: /^(SET(?!\s+LOCAL\b)|RESET|LISTEN|DISCARD|LOAD|BEGIN|START|SELECT\s+(pg_catalog\.)?set_config)\b/i,
  mysql: /^(\/\*!\d*\s*)?(SET(?!\s+(GLOBAL|PERSIST|PERSIST_ONLY|PASSWORD)\b)|USE|BEGIN|START|XA|LOCK|FLUSH|CALL|EXECUTE)\b/i
};
export const changesSession = (statement, d) => SESSION[d].test(statement);
/** The same for a T-SQL batch, whose statements need no semicolons between them. */
export const batchChangesSession = (sql) =>
  /\bBEGIN\s+TRAN|\bCOMMIT\b|\bROLLBACK\b|\bUSE\s+[\w[]|\bEXEC(UTE)?\b|\bSET\s+(\w+\s+(ON|OFF)\b|[\w, ]+\bON\b|IDENTITY_INSERT|TRANSACTION|LANGUAGE|DATEFORMAT|DATEFIRST|ROWCOUNT|TEXTSIZE|LOCK_TIMEOUT|DEADLOCK_PRIORITY|CONTEXT_INFO)/i.test(sql);

/** Does a single statement return rows (for mode "auto")? */
export function returnsRows(sql) {
  const w = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '').slice(0, 12).toUpperCase();
  return /^(SELECT|WITH|EXPLAIN|VALUES|SHOW|DESC|DESCRIBE|PRAGMA|TABLE)\b/.test(w);
}

/** JSON-safe value for a response: Buffers as {"blob"}, Dates as ISO text, big integers and NaN / Infinity as text. */
export function encodeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString().replace('T', ' ').replace(/\.000Z$/, 'Z');
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { blob: Buffer.from(v).toString('base64') };
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  return v;
}

/** Request argument → driver value: {"blob": base64} → Buffer. */
export function decodeArg(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.blob === 'string' && Object.keys(v).length === 1) return Buffer.from(v.blob, 'base64');
  return v;
}
