// SQL adapters. Each answers in the shape of BangDB's JSON HTTP API so the
// app's grid, structure and console pages work unchanged:
//   query  -> { columns, types, rows: [[...]], rows_affected, last_insert_id, truncated, notice? }
//   tables -> [{ name, kind, columns, indexes, primaryKey, sql, rowid? }]
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { batchChangesSession, bindParams, changesSession, decodeArg, encodeValue, returnsRows, splitStatements } from './params.mjs';
import { splitBatches } from './lex.mjs';

const encodeRow = (r) => r.map(encodeValue);

/** Storage class of a native column type, for the app's typed editors. */
export function affinityOf(decl) {
  const d = String(decl ?? '').toLowerCase();
  if (!d) return 'ANY';
  if (/bool|^bit$/.test(d)) return 'INTEGER';
  if (/int|serial/.test(d)) return 'INTEGER';
  if (/real|floa|doub|numeric|decimal|money/.test(d)) return 'REAL';
  if (/blob|bytea|binary|image/.test(d)) return 'BLOB';
  return 'TEXT';
}

/** Answer with rows. Adapters keep at most limit + 1 of them, so a big table never has to fit in memory. */
const finish = (columns, types, rows, limit, extra = {}) => {
  const truncated = rows.length > limit;
  return { columns, types, rows: (truncated ? rows.slice(0, limit) : rows).map(encodeRow), rows_affected: 0, last_insert_id: 0, truncated, ...extra };
};
const done = (rows_affected, last_insert_id = 0) => ({ columns: [], types: [], rows: [], rows_affected, last_insert_id, truncated: false });

// Connections are shared by every page (and every user of this gateway), so
// what one console run leaves behind on its connection ends with that run.
const ROLLED_BACK = 'A transaction was still open at the end of this run, so it was rolled back. Send BEGIN … COMMIT in one run to keep the changes.';
const SESSION_ENDS = 'Session settings last for one run only. Put them in the same run as the statements that need them.';
const withNotice = (r, notice) => (notice ? { ...r, notice: r.notice ? `${r.notice}\n${notice}` : notice } : r);

const rowChanged = () => Object.assign(new Error('The row no longer exists or was changed by someone else. Nothing was saved. Reload and try again.'), { status: 409, code: 'row_changed' });

/** Run a batch's statements in order; one marked `mustAffect` that matches no row fails, and with it the batch. */
async function runAll(statements, one) {
  const results = [];
  for (let i = 0; i < statements.length; i++) {
    try {
      const r = await one(statements[i]);
      if (statements[i].mustAffect && !r.rows_affected) throw rowChanged();
      results.push(r);
    } catch (e) { e.statement = statements[i].first ?? i; throw e; }
  }
  return results;
}

/** Point a connection string at another database. */
function uriWithDatabase(uri, database) {
  if (!database) return uri;
  try { const u = new URL(uri); u.pathname = `/${encodeURIComponent(database)}`; return u.href; } catch { return uri; }
}

/** Group flat catalog rows into table objects keyed by (schema, table). */
function tableMap(defaultSchema) {
  const m = new Map();
  const qualify = (schema, name) => (!schema || schema === defaultSchema ? name : `${schema}.${name}`);
  return {
    get(schema, name, kind = 'table') {
      const k = qualify(schema, name);
      if (!m.has(k)) m.set(k, { name: k, schema, base: name, kind, columns: [], indexes: [], primaryKey: [], constraints: [] });
      return m.get(k);
    },
    has: (schema, name) => m.has(qualify(schema, name)),
    list: () => [...m.values()],
    qualify
  };
}

const strip = (t) => { const { schema, base, constraints, ...rest } = t; return rest; };

// ============================================================ PostgreSQL

