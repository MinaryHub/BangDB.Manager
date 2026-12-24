// Starts proxy/server.mjs as its own process for a test, on a free port.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function startServer(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bangdb-manager-'));
  const child = spawn(process.execPath, ['--no-warnings', 'proxy/server.mjs'], { env: { ...process.env, PORT: '0', GATEWAY_TOKEN: '', SQLITE_ROOT: dir, DIST: dir, ...env } });
  let log = '';
  const port = await new Promise((resolve, reject) => {
    const read = (b) => { log += b; const m = /on http:\/\/0\.0\.0\.0:(\d+)/.exec(log); if (m) resolve(Number(m[1])); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', (code) => reject(new Error(`server ended with ${code}: ${log}`)));
  });
  return {
    port, dir, url: `http://127.0.0.1:${port}`,
    running: () => child.exitCode === null && child.signalCode === null,
    async stop() {
      const code = child.exitCode ?? await new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
      rmSync(dir, { recursive: true, force: true });
      return code;
    }
  };
}
