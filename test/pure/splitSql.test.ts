import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { codeAt, execAsBlock, splitBatches, splitSql, splitSqlRanges, sqlPlusCommand, statementAt, stripLeadingComments, withoutTerminator } from '../../src/query/splitSql';
import type { SqlDbType } from '../../src/types';

const split = (dialect: SqlDbType) => (sql: string, want: string[]) => assert.deepEqual(splitSql(sql, dialect), want, JSON.stringify(sql));

describe('splitSql — every dialect', () => {
  for (const dialect of ['postgres', 'mysql', 'sqlite', 'sqlserver', 'oracle'] as SqlDbType[]) {
    test(`${dialect}: statements, quotes and comments`, () => {
      const t = split(dialect);
      t('SELECT 1; SELECT 2', ['SELECT 1', 'SELECT 2']);
      t("SELECT 'a;b'; SELECT 2", ["SELECT 'a;b'", 'SELECT 2']);
      t("SELECT 'it''s;'; SELECT 2", ["SELECT 'it''s;'", 'SELECT 2']);
      t('SELECT "x;y" FROM t; SELECT 2', ['SELECT "x;y" FROM t', 'SELECT 2']);
      t('-- note; here\nSELECT 1; /* a; b */ SELECT 2', ['-- note; here\nSELECT 1', '/* a; b */ SELECT 2']);
      t('SELECT 1;;  ;\n', ['SELECT 1']);
      t('   ', []);
    });
  }
});

