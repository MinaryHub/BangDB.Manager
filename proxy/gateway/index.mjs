// Database gateway: lets the browser / phone app use databases that speak
// their own wire protocols. Every call is `POST /gw/<op>` with a JSON body
// `{ conn: {kind, host, port, user, password, database, uri, file, ssl}, ... }`.
//
//   SQL kinds (postgres, mysql, mssql, sqlite):
//     health, tables, table, query, batch, databases, stats
//   mongodb: mongo/<op>   redis: redis/<op>
//
// GATEWAY_TOKEN, if set, must be sent as the x-gateway-token header; without
// it only same-origin pages on this machine are served (see gate()).
// GATEWAY_ALLOWED_HOSTS limits the database hosts, SQLITE_ROOT the SQLite files.
import { timingSafeEqual } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readBody } from '../body.mjs';
import { mongodb } from './mongo.mjs';
import { redis } from './redis.mjs';
import { mssql, mysql, postgres, sqlite, sqliteRoot } from './sql.mjs';

const FACTORIES = { postgres, mysql, mssql, sqlite, mongodb, redis };
const SQL_KINDS = new Set(['postgres', 'mysql', 'mssql', 'sqlite']);
const TOKEN = process.env.GATEWAY_TOKEN || '';
const MAX_BODY = Number(process.env.GATEWAY_MAX_BODY || 32 << 20);
const IDLE_MS = 10 * 60 * 1000;

/** Open adapters keyed by their connection settings; closed after IDLE_MS unused. */
const pools = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, p] of pools) if (!p.active && now - p.used > IDLE_MS) discard(k);
}, 60 * 1000).unref();

const keyOf = (conn) => JSON.stringify([conn.kind, conn.uri, conn.host, conn.port, conn.user, conn.password, conn.database, conn.file, conn.ssl, conn.sslInsecure, conn.authSource]);

/** Close and forget the adapter under this key (after a connection error, when idle, or on request). */
function discard(key) {
  const p = pools.get(key);
  if (!p) return;
  pools.delete(key);
  return p.adapter.then((a) => a.close()).catch(() => {});
}

/** Close every database connection (on shutdown). */
export const closeGateway = () => Promise.all([...pools.keys()].map(discard));

/** Call `fn` with the open adapter for these settings. */
async function withAdapter(conn, fn) {
  const f = FACTORIES[conn.kind];
  if (!f) throw Object.assign(new Error(`Unsupported kind: ${conn.kind}`), { status: 400 });
  checkHost(conn);
  const key = keyOf(conn);
  const last = await pools.get(key)?.adapter.catch(() => null);
  if (last?.alive && !last.alive()) discard(key); // e.g. the server was restarted
  let p = pools.get(key);
  if (!p) {
    const opened = { adapter: f(conn), active: 0 };
    p = opened;
    pools.set(key, p);
    p.adapter.catch(() => { if (pools.get(key) === opened) pools.delete(key); });
  }
  p.active++;
  try { return await fn(await p.adapter); } catch (e) {
    if (pools.get(key) === p && classify(e)[0] === 502) discard(key);
    throw e;
  } finally { p.active--; p.used = Date.now(); }
}

async function handle(op, body, signal) {
  const conn = { ...(body.conn ?? {}) };
  if (body.database !== undefined && body.database !== '') conn.database = body.database;

  if (op === 'sqlite/files') return sqliteFiles();
  if (op === 'disconnect') { discard(keyOf(conn)); return { ok: true }; }
  return withAdapter(conn, (a) => run(a, op, conn, body, signal));
}

async function run(a, op, conn, body, signal) {
  if (op.startsWith('mongo/') || op.startsWith('redis/')) {
    const fn = a.ops?.[op.split('/')[1]];
    if (!fn) throw Object.assign(new Error(`Unknown operation: ${op}`), { status: 404 });
    return fn(body);
  }
  if (!SQL_KINDS.has(conn.kind)) {
    if (op === 'health') return { ok: true, kind: conn.kind };
    if (op === 'databases') return { databases: await a.ops.databases(body) };
    if (op === 'stats') return a.ops.stats(body);
    throw Object.assign(new Error(`${conn.kind} has no ${op} operation`), { status: 404 });
  }
  switch (op) {
    case 'health': { const s = await a.stats(); return { ok: true, version: s.version }; }
    case 'tables': { const t = await a.tables(); return { tables: t, count: t.length }; }
    case 'table': {
      const [t] = await a.tables(body.table);
      if (!t) throw Object.assign(new Error(`No such table or view: ${body.table}`), { status: 404, code: 'not_found' });
      return t;
    }
    case 'query': {
      if (!String(body.sql ?? '').trim()) throw Object.assign(new Error('"sql" is required'), { status: 400 });
      const start = performance.now();
      const r = await a.query(body.sql, body.args, { mode: body.mode, limit: Math.max(1, Math.min(Number(body.limit) || 1000, 100000)), signal });
      return { ...r, ms: Math.round((performance.now() - start) * 1000) / 1000 };
    }
    case 'batch': return { results: await a.batch(body.statements ?? []) };
    case 'databases': return { databases: await a.databases() };
    case 'stats': return a.stats();
  }
  throw Object.assign(new Error(`Unknown operation: ${op}`), { status: 404 });
}

function sqliteFiles() {
  const root = sqliteRoot();
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n === 'node_modules' || n.startsWith('.')) continue;
      const p = join(dir, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < 3) walk(p, depth + 1); }
      else if (/\.(db|sqlite3?|db3)$/i.test(n)) out.push({ file: relative(root, p).replace(/\\/g, '/'), size: st.size });
    }
  };
  walk(root, 0);
  return { root, files: out.slice(0, 500) };
}

