// Static file server + CORS proxy, shared by `npm run proxy` and the desktop app.
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { readBody } from './body.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon'
};
const MAX_BODY = 64 << 20;

/** Headers that belong to one hop, or to this server, and are not forwarded. */
const NOT_FORWARDED = new Set(['host', 'origin', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect',
  'proxy-authorization', 'proxy-connection', 'content-length', 'x-bangdb-target', 'x-gateway-token']);

/** Did the request come from a page this server itself served (or from no page at all)? */
function sameOrigin(req) {
  // set by the browser and out of a page's reach; also right behind a reverse proxy that rewrites Host
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase(); } catch { return false; }
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * Create (but do not listen on) a server that serves `dist`, forwards
 * /bangdb/* to `defaultTarget` or to the URL in the x-bangdb-target header,
 * and hands /gw/* to `gateway` (the database gateway's handleGateway) when given.
 */
export function createProxyServer({ dist, defaultTarget = 'http://127.0.0.1:18080', allowHeaderTarget = true, gateway = null } = {}) {
  const target0 = defaultTarget.replace(/\/+$/, '');
  const root = resolve(dist);

  async function handle(req, res) {
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,PATCH,OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin'
    };
    const json = (status, obj) => { res.writeHead(status, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.url.startsWith('/gw/')) {
      if (!gateway) return json(501, { error: 'This server has no DB gateway (run npm install in proxy/)', code: 'no_gateway' });
      if (await gateway(req, res, cors)) return;
    }
    if (req.url.startsWith('/bangdb/')) return forward(req, res, cors, json);
    return serveStatic(req, res);
  }

  async function forward(req, res, cors, json) {
    const wanted = allowHeaderTarget ? req.headers['x-bangdb-target'] : undefined;
    // Naming a target is for this app's own pages: any other website open in
    // the browser could otherwise read hosts of the local network through us.
    if (wanted && !sameOrigin(req)) return json(403, { error: 'x-bangdb-target is only accepted from pages served by this server', code: 'cross_origin_target' });
    const target = (typeof wanted === 'string' && /^https?:\/\//i.test(wanted) ? wanted : target0).replace(/\/+$/, '');
    let upstream;
    try { upstream = new URL(target + req.url.slice('/bangdb'.length)); } catch { return json(400, { error: `proxy: invalid target URL: ${target}`, code: 'bad_target' }); }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !NOT_FORWARDED.has(k)));
    const body = await readBody(req, MAX_BODY);
    if (body === 'aborted') return res.destroy();
    if (body === 'too_large') return json(413, { error: 'proxy: request too large', code: 'too_large' });
    try {
      const r = await fetch(upstream, { method: req.method, headers, body: body.length ? body : undefined });
      const out = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { ...cors, 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(out);
    } catch (e) {
      // fetch hides the reason ("fetch failed") in `cause`
      json(502, { error: `proxy: ${e.cause?.message || e.cause?.code || e.message}`, target: upstream.href });
    }
  }

  function serveStatic(req, res) {
    const plain = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }); res.end(text); };
    if (req.method !== 'GET' && req.method !== 'HEAD') return plain(405, 'Method not allowed');
    let path;
    try { path = decodeURIComponent(req.url.split('?')[0]); } catch { return plain(400, 'Bad request'); }
    let file = resolve(join(root, path));
    if (path.includes('\0') || (file !== root && !file.startsWith(root + sep))) return plain(400, 'Bad request');
    if (!isFile(file)) {
      // a missing script or image is an error, not the app: answering index.html
      // for an old build's chunk makes the browser fail on its MIME type instead
      if (extname(file) && extname(file) !== '.html') return plain(404, 'Not found');
      file = join(root, 'index.html');
      if (!isFile(file)) return plain(404, 'dist/ not found. Run `npm run build` first.');
    }
    const st = statSync(file);
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      // hashed build files never change; everything else (index.html, sw.js) is revalidated
      'cache-control': file.startsWith(join(root, 'assets') + sep) ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag, 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer'
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      // one bad request must never end the process
      console.error(`${req.method} ${req.url}: ${e?.stack ?? e}`);
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error', code: 'internal' }));
    });
  });
}

/** Listen and resolve with the bound port. */
export function listen(server, port, host = '0.0.0.0') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
  });
}