describe('splitSql — dialect specifics', () => {
  test('postgres: dollar quoting', () => {
    const t = split('postgres');
    t('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql; SELECT 2', ['CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql', 'SELECT 2']);
    t("DO $body$ BEGIN RAISE NOTICE 'a;b'; END $body$; SELECT 3", ["DO $body$ BEGIN RAISE NOTICE 'a;b'; END $body$", 'SELECT 3']);
  });

  test('mysql: backticks, # comments and backslash escapes', () => {
    const t = split('mysql');
    t('SELECT `a;b` FROM t; SELECT 2', ['SELECT `a;b` FROM t', 'SELECT 2']);
    t('# note; here\nSELECT 1; SELECT 2', ['# note; here\nSELECT 1', 'SELECT 2']);
    t("SELECT 'it\\'s;'; SELECT 2", ["SELECT 'it\\'s;'", 'SELECT 2']);
  });

  test('sqlite: trigger bodies stay whole', () => {
    split('sqlite')('CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE u SET n = n + 1; DELETE FROM v; END; SELECT 1', [
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE u SET n = n + 1; DELETE FROM v; END',
      'SELECT 1',
    ]);
  });

  test('sqlserver: GO batches', () => {
    const batches = splitBatches('SELECT 1\nGO\nDECLARE @a int = 1; SELECT @a\nGO 3\nSELECT 2');
    assert.deepEqual(
      batches.map((b) => [b.sql.trim(), b.repeat]),
      [
        ['SELECT 1', 1],
        ['DECLARE @a int = 1; SELECT @a', 3],
        ['SELECT 2', 1],
      ],
    );
    assert.deepEqual(splitSql("SELECT 'GO'\nGO\nSELECT 1", 'sqlserver').length, 2);
  });

  test('oracle: q-quotes, / lines and PL/SQL units', () => {
    const t = split('oracle');
    t("SELECT q'[it's; here]' FROM dual; SELECT 2 FROM dual", ["SELECT q'[it's; here]' FROM dual", 'SELECT 2 FROM dual']);
    t('SELECT 1 FROM dual\n/\nSELECT 2 FROM dual\n/', ['SELECT 1 FROM dual', 'SELECT 2 FROM dual']);
    t('SELECT 10\n/ 2 FROM dual', ['SELECT 10\n/ 2 FROM dual']);
    t('BEGIN NULL; END;\nSELECT 1 FROM dual;', ['BEGIN NULL; END;', 'SELECT 1 FROM dual']);
    t('DECLARE\n  x NUMBER := 1;\nBEGIN\n  IF x = 1 THEN\n    x := 2;\n  END IF;\nEND;\n/\nSELECT 1 FROM dual', ['DECLARE\n  x NUMBER := 1;\nBEGIN\n  IF x = 1 THEN\n    x := 2;\n  END IF;\nEND;', 'SELECT 1 FROM dual']);
    t('CREATE OR REPLACE PACKAGE BODY pkg AS\n  FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nBEGIN\n  NULL;\nEND pkg;\nSELECT 1 FROM dual', [
      'CREATE OR REPLACE PACKAGE BODY pkg AS\n  FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nBEGIN\n  NULL;\nEND pkg;',
      'SELECT 1 FROM dual',
    ]);
    t('CREATE OR REPLACE TRIGGER ct FOR INSERT ON t COMPOUND TRIGGER\n  BEFORE STATEMENT IS BEGIN NULL; END BEFORE STATEMENT;\nEND ct;\nSELECT 1 FROM dual', [
      'CREATE OR REPLACE TRIGGER ct FOR INSERT ON t COMPOUND TRIGGER\n  BEFORE STATEMENT IS BEGIN NULL; END BEFORE STATEMENT;\nEND ct;',
      'SELECT 1 FROM dual',
    ]);
    t('WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nSELECT f FROM dual\n/\nSELECT 2 FROM dual', ['WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nSELECT f FROM dual', 'SELECT 2 FROM dual']);
  });

  test('oracle: SQL*Plus commands and EXEC', () => {
    assert.ok(sqlPlusCommand('SET SERVEROUTPUT ON'));
    assert.ok(sqlPlusCommand('PROMPT hello'));
    assert.equal(sqlPlusCommand('SELECT 1 FROM dual'), undefined);
    assert.equal(execAsBlock('EXEC p(1)'), 'BEGIN p(1); END;');
    assert.equal(execAsBlock('SELECT 1 FROM dual'), undefined);
  });

  test('oracle: a built statement loses its `;` (only 23ai accepts one), a PL/SQL unit keeps it', () => {
    assert.equal(withoutTerminator('CREATE TABLE "T" (\n  "ID" NUMBER(10)\n);'), 'CREATE TABLE "T" (\n  "ID" NUMBER(10)\n)');
    assert.equal(withoutTerminator("COMMENT ON TABLE t IS 'a;b';"), "COMMENT ON TABLE t IS 'a;b'");
    assert.equal(withoutTerminator('SELECT 1 FROM dual'), 'SELECT 1 FROM dual');
    assert.equal(withoutTerminator('BEGIN NULL; END;'), 'BEGIN NULL; END;');
    assert.equal(withoutTerminator('CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;'), 'CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;');
  });
});

describe('ranges and positions', () => {
  test('the statement at the cursor', () => {
    const sql = 'SELECT 1;\nSELECT 2;\n\nSELECT 3';
    const ranges = splitSqlRanges(sql, 'postgres');
    assert.deepEqual(
      ranges.map((r) => r.text),
      ['SELECT 1', 'SELECT 2', 'SELECT 3'],
    );
    assert.equal(statementAt(sql, ranges, sql.indexOf('2'))?.text, 'SELECT 2');
    assert.equal(statementAt(sql, ranges, sql.length)?.text, 'SELECT 3');
  });

  test('codeAt: not inside strings or comments', () => {
    const q = "SELECT q'[a;b]' FROM dual";
    assert.equal(codeAt(q, q.indexOf(';'), 'oracle'), false);
    assert.equal(codeAt(q, 3, 'oracle'), true);
    const c = "SELECT 1 -- x';\n";
    assert.equal(codeAt(c, c.indexOf(';'), 'postgres'), false);
  });

  test('stripLeadingComments', () => {
    assert.equal(stripLeadingComments('-- a\n/* b */\n  CREATE TABLE t (a int)'), 'CREATE TABLE t (a int)');
  });
});