export async function postgres(conn) {
  const pg = (await import('pg')).default;
  // Values travel as PostgreSQL writes them, so arrays, JSON, dates, numeric
  // and so on go back in unchanged. Only what JSON holds exactly is converted.
  const number = (v) => { const n = Number(v); return Number.isFinite(n) && (Number.isSafeInteger(n) || !Number.isInteger(n)) ? n : v; };
  const parsers = { 16: (v) => v === 't', 17: pg.types.getTypeParser(17), 20: number, 21: number, 23: number, 26: number, 700: number, 701: number };
  const types = { getTypeParser: (oid) => parsers[oid] ?? ((v) => v) };
  const typeName = Object.fromEntries(Object.entries(pg.types.builtins).map(([k, v]) => [v, k.toLowerCase()]));
  const pool = new pg.Pool(conn.uri ? { connectionString: uriWithDatabase(conn.uri, conn.database), max: 4, connectionTimeoutMillis: 8000 } : {
    host: conn.host || '127.0.0.1', port: Number(conn.port) || 5432, user: conn.user, password: conn.password,
    database: conn.database || 'postgres', ssl: tls(conn), max: 4, connectionTimeoutMillis: 8000
  });
  pool.on('error', () => {});

  /** Run on one client; answers with the result of every statement in the text. */
  const run = (client, text, values, limit) => new Promise((resolve, reject) => {
    const q = new pg.Query({ text, values, types, rowMode: 'array' });
    q.on('row', (row, result) => { if (result.rows.length <= limit) result.rows.push(row); });
    q.on('end', (r) => resolve([].concat(r)));
    q.on('error', reject);
    client.query(q);
  });
  const toResult = (r, limit) => (r.fields?.length
    ? finish(r.fields.map((f) => f.name), r.fields.map((f) => typeName[f.dataTypeID] ?? String(f.dataTypeID)), r.rows, limit, { rows_affected: r.command === 'SELECT' ? 0 : r.rowCount ?? 0 })
    : done(r.rowCount ?? 0));
  const bound = (client, s, limit = 1000) => {
    const b = bindParams(s.sql, s.args, 'pg');
    return run(client, b.sql, b.args.map(decodeArg), limit);
  };

  async function query(sql, args, { limit, signal }) {
    const stmts = splitStatements(sql, 'postgres');
    const session = stmts.some((s) => changesSession(s, 'postgres'));
    const client = await pool.connect();
    const cancel = () => { pool.query('SELECT pg_cancel_backend($1)', [client.processID]).catch(() => {}); };
    let out, open = false;
    try {
      signal?.addEventListener('abort', cancel, { once: true });
      const res = stmts.length > 1 && !hasArgs(args) ? await run(client, sql, undefined, limit) : await bound(client, { sql, args }, limit);
      const last = [...res].reverse().find((r) => r.fields?.length) ?? res[res.length - 1];
      out = { ...toResult(last, limit), rows_affected: res.reduce((n, r) => n + (r.command === 'SELECT' ? 0 : r.rowCount ?? 0), 0) };
    } finally {
      signal?.removeEventListener('abort', cancel);
      open = client.getTransactionStatus() !== 'I';
      if (open) await client.query('ROLLBACK').catch(() => {});
      client.release(session || !!signal?.aborted); // a cancel request still on its way must not hit someone else's query
    }
    return withNotice(out, open ? ROLLED_BACK : session && stmts.every((s) => /^SET\b/i.test(s)) ? SESSION_ENDS : '');
  }

  async function batch(statements) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const results = await runAll(statements, async (s) => { const r = await bound(client, s); return toResult(r[r.length - 1], 1000); });
      await client.query('COMMIT');
      return results;
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(statements.some((s) => changesSession(s.sql.trim(), 'postgres'))); }
  }

  const SYS = `NOT IN ('pg_catalog','information_schema') AND n NOT LIKE 'pg_toast%' AND n NOT LIKE 'pg_temp%'`;
  async function tables(only) {
    const filter = only ? ` AND (CASE WHEN s = 'public' THEN t ELSE s || '.' || t END) = $1` : '';
    const args = only ? [only] : [];
    const tm = tableMap('public');
    const list = await pool.query(`SELECT * FROM (SELECT table_schema s, table_name t, table_type k, table_schema n FROM information_schema.tables) x WHERE n ${SYS}${filter} ORDER BY s, t`, args);
    for (const r of list.rows) tm.get(r.s, r.t, r.k === 'VIEW' ? 'view' : 'table');
    const cols = await pool.query(`SELECT * FROM (SELECT table_schema s, table_name t, table_schema n, column_name c, data_type dt, udt_name u, character_maximum_length len,
        numeric_precision p, numeric_scale sc, is_nullable nul, column_default d, is_identity ident, generation_expression gen, ordinal_position o FROM information_schema.columns) x WHERE n ${SYS}${filter} ORDER BY s, t, o`, args);
    for (const r of cols.rows) {
      if (!tm.has(r.s, r.t)) continue;
      const serial = /^nextval\(/i.test(r.d ?? '');
      const decl = pgDecl(r);
      tm.get(r.s, r.t).columns.push({ name: r.c, type: affinityOf(decl), decl: serial ? (decl === 'bigint' ? 'bigserial' : 'serial') : decl,
        notNull: r.nul === 'NO', autoinc: serial || r.ident === 'YES', identity: r.ident === 'YES', default: serial ? undefined : r.d ?? undefined, ...(r.gen ? { generated: `(${r.gen}) STORED` } : {}) });
    }
    const cons = await pool.query(`SELECT * FROM (SELECT n.nspname s, cl.relname t, n.nspname n, con.conname name, con.contype ty, pg_get_constraintdef(con.oid) def,
        ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(i,o) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.i ORDER BY k.o) cols
        FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace) x WHERE n ${SYS}${filter}`, args);
    for (const r of cons.rows) {
      if (!tm.has(r.s, r.t)) continue;
      const t = tm.get(r.s, r.t);
      t.constraints.push(`CONSTRAINT ${pgq(r.name)} ${r.def}`);
      if (r.ty === 'p') { t.primaryKey = r.cols; r.cols.forEach((c) => { const col = t.columns.find((x) => x.name === c); if (col) col.pk = true; }); }
      if (r.ty === 'u' && r.cols.length === 1) { const col = t.columns.find((x) => x.name === r.cols[0]); if (col) col.unique = true; }
    }
    const idx = await pool.query(`SELECT * FROM (SELECT n.nspname s, t.relname t, n.nspname n, i.relname name, ix.indisunique uq, pg_get_indexdef(ix.indexrelid) def,
        ARRAY(SELECT a.attname::text FROM unnest(ix.indkey) WITH ORDINALITY k(i,o) JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.i ORDER BY k.o) cols,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = ix.indexrelid AND c.conrelid = t.oid) con
        FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace) x WHERE n ${SYS}${filter} ORDER BY s, t, name`, args);
    const idxDefs = new Map();
    for (const r of idx.rows) {
      if (!tm.has(r.s, r.t)) continue;
      const t = tm.get(r.s, r.t);
      t.indexes.push({ name: r.s === 'public' ? r.name : `${r.s}.${r.name}`, table: t.name, columns: r.cols, unique: r.uq, auto: r.con });
      if (!r.con) idxDefs.set(t.name, [...(idxDefs.get(t.name) ?? []), `${r.def};`]);
    }
    const views = await pool.query(`SELECT * FROM (SELECT schemaname s, viewname t, schemaname n, definition d FROM pg_views) x WHERE n ${SYS}${filter}`, args);
    for (const r of views.rows) if (tm.has(r.s, r.t)) tm.get(r.s, r.t).sql = `CREATE VIEW ${pgName(r.s, r.t)} AS\n${r.d.trim()}`;
    for (const t of tm.list()) {
      if (t.kind !== 'table') continue;
      t.rowid = 'ctid';
      const defs = t.columns.map((c) => `${pgq(c.name)} ${c.decl}${c.identity ? ' GENERATED BY DEFAULT AS IDENTITY' : ''}${c.generated ? ` GENERATED ALWAYS AS ${c.generated}` : ''}${c.notNull && !/serial/.test(c.decl) ? ' NOT NULL' : ''}${c.default ? ` DEFAULT ${c.default}` : ''}`);
      t.sql = [`CREATE TABLE ${pgName(t.schema, t.base)} (\n  ${[...defs, ...t.constraints].join(',\n  ')}\n);`, ...(idxDefs.get(t.name) ?? [])].join('\n');
      t.columns.forEach((c) => delete c.identity);
    }
    return tm.list().map(strip);
  }

  return {
    dialect: 'postgres', query, batch, tables, close: () => pool.end(),
    async databases() {
      const r = await pool.query(`SELECT datname AS name, pg_database_size(datname) AS size FROM pg_database WHERE NOT datistemplate ORDER BY 1`);
      return r.rows.map((x) => ({ name: x.name, size: Number(x.size) }));
    },
    async stats() {
      const r = await pool.query(`SELECT version() AS version, current_database() AS database, pg_database_size(current_database()) AS size,
        (now() - pg_postmaster_start_time())::text AS uptime, (SELECT count(*) FROM pg_stat_activity) AS connections,
        s.xact_commit, s.xact_rollback, s.blks_read, s.blks_hit, s.tup_inserted, s.tup_updated, s.tup_deleted, s.deadlocks
        FROM pg_stat_database s WHERE s.datname = current_database()`);
      return r.rows[0];
    }
  };
}

