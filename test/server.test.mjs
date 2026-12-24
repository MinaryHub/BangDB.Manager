import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './server.mjs';

let app, target;
beforeAll(async () => {
  target = http.createServer((req, res) => res.end(JSON.stringify({ url: req.url, headers: req.headers })));
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  app = await startServer();
  mkdirSync(join(app.dir, 'assets'));
  writeFileSync(join(app.dir, 'index.html'), '<title>app</title>');
  writeFileSync(join(app.dir, 'assets', 'a-1.js'), '1');
});
afterAll(async () => { target.close(); await app.stop(); });

/** Raw request: fetch normalizes paths and forbids some headers. */
const raw = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: app.port, path, method, headers }, (res) => {
    let body = '';
    res.on('data', (b) => { body += b; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject).end();
});
/** Send the start of a request, then hang up. */
const hangUp = (path) => new Promise((resolve) => {
  const s = net.connect(app.port, '127.0.0.1', () => {
    s.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nContent-Length: 1000\r\n\r\nabc`);
    setTimeout(() => { s.destroy(); setTimeout(resolve, 100); }, 50);
  });
});

describe('static files', () => {
  it('serves the app for its routes, but not in place of a missing file', async () => {
    expect((await raw('/some/route')).body).toContain('app');
    expect((await raw('/assets/gone.js')).status).toBe(404);
    expect((await raw('/assets/a-1.js')).headers['cache-control']).toContain('immutable');
    const index = await raw('/');
    expect(index.headers['cache-control']).toBe('no-cache');
    expect((await raw('/', { 'if-none-match': index.headers.etag })).status).toBe(304);
  });
  it('never leaves dist/', async () => {
    for (const p of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc%2fpasswd']) expect((await raw(p)).body).not.toContain('root:');
  });
});

describe('broken requests do not stop the server', () => {
  it.each([['bad escape', () => raw('/%')], ['bad target', () => raw('/bangdb/x', { 'x-bangdb-target': 'http://[' })],
    ['aborted proxy upload', () => hangUp('/bangdb/x')], ['aborted gateway upload', () => hangUp('/gw/health')]])('%s', async (_n, send) => {
    await send();
    expect(app.running()).toBe(true);
    expect((await raw('/')).status).toBe(200);
  });
});

describe('proxy target header', () => {
  const to = () => ({ 'x-bangdb-target': `http://127.0.0.1:${target.address().port}` });
  it("forwards for the app's own pages, without this server's headers", async () => {
    const r = await raw('/bangdb/v1/tables', { ...to(), 'sec-fetch-site': 'same-origin', 'x-gateway-token': 'secret' });
    expect(JSON.parse(r.body).url).toBe('/v1/tables');
    expect(r.body).not.toContain('secret');
  });
  it('works behind a reverse proxy that rewrites Host', async () => {
    expect((await raw('/bangdb/x', { ...to(), origin: 'https://db.example.com', 'sec-fetch-site': 'same-origin' })).status).toBe(200);
  });
  it('refuses other websites', async () => {
    expect((await raw('/bangdb/x', { ...to(), origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await raw('/bangdb/x', { ...to(), origin: 'https://evil.example' })).status).toBe(403);
  });
});

it('ends promptly on SIGTERM', async () => {
  const other = await startServer();
  const t = Date.now();
  expect(await other.stop()).toBe(0);
  expect(Date.now() - t).toBeLessThan(2500);
});