const CONSTRAINT = new Set([1062, 1451, 1452, 1216, 1217, 3819, 2627, 2601, 547]);
const NO_CONNECTION = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ESOCKET', 'ELOGIN', 'ENOTOPEN', 'ECONNCLOSED',
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', '28P01', '28000', '3D000', '57P01', '57P02', '57P03']);

/** HTTP status and code for a driver error; 502 means the connection itself failed. */
export function classify(e) {
  if (e.status) return [e.status, e.code && typeof e.code === 'string' ? e.code : 'request'];
  const code = String(e.code ?? ''), name = String(e.name ?? '');
  const n = Number(e.number ?? e.errno);
  if (code === 'ECANCEL' || code === '57014' || n === 1317) return [400, 'canceled'];
  if (code === 'ETIMEOUT' && name === 'RequestError') return [504, 'timeout'];
  if (/^23/.test(code) || CONSTRAINT.has(n) || /CONSTRAINT/i.test(code) || /constraint failed/i.test(e.message)) return [409, 'constraint'];
  if (NO_CONNECTION.has(code) || code === 'ETIMEOUT' || /^08/.test(code) || n === 1045 || n === 18456
    || /connect|ClientClosed|SocketClosed|^Mongo(Network|ServerSelection|Topology)/i.test(name)
    || /^(Connection terminated|The client is closed|timeout exceeded when trying to connect)/i.test(e.message)) return [502, 'connection'];
  return [400, 'error'];
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const tokenOk = (sent) => {
  if (typeof sent !== 'string') return false;
  const a = Buffer.from(sent), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Who may use the gateway. With GATEWAY_TOKEN: whoever sends it. Without:
 * fail closed — only requests from this machine whose page has the same
 * origin as the gateway (so another website open in the browser cannot
 * drive it, and nobody on the network can).
 */
function gate(req) {
  if (TOKEN) return tokenOk(req.headers['x-gateway-token']) ? null : { status: 401, code: 'unauthorized', error: 'Gateway token does not match' };
  const local = LOOPBACK.has(req.socket?.remoteAddress ?? '');
  // Host must be a loopback name too: a rebinding domain resolving to 127.0.0.1
  // would otherwise look like a same-origin page
  const host = String(req.headers.host ?? '');
  const hostOk = LOOPBACK_NAMES.has(host.replace(/:\d+$/, '').toLowerCase());
  const origin = req.headers.origin;
  let sameOrigin = !origin;
  if (origin) { try { sameOrigin = new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { sameOrigin = false; } }
  if (local && hostOk && sameOrigin) return null;
  return { status: 403, code: 'gateway_disabled', error: 'Without GATEWAY_TOKEN this gateway only accepts the app opened from the same address on this PC. To use it from another device or address, run the server with GATEWAY_TOKEN=<secret> and enter the same token when editing the connection.' };
}

/** GATEWAY_ALLOWED_HOSTS=db1.local,10.0.0.5 limits which database hosts the gateway connects to. */
const ALLOWED_HOSTS = (process.env.GATEWAY_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
function checkHost(conn) {
  if (!ALLOWED_HOSTS.length || conn.kind === 'sqlite') return;
  // connection strings can name other hosts in ways only each driver parses
  // (query parameters, multi-host lists, SRV records): refuse them outright
  if (conn.uri) throw Object.assign(new Error('A gateway with GATEWAY_ALLOWED_HOSTS set does not accept connection strings. Use the host and port fields.'), { status: 403, code: 'host_not_allowed' });
  const host = conn.host || '127.0.0.1';
  if (!ALLOWED_HOSTS.includes(String(host).toLowerCase().replace(/^\[|\]$/g, ''))) {
    throw Object.assign(new Error(`Host is not in GATEWAY_ALLOWED_HOSTS: ${host}`), { status: 403, code: 'host_not_allowed' });
  }
}

/**
 * Node HTTP handler for /gw/* — returns false when the path is not a gateway path.
 * CORS headers are added by the caller.
 */
export async function handleGateway(req, res, cors = {}) {
  const url = req.url ?? '';
  if (!url.startsWith('/gw/')) return false;
  // without a token only this machine's own pages may call: no CORS for other origins
  const headers = TOKEN ? cors : {};
  const send = (status, obj) => { res.writeHead(status, { ...headers, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST') { send(405, { error: 'POST only', code: 'method' }); return true; }
  const denied = gate(req);
  if (denied) { send(denied.status, { error: denied.error, code: denied.code }); return true; }
  const raw = await readBody(req, MAX_BODY);
  if (raw === 'aborted') { res.destroy(); return true; }
  if (raw === 'too_large') { send(413, { error: `Request larger than ${MAX_BODY} bytes (GATEWAY_MAX_BODY)`, code: 'too_large' }); return true; }
  let body;
  try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { send(400, { error: `Invalid JSON: ${e.message}`, code: 'bad_request' }); return true; }
  const op = url.slice(4).split('?')[0];
  // stop the query when nobody waits for its answer any more
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableFinished) gone.abort(); });
  try {
    send(200, await handle(op, body ?? {}, gone.signal));
  } catch (e) {
    const [status, code] = classify(e);
    send(status, { error: e.message || String(e), code, ...(e.statement !== undefined ? { statement: e.statement } : {}) });
  }
  return true;
}