const pgq = (s) => `"${String(s).replace(/"/g, '""')}"`;
const pgName = (schema, name) => (schema && schema !== 'public' ? `${pgq(schema)}.${pgq(name)}` : pgq(name));
function pgDecl(r) {
  const dt = r.dt;
  if (dt === 'character varying') return r.len ? `varchar(${r.len})` : 'varchar';
  if (dt === 'character') return `char(${r.len ?? 1})`;
  if (dt === 'numeric') return r.p ? `numeric(${r.p},${r.sc ?? 0})` : 'numeric';
  if (dt === 'timestamp without time zone') return 'timestamp';
  if (dt === 'timestamp with time zone') return 'timestamptz';
  if (dt === 'time without time zone') return 'time';
  if (dt === 'time with time zone') return 'timetz';
  if (dt === 'ARRAY') return `${String(r.u).replace(/^_/, '')}[]`;
  if (dt === 'USER-DEFINED') return r.u;
  return dt;
}

/** TLS options: verified by default; `sslInsecure` accepts self-signed certificates. */
const tls = (conn) => (conn.ssl ? { rejectUnauthorized: !conn.sslInsecure } : undefined);

const hasArgs = (a) => a && (Array.isArray(a) ? a.length > 0 : Object.keys(a).length > 0);

// ============================================================ MySQL / MariaDB

