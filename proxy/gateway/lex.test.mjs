import { describe, expect, it } from 'vitest';
import { splitBatches, splitScript, splitStatements } from './lex.mjs';

describe('splitStatements', () => {
  it('keeps trigger and routine bodies whole', () => {
    const trg = 'CREATE TRIGGER t1 AFTER INSERT ON a BEGIN UPDATE a SET n = CASE WHEN n > 1 THEN 1 ELSE 0 END; DELETE FROM b; END';
    expect(splitStatements(`${trg}; SELECT 1`, 'sqlite')).toEqual([trg, 'SELECT 1']);
    expect(splitStatements('CREATE PROCEDURE p() BEGIN IF a THEN SELECT 1; END IF; END; SELECT 2', 'mysql'))
      .toEqual(['CREATE PROCEDURE p() BEGIN IF a THEN SELECT 1; END IF; END', 'SELECT 2']);
    expect(splitStatements("CREATE FUNCTION f() RETURNS int AS $x$ SELECT ';'; $x$ LANGUAGE sql; SELECT 2", 'postgres')).toHaveLength(2);
  });
  it('does not take a transaction or a column called "end" for a body', () => {
    expect(splitStatements('BEGIN; UPDATE t SET a = 1; COMMIT', 'postgres')).toEqual(['BEGIN', 'UPDATE t SET a = 1', 'COMMIT']);
    expect(splitStatements('CREATE TABLE trigger_log (a int); SELECT 1', 'postgres')).toHaveLength(2);
  });
  it('understands the client commands of MySQL and SQL Server', () => {
    expect(splitStatements('DELIMITER //\nCREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @a = 1; END//\nDELIMITER ;\nSELECT 1;', 'mysql'))
      .toEqual(['CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @a = 1; END', 'SELECT 1']);
    expect(splitScript("DECLARE @a int = 1;\nSELECT @a;\nGO\nSELECT 'x\nGO\n';\ngo\n", 'mssql')).toEqual(['DECLARE @a int = 1;\nSELECT @a;', "SELECT 'x\nGO\n';"]);
    expect(splitBatches('SELECT 1')).toEqual(['SELECT 1']);
  });
  it("follows each dialect's quotes and comments", () => {
    expect(splitStatements("SELECT 'a\\'; b'; SELECT 2", 'mysql')).toEqual(["SELECT 'a\\'; b'", 'SELECT 2']);
    expect(splitStatements("SELECT 'a\\'; SELECT 2", 'postgres')).toEqual(["SELECT 'a\\'", 'SELECT 2']);
    expect(splitStatements("SELECT E'a\\'; b'; SELECT 2", 'postgres')).toHaveLength(2);
    expect(splitStatements('SELECT 1 # a; b\n; SELECT 5--1', 'mysql')).toEqual(['SELECT 1', 'SELECT 5--1']);
    expect(splitStatements('SELECT /* a /* b; */ c; */ 1; SELECT 2', 'postgres')).toHaveLength(2);
    expect(splitStatements('/*!40101 SET NAMES utf8 */; SELECT 1', 'mysql')).toEqual(['/*!40101 SET NAMES utf8 */', 'SELECT 1']);
    expect(splitStatements('SELECT [a;b] FROM t; SELECT 2', 'mssql')).toHaveLength(2);
  });
});
