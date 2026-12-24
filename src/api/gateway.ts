/**
 * Client for the app's database gateway (proxy/gateway): every call is
 * POST /gw/<op> with the connection's database settings in the body.
 */
import { raw, type RequestOptions } from './bangdb';
import { LONG_TIMEOUT } from './http';
import type { ApiResult, Connection } from './types';

/** The gateway gives up on an unreachable database after a few seconds, so only the work itself takes long. */
export function gw<T = unknown>(c: Connection, op: string, body: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<ApiResult<T>> {
  const timeoutMs = op === 'health' ? undefined : LONG_TIMEOUT;
  return raw(c, 'POST', `/gw/${op}`, { conn: { kind: c.kind, ...(c.db ?? {}) }, ...body }, { timeoutMs, ...opts }) as Promise<ApiResult<T>>;
}

export interface DatabaseInfo { name: string; size?: number; system?: boolean; keys?: number; file?: string; empty?: boolean }

export const gwDatabases = (c: Connection) => gw<{ databases: DatabaseInfo[] }>(c, 'databases');
export const gwStats = (c: Connection) => gw<Record<string, unknown>>(c, 'stats');
export const gwSqliteFiles = (c: Connection) => gw<{ root: string; files: { file: string; size: number }[] }>(c, 'sqlite/files');