export async function mysql(conn) {
  const my = (await import('mysql2/promise')).default;
  const { Types, escape } = (await import('mysql2')).default;
  const typeName = Object.fromEntries(Object.entries(Types).map(([k, v]) => [v, k.toLowerCase()]));
  const opts = { multipleStatements: true, dateStrings: true, jsonStrings: true, supportBigNumbers: true, connectionLimit: 4, connectTimeout: 8000, charset: 'utf8mb4' };
  const pool = conn.uri ? my.createPool({ uri: conn.uri, ...(conn.database ? { database: conn.database } : {}), ...opts }) : my.createPool({
    host: conn.host || '127.0.0.1', port: Number(conn.port) || 3306, user: conn.user, password: conn.password,
    database: conn.database || undefined, ssl: tls(conn), ...opts
  });

  const bit = (v) => (Buffer.isBuffer(v) ? BigInt(`0x${v.toString('hex') || '0'}`) : v);
  /** Run on one connection; the answer has the rows of the last SELECT and the affected rows of all statements. */
  const run = (c, { sql, args }, limit = 1000) => new Promise((resolve, reject) => {
    let set = null, affected = 0, insertId = 0;
    const text = bindParams(sql, args, 'mysql', (v) => escape(decodeArg(v), true)).sql;
    c.connection.query({ sql: text, rowsAsArray: true })
      .on('fields', (fields) => { if (fields) set = { fields, rows: [] }; })
      .on('result', (r) => {
        if (Array.isArray(r)) { if (set.rows.length <= limit) set.rows.push(r); }
        else { affected += r?.affectedRows ?? 0; insertId = r?.insertId || insertId; }
      })
      .on('error', reject)
      .on('end', () => {
        if (!set) return resolve(done(affected, Number(insertId)));
        set.fields.forEach((f, i) => { if (f.columnType === Types.BIT) for (const r of set.rows) r[i] = bit(r[i]); });
        resolve(finish(set.fields.map((f) => f.name), set.fields.map((f) => typeName[f.columnType] ?? ''), set.rows, limit, { rows_affected: affected }));
      });
  });

  async function query(sql, args, { limit, signal }) {
    const stmts = splitStatements(sql, 'mysql');
    const session = stmts.some((s) => changesSession(s, 'mysql'));
    const c = await pool.getConnection();
    const cancel = () => { pool.query(`KILL QUERY ${Number(c.threadId ?? c.connection.threadId)}`).catch(() => {}); };
    let out, open = false;
    try {
      signal?.addEventListener('abort', cancel, { once: true });
      out = await run(c, { sql, args }, limit);
      // SERVER_STATUS_IN_TRANS of an empty statement's answer
      if (session) { const [ok] = await c.query('DO 0'); open = !!(ok.serverStatus & 1); }
    } finally {
      signal?.removeEventListener('abort', cancel);
      // closing it rolls back what is still open, and a KILL still on its way hits nobody else
      if (session || signal?.aborted) c.destroy(); else c.release();
    }
    return withNotice(out, open ? ROLLED_BACK : session && stmts.every((s) => /^(SET|USE)\b/i.test(s)) ? SESSION_ENDS : '');
  }

  /**
   * COLUMN_DEFAULT as SQL. MariaDB (10.2.7+) reports it that way; MySQL gives
   * the bare text of a string and marks expressions with DEFAULT_GENERATED.
   */
  const defaultOf = (r, quoted) => {
    if (r.d === null || (quoted && r.d === 'NULL')) return undefined;
    if (quoted || /^CURRENT_TIMESTAMP(\(\d*\))?$/i.test(r.d) || /^b'[01]*'$/.test(r.d)) return r.d;
    if (/DEFAULT_GENERATED/i.test(r.x)) return `(${r.d})`;
    return /^(tiny|small|medium|big)?int|^(decimal|float|double|year)/i.test(r.ty) ? r.d : escape(r.d);
  };

  async function tables(only) {
    const db = (await pool.query('SELECT DATABASE() AS d'))[0][0].d;
    if (!db) return [];
    const tm = tableMap(db);
    const f = only ? ' AND TABLE_NAME = ?' : '';
    const a = only ? [db, only] : [db];
    const version = (await pool.query('SELECT VERSION() AS v'))[0][0].v;
    const [, major, minor, patch] = /^(?:5\.5\.5-)?(\d+)\.(\d+)\.(\d+)/.exec(version) ?? [];
    const maria = /mariadb/i.test(version), v = major * 1e4 + minor * 100 + +patch;
    const quoted = maria && v >= 100207;
    const [list] = await pool.query(`SELECT TABLE_NAME t, TABLE_TYPE k, TABLE_COLLATION coll FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?${f} ORDER BY TABLE_NAME`, a);
    const collation = new Map(list.map((r) => [r.t, r.coll]));
    for (const r of list) tm.get(db, r.t, r.k === 'VIEW' ? 'view' : 'table');
    const [cols] = await pool.query(`SELECT TABLE_NAME t, COLUMN_NAME c, COLUMN_TYPE ty, IS_NULLABLE nul, COLUMN_KEY k, COLUMN_DEFAULT d, EXTRA x,
      COLLATION_NAME coll, COLUMN_COMMENT cm, ${v >= (maria ? 100205 : 50706) ? 'GENERATION_EXPRESSION' : "''"} gen
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?${f} ORDER BY TABLE_NAME, ORDINAL_POSITION`, a);
    for (const r of cols) {
      if (!tm.has(db, r.t)) continue;
      const onUpdate = /on update (\S+)/i.exec(r.x)?.[1];
      const stored = /(VIRTUAL|STORED|PERSISTENT) GENERATED|^(VIRTUAL|STORED|PERSISTENT)$/i.exec(r.x);
      tm.get(db, r.t).columns.push({ name: r.c, type: /^(tinyint|bit)\(1\)$/.test(r.ty) ? 'INTEGER' : affinityOf(r.ty), decl: r.ty === 'tinyint(1)' ? 'boolean' : r.ty,
        notNull: r.nul === 'NO', pk: r.k === 'PRI', unique: r.k === 'UNI', autoinc: /auto_increment/i.test(r.x), default: stored ? undefined : defaultOf(r, quoted),
        // what MODIFY COLUMN has to repeat to keep
        ...(r.coll && r.coll !== collation.get(r.t) ? { collate: r.coll } : {}), ...(onUpdate ? { onUpdate } : {}), ...(r.cm ? { comment: r.cm } : {}),
        ...(stored && r.gen ? { generated: `(${r.gen}) ${/VIRTUAL/i.test(r.x) ? 'VIRTUAL' : 'STORED'}` } : {}) });
    }
    const [idx] = await pool.query(`SELECT TABLE_NAME t, INDEX_NAME i, NON_UNIQUE nu, COLUMN_NAME c FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ?${f} ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, a);
    for (const r of idx) {
      if (!tm.has(db, r.t)) continue;
      const t = tm.get(db, r.t);
      let i = t.indexes.find((x) => x.name === r.i);
      if (!i) { i = { name: r.i, table: t.name, columns: [], unique: !Number(r.nu), auto: r.i === 'PRIMARY' }; t.indexes.push(i); }
      i.columns.push(r.c);
      if (r.i === 'PRIMARY') t.primaryKey.push(r.c);
    }
    await Promise.all(tm.list().map(async (t) => {
      try {
        const [[row]] = await pool.query(t.kind === 'view' ? `SHOW CREATE VIEW \`${t.base.replace(/`/g, '``')}\`` : `SHOW CREATE TABLE \`${t.base.replace(/`/g, '``')}\``);
        t.sql = `${row['Create View'] ?? row['Create Table']};`;
      } catch { t.sql = ''; }
    }));
    return tm.list().map(strip);
  }

  return {
    dialect: 'mysql', tables, query, close: () => pool.end(),
    async batch(statements) {
      const c = await pool.getConnection();
      const session = statements.some((s) => changesSession(s.sql.trim(), 'mysql'));
      try {
        await c.beginTransaction();
        const results = await runAll(statements, (s) => run(c, s));
        await c.commit();
        return results;
      } catch (e) { await c.rollback().catch(() => {}); throw e; } finally { if (session) c.destroy(); else c.release(); }
    },
    async databases() {
      const [rows] = await pool.query(`SELECT s.SCHEMA_NAME name, COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) size FROM information_schema.SCHEMATA s
        LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME GROUP BY s.SCHEMA_NAME ORDER BY 1`);
      return rows.map((r) => ({ name: r.name, size: Number(r.size), system: ['mysql', 'sys', 'information_schema', 'performance_schema'].includes(r.name) }));
    },
    async stats() {
      const [[v]] = await pool.query('SELECT VERSION() AS version, DATABASE() AS `database`');
      const [st] = await pool.query(`SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Questions','Slow_queries','Com_commit','Com_rollback','Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads','Bytes_received','Bytes_sent')`);
      return { ...v, ...Object.fromEntries(st.map((r) => [r.Variable_name, Number(r.Value)])) };
    }
  };
}

