import { afterEach, describe, expect, it } from 'vitest';
import { BANGDB, MSSQL, MYSQL, POSTGRES, SQLITE } from './dialect';
import { formatJson, minifyJson, uniqueNames } from './data';
import { loggedBody } from './bangdb';
import { setFetchImpl } from './http';
import {
  applyChanges, copyColumns, copyDdl, defaultSql, editText, exportDocs, goRows, importColumns, orderViews, pageSql, parseInput, runScript, splitSql, stableOrder
} from './goapi';
import type { ColumnInfo, Connection, GoTableInfo, ServerKind } from './types';
import { normalize, uriDatabase } from '../store/store';

const table = (columns: ColumnInfo[], more: Partial<GoTableInfo> = {}): GoTableInfo => ({ name: 't', kind: 'table', columns, ...more });
const gwConn = (kind: ServerKind, db = {}): Connection => normalize({ id: kind, name: kind, kind, baseUrl: 'http://gw', db: { host: 'h', ...db } });

/** Answer every request with `data` and record the request bodies. */
function record(data: unknown = { results: [{}] }) {
  const sent: { url: string; body: any }[] = [];
  setFetchImpl((async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  return sent;
}
afterEach(() => setFetchImpl(undefined as unknown as typeof fetch));

describe('values survive reading and editing', () => {
  it('JSON is re-indented and minified without rounding its numbers', () => {
    const text = '{"id":12345678901234567890,"a":[1.10,{}],"s":"x, \\"y\\": {","e":[]}';
    expect(formatJson(text)).toBe('{\n  "id": 12345678901234567890,\n  "a": [\n    1.10,\n    {}\n  ],\n  "s": "x, \\"y\\": {",\n  "e": []\n}');
    expect(minifyJson(formatJson(text))).toBe(text);
    expect(() => formatJson('{a:1}')).toThrow();
  });
  it('typed numbers keep all their digits', () => {
    const num = { name: 'n', decl: 'numeric(30,10)' };
    expect(parseInput('1.50', num)).toBe(1.5);
    expect(parseInput('12345678901234567890.1234567890', num)).toBe('12345678901234567890.1234567890');
    expect(parseInput('NaN', num)).toBe('NaN');
    const any = { name: 'x', decl: '' };
    expect(parseInput('12', any)).toBe(12);
    expect(parseInput('007', any)).toBe('007');
    expect(parseInput('12345678901234567890', any)).toBe('12345678901234567890');
  });
  it('booleans open in the editors as 1 / 0', () => {
    expect(editText(true)).toBe('1');
    expect(editText(false)).toBe('0');
  });
  it('columns with the same name do not overwrite each other', () => {
    expect(uniqueNames(['id', 'id', 'id (2)'])).toEqual(['id', 'id (2)', 'id (2) (2)']);
    expect(goRows({ columns: ['id', 'id'], rows: [[1, 2]] })).toEqual([{ id: 1, 'id (2)': 2 }]);
  });
  it('a JSON export nests JSON columns only when that is lossless', () => {
    const info = table([{ name: 'j', decl: 'jsonb' }, { name: 's', decl: 'text' }]);
    expect(exportDocs(['j', 's'], [['{"a": 1}', '{"a":1}'], ['{"a": 12345678901234567890}', null]], info))
      .toEqual([{ j: { a: 1 }, s: '{"a":1}' }, { j: '{"a": 12345678901234567890}', s: null }]);
  });
});

describe('column definitions', () => {
  it('MySQL MODIFY repeats everything it would otherwise drop', () => {
    const col: ColumnInfo = { name: 'c', decl: 'varchar(20)', default: "'new'", collate: 'utf8mb4_bin', comment: "it's", notNull: true };
    expect(MYSQL.alterColumn!('t', { ...col, decl: 'varchar(40)' }, col)).toEqual(["ALTER TABLE `t` MODIFY COLUMN `c` varchar(40) COLLATE utf8mb4_bin NOT NULL DEFAULT 'new' COMMENT 'it''s'"]);
    const ts: ColumnInfo = { name: 'u', decl: 'timestamp', default: 'CURRENT_TIMESTAMP', onUpdate: 'CURRENT_TIMESTAMP' };
    expect(MYSQL.alterColumn!('t', { ...ts, notNull: true }, ts)[0]).toContain('NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
    expect(MYSQL.alterColumn!('t', col, col)).toEqual([]);
  });
  it('a default typed as a bare word is quoted, an existing one is left as reported', () => {
    const col: ColumnInfo = { name: 'c', decl: 'text' };
    expect(POSTGRES.alterColumn!('t', { ...col, default: 'new' }, col)).toEqual(['ALTER TABLE "t" ALTER COLUMN "c" SET DEFAULT \'new\'']);
    expect(defaultSql("'new'::character varying")).toBe("'new'::character varying");
  });
  it('generated columns are never written', () => {
    const info = table([{ name: 'a' }, { name: 'total', generated: 'a * 2' }, { name: 'ver', generated: '' }]);
    expect(copyColumns(info)).toEqual(['a']);
    expect(MYSQL.copyTable!('t', 'u', copyColumns(info))[1]).toBe('INSERT INTO `u` (`a`) SELECT `a` FROM `t`');
    expect(copyColumns(table([{ name: 'a' }]))).toBeUndefined();
  });
  it('a table is copied whatever quotes its definition uses', () => {
    expect(copyDdl('CREATE TABLE [my t] (a, CHECK (a <> \';\'));\nCREATE UNIQUE INDEX `ix` ON [my t] (a);', 'b', SQLITE))
      .toEqual(['CREATE TABLE "b" (a, CHECK (a <> \';\'))', 'CREATE UNIQUE INDEX "ix_b" ON "b" (a)']);
  });
});

describe('reading pages', () => {
  it('SQL Server selects as text what the driver would round, and still sorts by value', () => {
    const cols = [{ name: 'id', decl: 'int' }, { name: 'amount', decl: 'decimal(20,4)' }];
    expect(pageSql('t', { limit: 5, offset: 0, orderBy: 'amount' }, { kind: 'pk', columns: ['id'] }, MSSQL, cols))
      .toBe('SELECT [t].[id], CONVERT(varchar(50), [t].[amount]) AS [amount] FROM [t] ORDER BY [t].[amount] OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY');
  });
  it('quick search casts what LIKE does not take', () => {
    expect(POSTGRES.asText({ name: 'u', decl: 'uuid' })).toBe('CAST("u" AS text)');
    expect(POSTGRES.asText({ name: 's', decl: 'text' })).toBe('"s"');
    expect(MSSQL.asText({ name: 'x', decl: 'xml' })).toBe('CAST([x] AS nvarchar(max))');
  });
  it('tables without a key are read in a fixed order', () => {
    expect(stableOrder(table([{ name: 'a', decl: 'int' }, { name: 'j', decl: 'json' }]), MYSQL)).toBe('`a`');
    expect(stableOrder(table([{ name: 'a', decl: 'int' }], { rowid: 'ctid' }), POSTGRES)).toBe('ctid');
  });
  it('a grid save fails when a row is gone', async () => {
    const sent = record();
    await applyChanges(gwConn('postgres'), 't', [{ kind: 'update', pk: { id: 1 }, values: { a: 2 } }, { kind: 'insert', values: { a: 3 } }], { kind: 'pk', columns: ['id'] });
    expect(sent[0].body.statements.map((s: { mustAffect?: boolean }) => !!s.mustAffect)).toEqual([true, false]);
  });
});

describe('scripts', () => {
  const run = async (kind: ServerKind, script: string) => {
    const sent = record();
    const p = await runScript(gwConn(kind), script);
    return { p, sql: sent.flatMap((x) => x.body.statements.map((s: { sql: string }) => s.sql)) };
  };
  it('leave out transaction control, but not T-SQL blocks', async () => {
    expect((await run('postgres', 'BEGIN;\nINSERT INTO t VALUES (1);\nCOMMIT;')).sql).toEqual(['INSERT INTO t VALUES (1)']);
    expect((await run('mssql', 'BEGIN TRANSACTION\nGO\nBEGIN SELECT 1; END\nGO\nCOMMIT TRANSACTION\nGO')).sql).toEqual(['BEGIN SELECT 1; END']);
  });
  it('mysqldump: no table locks and no saved session settings', async () => {
    const s = "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='' */;\nLOCK TABLES `t` WRITE;\nINSERT INTO t VALUES (1);\nUNLOCK TABLES;\n/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;";
    expect((await run('mysql', s)).sql).toEqual(['INSERT INTO t VALUES (1)']);
  });
  it('pg_dump: COPY blocks are refused with a hint, psql commands skipped', async () => {
    const copy = await run('postgres', 'COPY public.t (a) FROM stdin;\n1\n\\.\n');
    expect(copy.p.error).toMatch(/--inserts/);
    expect(copy.sql).toEqual([]);
    expect((await run('postgres', '\\restrict abc\nSELECT 1;\n\\unrestrict abc\n')).sql).toEqual(['SELECT 1']);
  });
  it('views follow the views they use', () => {
    const v = (name: string, sql: string): GoTableInfo => ({ name, kind: 'view', sql });
    expect(orderViews([v('a', 'CREATE VIEW a AS SELECT * FROM b'), v('b', 'CREATE VIEW b AS SELECT 1'), v('ab', 'CREATE VIEW ab AS SELECT 1')]).map((x) => x.name)).toEqual(['b', 'a', 'ab']);
  });
  it('BangDB scripts split like before', () => {
    expect(splitSql("INSERT INTO t VALUES ('a;b'); SELECT 1", BANGDB)).toHaveLength(2);
  });
});

describe('import', () => {
  it('finds columns whatever the case, and skips computed ones', () => {
    const r = importColumns(['ID', 'Name', 'total', 'x'], [{ name: 'id' }, { name: 'name' }, { name: 'Name' }, { name: 'Total', generated: 'a' }]);
    expect(Object.fromEntries(r.target)).toEqual({ ID: 'id', Name: 'Name' });
    expect(r.computed).toEqual(['total']);
    expect(r.unknown).toEqual(['x']);
  });
});

describe('connections', () => {
  it('a connection string names the database', () => {
    expect(uriDatabase('postgres', 'postgres://u:p@h:5432/shop?sslmode=require')).toBe('shop');
    expect(uriDatabase('mongodb', 'mongodb+srv://u:p@h/?x=1')).toBe('');
    expect(uriDatabase('mssql', 'Server=h;Initial Catalog=Sales DB;User Id=sa')).toBe('Sales DB');
    const c = gwConn('postgres', { uri: 'postgres://h/shop', database: 'old' });
    expect([c.defaultDb, c.db?.database]).toEqual(['shop', undefined]);
    expect(gwConn('mysql').defaultDb).toBe('');
  });
  it('the request log holds no passwords', () => {
    const body = { conn: { kind: 'postgres', user: 'u', password: 'secret1', uri: 'postgres://u:secret2@h/d' }, sql: 'SELECT 1' };
    expect(loggedBody(body)).not.toMatch(/secret/);
    expect(loggedBody(body)).toContain('SELECT 1');
    expect(loggedBody({ user: 'u', pass: 'secret' })).not.toMatch(/secret/);
    expect(body.conn.password).toBe('secret1');
  });
});