// ============================================================ SQL Server

const REQUEST_TIMEOUT = 15 * 60 * 1000;
const MS_ROUNDED = 'Decimal values with more than 15 digits are rounded by the SQL Server driver. CAST them to varchar to see every digit.';

// The driver returns JS Dates holding the stored wall-clock time as UTC, plus
// the digits below a millisecond. Write them as SQL Server does: only
// datetimeoffset has a zone (the driver converts it to UTC).
const fraction = (d, scale) => {
  const f = (String(d.getUTCMilliseconds()).padStart(3, '0') + String(Math.round((d.nanosecondsDelta ?? 0) * 1e7)).padStart(4, '0')).slice(0, scale ?? 7);
  return /[1-9]/.test(f) ? `.${f}` : '';
};
const msDate = (d) => d.toISOString().slice(0, 10);
const msTime = (d, scale) => d.toISOString().slice(11, 19) + fraction(d, scale);
const MS_TIME = {
  date: msDate, time: msTime,
  datetime: (d) => `${msDate(d)} ${msTime(d, 3)}`, smalldatetime: (d) => `${msDate(d)} ${msTime(d, 0)}`,
  datetime2: (d, scale) => `${msDate(d)} ${msTime(d, scale)}`, datetimeoffset: (d, scale) => `${msDate(d)} ${msTime(d, scale)} +00:00`
};

export async function mssql(conn) {
  const sql = (await import('mssql')).default;
  const cfg = conn.uri ? sql.ConnectionPool.parseConnectionString(conn.uri) : {
    server: conn.host || '127.0.0.1', port: Number(conn.port) || 1433, user: conn.user, password: conn.password,
    options: { encrypt: !!conn.ssl, trustServerCertificate: !!conn.sslInsecure || !conn.ssl }, connectionTimeout: 8000
  };
  if (conn.database) cfg.database = conn.database;
  // the browser gives up (and cancels the request) before this
  cfg.requestTimeout = REQUEST_TIMEOUT;
  const open = async (size) => {
    const p = await new sql.ConnectionPool({ ...cfg, pool: { ...cfg.pool, max: size } }).connect();
    p.on('error', () => {});
    return p;
  };
  const pool = await open(4);

  /** `how` is 'query' (sp_executesql, takes parameters) or 'batch' (plain, so that BEGIN TRAN and SET reach the session). */
  const run = (req, { sql: text, args }, limit = 1000, { how = 'query', signal } = {}) => new Promise((resolve, reject) => {
    const b = bindParams(text, args, 'mssql');
    b.args.forEach((v, i) => req.input(`p${i + 1}`, decodeArg(v)));
    req.arrayRowMode = true;
    req.stream = true;
    let set = null, affected;
    const errors = [];
    const cancel = () => req.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    req.on('recordset', (cols) => { set = { cols, rows: [] }; });
    req.on('row', (r) => { if (set.rows.length <= limit) set.rows.push(r); });
    req.on('rowsaffected', (n) => { affected = (affected ?? 0) + n; });
    req.on('error', (e) => errors.push(e));
    req.on('done', () => {
      signal?.removeEventListener('abort', cancel);
      if (errors.length) {
        // one failure can report several errors; the first says why
        errors[0].message = [...new Set(errors.map((e) => e.message))].join('\n');
        return reject(errors[0]);
      }
      // SET NOCOUNT ON: the number is unknown, which is not the same as 0
      if (!set) return resolve({ ...done(affected ?? 0), ...(affected === undefined ? { uncounted: true } : {}) });
      let rounded = false;
      set.cols.forEach((c, j) => {
        const type = c.type?.declaration;
        const text = MS_TIME[type];
        if (text) for (const r of set.rows) if (r[j] instanceof Date) r[j] = text(r[j], c.scale);
        // the driver reads decimals as floating point numbers
        const unit = /^(small)?money$/.test(type) ? 4 : /^(decimal|numeric)$/.test(type) ? c.scale : -1;
        if (unit >= 0) rounded ||= set.rows.some((r) => Math.abs(r[j]) * 10 ** unit > Number.MAX_SAFE_INTEGER);
      });
      resolve(withNotice(finish(set.cols.map((c) => c.name), set.cols.map((c) => c.type?.declaration ?? ''), set.rows, limit, { rows_affected: affected && /^\s*(SELECT|WITH)\b/i.test(text) ? 0 : affected ?? 0 }), rounded ? MS_ROUNDED : ''));
    });
    req[how](b.sql);
  });

  const counted = ({ uncounted, ...r }) => r;

  async function query(text, args, { limit, signal }) {
    const batches = splitBatches(text);
    if (batches.length <= 1 && !batchChangesSession(splitStatements(text, 'mssql').join(';\n').replace(/'(?:[^']|'')*'/g, "''"))) return counted(await run(pool.request(), { sql: text, args }, limit, { signal }));
    // on a connection of its own, closed (and rolled back) afterwards
    const own = await open(1);
    try {
      const how = hasArgs(args) ? 'query' : 'batch';
      let out, last, affected = 0;
      for (const b of batches) { last = await run(own.request(), { sql: b, args }, limit, { how, signal }); affected += last.rows_affected; if (last.columns.length) out = last; }
      const left = (await own.request().query('SELECT @@TRANCOUNT AS n')).recordset[0].n;
      return withNotice({ ...counted(out ?? last), rows_affected: affected }, left ? ROLLED_BACK : batches.every((b) => /^(SET|USE)\b[^;\n]*;?$/i.test(b)) ? SESSION_ENDS : '');
    } finally { own.close().catch(() => {}); }
  }

  async function tables(only) {
    const tm = tableMap('dbo');
    const req = () => { const r = pool.request(); if (only) r.input('only', only); return r; };
    const f = only ? ` AND (CASE WHEN s.name = 'dbo' THEN o.name ELSE s.name + '.' + o.name END) = @only` : '';
    const list = await req().query(`SELECT s.name sch, o.name tbl, o.type ty FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
      WHERE o.type IN ('U','V') AND o.is_ms_shipped = 0${f} ORDER BY s.name, o.name`);
    for (const r of list.recordset) tm.get(r.sch, r.tbl, r.ty.trim() === 'V' ? 'view' : 'table');
    const cols = await req().query(`SELECT s.name sch, o.name tbl, c.name col, ty.name typ, c.max_length len, c.precision p, c.scale sc, c.is_nullable nul, c.is_identity ident, dc.definition dflt, cc.definition comp, cc.is_persisted pers
      FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.types ty ON ty.user_type_id = c.user_type_id LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
      LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
      WHERE o.type IN ('U','V') AND o.is_ms_shipped = 0${f} ORDER BY s.name, o.name, c.column_id`);
    for (const r of cols.recordset) {
      if (!tm.has(r.sch, r.tbl)) continue;
      const decl = msDecl(r);
      tm.get(r.sch, r.tbl).columns.push({ name: r.col, type: affinityOf(decl), decl, notNull: !r.nul, autoinc: r.ident, default: r.dflt ? unparen(r.dflt) : undefined,
        // rowversion values are the server's too
        ...(r.comp ? { generated: `${r.comp}${r.pers ? ' PERSISTED' : ''}` } : r.typ === 'timestamp' ? { generated: '' } : {}) });
    }
    const idx = await req().query(`SELECT s.name sch, o.name tbl, i.name idx, i.is_unique uq, i.is_primary_key pk, i.is_unique_constraint uc, i.type_desc kind, c.name col
      FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE o.type = 'U' AND o.is_ms_shipped = 0 AND i.name IS NOT NULL AND ic.is_included_column = 0${f} ORDER BY s.name, o.name, i.name, ic.key_ordinal`);
    for (const r of idx.recordset) {
      if (!tm.has(r.sch, r.tbl)) continue;
      const t = tm.get(r.sch, r.tbl);
      let i = t.indexes.find((x) => x.name === r.idx);
      if (!i) { i = { name: r.idx, table: t.name, columns: [], unique: r.uq, auto: r.pk || r.uc, pk: r.pk, uc: r.uc, kind: r.kind }; t.indexes.push(i); }
      i.columns.push(r.col);
      if (r.pk) { t.primaryKey.push(r.col); const c = t.columns.find((x) => x.name === r.col); if (c) c.pk = true; }
    }
    for (const t of tm.list()) for (const i of t.indexes) if (i.uc && i.columns.length === 1) { const c = t.columns.find((x) => x.name === i.columns[0]); if (c) c.unique = true; }
    const fks = await req().query(`SELECT s.name sch, o.name tbl, fk.name fk, pc.name col, rs.name rsch, ro.name rtbl, rc.name rcol, fk.delete_referential_action_desc od
      FROM sys.foreign_keys fk JOIN sys.objects o ON o.object_id = fk.parent_object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.foreign_key_columns fc ON fc.constraint_object_id = fk.object_id JOIN sys.columns pc ON pc.object_id = fc.parent_object_id AND pc.column_id = fc.parent_column_id
      JOIN sys.objects ro ON ro.object_id = fk.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = ro.schema_id JOIN sys.columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
      WHERE 1 = 1${f} ORDER BY fk.name, fc.constraint_column_id`);
    const fkm = new Map();
    for (const r of fks.recordset) {
      if (!tm.has(r.sch, r.tbl)) continue;
      const k = `${r.sch}.${r.tbl}.${r.fk}`;
      if (!fkm.has(k)) fkm.set(k, { t: tm.get(r.sch, r.tbl), name: r.fk, cols: [], ref: msName(r.rsch, r.rtbl), rcols: [], od: r.od });
      fkm.get(k).cols.push(r.col); fkm.get(k).rcols.push(r.rcol);
    }
    for (const x of fkm.values()) x.t.constraints.push(`CONSTRAINT ${msq(x.name)} FOREIGN KEY (${x.cols.map(msq).join(', ')}) REFERENCES ${x.ref} (${x.rcols.map(msq).join(', ')})${x.od && x.od !== 'NO_ACTION' ? ` ON DELETE ${x.od.replace('_', ' ')}` : ''}`);
    const chk = await req().query(`SELECT s.name sch, o.name tbl, cc.name nm, cc.definition def FROM sys.check_constraints cc JOIN sys.objects o ON o.object_id = cc.parent_object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE 1 = 1${f}`);
    for (const r of chk.recordset) if (tm.has(r.sch, r.tbl)) tm.get(r.sch, r.tbl).constraints.push(`CONSTRAINT ${msq(r.nm)} CHECK ${r.def}`);
    const views = await req().query(`SELECT s.name sch, o.name tbl, m.definition def FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE o.type = 'V'${f}`);
    for (const r of views.recordset) if (tm.has(r.sch, r.tbl)) tm.get(r.sch, r.tbl).sql = `${r.def.trim()};`;
    for (const t of tm.list()) {
      if (t.kind !== 'table') continue;
      const defs = t.columns.map((c) => (c.generated ? `${msq(c.name)} AS ${c.generated}` : `${msq(c.name)} ${c.decl}${c.autoinc ? ' IDENTITY(1,1)' : ''}${c.notNull ? ' NOT NULL' : ' NULL'}${c.default ? ` DEFAULT ${c.default}` : ''}`));
      const keys = t.indexes.filter((i) => i.auto).map((i) => `CONSTRAINT ${msq(i.name)} ${i.pk ? 'PRIMARY KEY' : 'UNIQUE'} (${i.columns.map(msq).join(', ')})`);
      const other = t.indexes.filter((i) => !i.auto).map((i) => `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${msq(i.name)} ON ${msName(t.schema, t.base)} (${i.columns.map(msq).join(', ')});`);
      t.sql = [`CREATE TABLE ${msName(t.schema, t.base)} (\n  ${[...defs, ...keys, ...t.constraints].join(',\n  ')}\n);`, ...other].join('\n');
      t.indexes.forEach((i) => { delete i.pk; delete i.uc; delete i.kind; });
    }
    return tm.list().map(strip);
  }

  return {
    dialect: 'mssql', tables, query, close: () => pool.close(),
    async batch(statements) {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const results = await runAll(identityGroups(statements), async (s) => {
          const { uncounted, ...r } = await run(new sql.Request(tx), s);
          return uncounted && s.mustAffect ? { ...r, rows_affected: 1 } : r;
        });
        await tx.commit();
        return results;
      } catch (e) { await tx.rollback().catch(() => {}); throw e; }
    },
    async databases() {
      const r = await pool.request().query(`SELECT d.name, d.database_id id, CAST(SUM(CAST(f.size AS bigint)) * 8192 AS bigint) size
        FROM sys.databases d LEFT JOIN sys.master_files f ON f.database_id = d.database_id GROUP BY d.name, d.database_id ORDER BY d.name`);
      return r.recordset.map((x) => ({ name: x.name, size: Number(x.size ?? 0), system: x.id <= 4 }));
    },
    async stats() {
      const r = await pool.request().query(`SELECT @@VERSION AS version, DB_NAME() AS [database],
        (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS connections,
        (SELECT sqlserver_start_time FROM sys.dm_os_sys_info) AS started,
        (SELECT CAST(SUM(CAST(size AS bigint)) * 8192 AS bigint) FROM sys.database_files) AS size`).catch(() => pool.request().query('SELECT @@VERSION AS version, DB_NAME() AS [database]'));
      const row = r.recordset[0];
      return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, encodeValue(v)]));
    }
  };
}

/**
 * Requests run through sp_executesql, so a SET IDENTITY_INSERT … ON would end
 * with its own request. Join each ON … OFF block (parameter-free, as dumps
 * write it) into one T-SQL batch so the setting covers its INSERTs.
 */
export function identityGroups(statements) {
  const out = [];
  for (let i = 0; i < statements.length; i++) {
    const s = statements[i];
    if (/^SET\s+IDENTITY_INSERT\b[\s\S]*\bON\s*;?$/i.test(s.sql.trim()) && !hasArgs(s.args)) {
      const parts = [s.sql];
      let j = i + 1;
      while (j < statements.length && !hasArgs(statements[j].args)) {
        parts.push(statements[j].sql);
        if (/^SET\s+IDENTITY_INSERT\b[\s\S]*\bOFF\s*;?$/i.test(statements[j].sql.trim())) break;
        j++;
      }
      out.push({ sql: parts.map((p) => p.trim().replace(/;$/, '')).join(';\n'), args: undefined, first: i });
      i = Math.min(j, statements.length - 1);
    } else out.push({ ...s, first: i });
  }
  return out;
}

const msq = (s) => `[${String(s).replace(/]/g, ']]')}]`;
const msName = (schema, name) => (schema && schema !== 'dbo' ? `${msq(schema)}.${msq(name)}` : msq(name));
const unparen = (d) => { let s = String(d); while (/^\(.*\)$/s.test(s) && balanced(s.slice(1, -1))) s = s.slice(1, -1); return s; };
const balanced = (s) => { let n = 0; for (const ch of s) { if (ch === '(') n++; else if (ch === ')' && --n < 0) return false; } return n === 0; };
function msDecl(r) {
  const t = r.typ;
  if (/^(n?var)?char$|^n?char$|^(var)?binary$/.test(t)) {
    if (r.len === -1) return `${t}(max)`;
    return `${t}(${t.startsWith('n') ? r.len / 2 : r.len})`;
  }
  if (t === 'decimal' || t === 'numeric') return `${t}(${r.p},${r.sc})`;
  return t;
}

// ============================================================ SQLite (node:sqlite)

// a dedicated folder by default — never the working directory, which holds the served dist/
const SQLITE_ROOT = resolve(process.env.SQLITE_ROOT || join(process.cwd(), 'data'));
const SQLITE_EXT = /\.(db|sqlite|sqlite3|db3)$/i;

const outside = () => Object.assign(new Error(`Files outside SQLITE_ROOT (${SQLITE_ROOT}) cannot be opened`), { status: 403 });
const inside = (root, p) => p === root || p.startsWith(root + sep);

/**
 * Resolve a SQLite file inside SQLITE_ROOT (the gateway never opens files
 * outside it). Symlinks are resolved first, so a link inside the root that
 * points elsewhere is refused too. Only .db / .sqlite / .sqlite3 / .db3 names.
 */
export function sqlitePath(file) {
  if (!file) throw Object.assign(new Error('Specify a SQLite file path'), { status: 400 });
  if (file === ':memory:') return file;
  if (/^file:/i.test(file)) throw outside(); // URI filenames could name other files or options
  if (!SQLITE_EXT.test(file)) throw Object.assign(new Error('Only SQLite files named .db, .sqlite, .sqlite3 or .db3 can be opened'), { status: 403 });
  const p = resolve(SQLITE_ROOT, file);
  if (!inside(SQLITE_ROOT, p)) throw outside();
  mkdirSync(SQLITE_ROOT, { recursive: true });
  const root = realpathSync(SQLITE_ROOT);
  const real = existsSync(p) ? realpathSync(p) : resolve(realpathSync(existingParent(dirname(p))), relative(existingParent(dirname(p)), p));
  if (!inside(root, real)) throw outside();
  return real;
}
const existingParent = (d) => { let x = d; while (!existsSync(x) && dirname(x) !== x) x = dirname(x); return x; };

/**
 * Statements that would reach other files: ATTACH / DETACH and VACUUM INTO.
 * Checked on every statement because node:sqlite's authorizer is missing on
 * older Node releases; where it exists it is installed as well.
 */
const SQLITE_FILE_STMT = /^\s*(ATTACH\b|DETACH\b|VACUUM\b[\s\S]*\bINTO\b)/i;
export function checkSqliteStatement(sql) {
  for (const s of splitStatements(sql, 'sqlite')) if (SQLITE_FILE_STMT.test(s)) throw Object.assign(new Error('ATTACH / DETACH / VACUUM INTO are not allowed through the gateway'), { status: 403 });
}
export const sqliteRoot = () => SQLITE_ROOT;

export async function sqlite(conn) {
  const { DatabaseSync, constants } = await import('node:sqlite');
  const db = new DatabaseSync(sqlitePath(conn.file || conn.database), { allowExtension: false });
  if (typeof db.setAuthorizer === 'function' && constants?.SQLITE_ATTACH !== undefined) {
    db.setAuthorizer((action) => (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH ? constants.SQLITE_DENY : constants.SQLITE_OK));
  }
  db.exec('PRAGMA foreign_keys = ON');

  const one = (text, args, limit = 1000) => {
    checkSqliteStatement(text);
    const writes = /^(INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(splitStatements(text, 'sqlite')[0]);
    const st = db.prepare(text);
    st.setReadBigInts(true); // integers beyond 2^53 make the driver throw otherwise
    const a = Array.isArray(args ?? []) ? (args ?? []).map(decodeArg) : [Object.fromEntries(Object.entries(args).map(([k, v]) => [k, decodeArg(v)]))];
    const cols = st.columns();
    if (cols.length) {
      st.setReturnArrays(true);
      const rows = [];
      for (const r of st.iterate(...a)) if (rows.push(r) > limit) break;
      return finish(cols.map((c) => c.name), cols.map((c) => c.type ?? ''), rows, limit);
    }
    const r = st.run(...a);
    // for other statements both numbers are left over from an earlier one
    return writes ? done(Number(r.changes), encodeValue(r.lastInsertRowid)) : done(0);
  };
  /** The one connection is shared: nothing may stay open on it. */
  const rollback = () => { try { db.exec('ROLLBACK'); return true; } catch { return false; } };
  const inTransaction = () => db.isTransaction ?? rollback();

  function tables(only) {
    const list = db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'${only ? ' AND name = ?' : ''} ORDER BY name`).all(...(only ? [only] : []));
    return list.map((t) => {
      const info = { name: t.name, kind: t.type, columns: [], indexes: [], primaryKey: [], sql: `${t.sql};` };
      const cols = db.prepare(`SELECT * FROM pragma_table_xinfo(?)`).all(t.name);
      const auto = /AUTOINCREMENT/i.test(t.sql ?? '');
      for (const c of cols) {
        if (c.hidden === 1) continue; // a virtual table's hidden column; 2 and 3 are generated ones
        info.columns.push({ name: c.name, type: affinityOf(c.type), decl: c.type, notNull: !!c.notnull, pk: c.pk > 0, autoinc: c.pk > 0 && auto, default: c.dflt_value ?? undefined, _pk: c.pk, ...(c.hidden ? { generated: '' } : {}) });
      }
      info.primaryKey = info.columns.filter((c) => c._pk).sort((a, b) => a._pk - b._pk).map((c) => c.name);
      info.columns.forEach((c) => delete c._pk);
      if (t.type === 'table') {
        info.rowid = /WITHOUT\s+ROWID/i.test(t.sql ?? '') ? undefined : 'rowid';
        const idxSql = [];
        for (const i of db.prepare(`SELECT * FROM pragma_index_list(?)`).all(t.name)) {
          const cs = db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(i.name).map((x) => x.name);
          info.indexes.push({ name: i.name, table: t.name, columns: cs, unique: !!i.unique, auto: i.origin !== 'c' });
          if (i.unique && i.origin === 'u' && cs.length === 1) { const c = info.columns.find((x) => x.name === cs[0]); if (c) c.unique = true; }
          if (i.origin === 'c') { const s = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).get(i.name)?.sql; if (s) idxSql.push(`${s};`); }
        }
        info.sql = [info.sql, ...idxSql].join('\n');
      }
      return info;
    });
  }

  return {
    dialect: 'sqlite', close: () => db.close(),
    async query(text, args, { limit }) {
      const stmts = splitStatements(text, 'sqlite');
      let out, affected = 0, open = false;
      try {
        if (stmts.length <= 1) out = one(text, args, limit);
        else {
          for (const s of stmts) { const r = one(s, undefined, limit); affected += r.rows_affected; if (r.columns.length || !out?.columns.length) out = r; }
          out = { ...out, rows_affected: affected };
        }
      } finally { open = inTransaction(); if (open) rollback(); }
      return withNotice(out, open ? ROLLED_BACK : '');
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        // no await between the statements: another request must not run inside this transaction
        statements.forEach((s, i) => {
          try { results.push(one(s.sql, s.args)); if (s.mustAffect && !results[i].rows_affected) throw rowChanged(); } catch (e) { e.statement = i; throw e; }
        });
        db.exec('COMMIT');
        return results;
      } catch (e) { rollback(); throw e; }
    },
    tables: async (only) => tables(only),
    async databases() { return [{ name: 'main', file: conn.file || conn.database }]; },
    async stats() {
      const g = (s) => Object.values(db.prepare(s).get() ?? {})[0];
      return { version: `SQLite ${g('SELECT sqlite_version()')}`, file: sqlitePath(conn.file || conn.database), page_count: g('PRAGMA page_count'), page_size: g('PRAGMA page_size'),
        size: g('PRAGMA page_count') * g('PRAGMA page_size'), freelist_count: g('PRAGMA freelist_count'), journal_mode: g('PRAGMA journal_mode'), foreign_keys: g('PRAGMA foreign_keys') };
    }
  };
}

export { returnsRows };
