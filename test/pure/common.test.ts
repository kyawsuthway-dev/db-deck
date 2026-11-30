import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildChangeStatements,
  buildCountQuery,
  buildDumpQuery,
  buildInsertBatch,
  buildPageQuery,
  buildTemplate,
  CANCELLED,
  dumpInserts,
  errorMessage,
  filterCondition,
  formatBytes,
  formatDuration,
  identifierFor,
  ImportError,
  importBatchRows,
  importRowsWith,
  MAX_ROWS,
  PartialResults,
  quoteIdent,
  runEach,
  standardLiteral,
  toCell,
  toDumpCell,
  treeSchemas,
  type WriteDialect,
} from '../../src/drivers/common';
import type { ColumnInfo, ImportRow } from '../../src/types';

describe('values', () => {
  test('toCell keeps text as the database sent it', () => {
    assert.equal(toCell(null), null);
    assert.equal(toCell(undefined), null);
    assert.equal(toCell('9007199254740993'), '9007199254740993');
    assert.equal(toCell(12345678901234567890n), '12345678901234567890');
    assert.equal(toCell(true), 'true');
    assert.equal(toCell(new Date('2026-01-02T03:04:05.006Z')), '2026-01-02T03:04:05.006Z');
    assert.equal(toCell({ a: [1, 'x'] }), '{"a":[1,"x"]}');
  });

  test('binary: shortened hex in the grid, every byte in dumps', () => {
    assert.equal(toCell(Uint8Array.from([0, 255, 16])), '0x00ff10');
    const long = new Uint8Array(100).fill(0xab);
    assert.match(toCell(long)!, /^0x(ab){64}… \(100 bytes\)$/);
    assert.deepEqual(toDumpCell(long), { hex: 'ab'.repeat(100) });
  });

  test('errorMessage: detail and hint, aggregate errors, non-errors', () => {
    const e = Object.assign(new Error('bad'), { detail: 'more', hint: 'try this' });
    assert.equal(errorMessage(e), 'bad\nDetail: more\nHint: try this');
    assert.equal(errorMessage(Object.assign(new Error(''), { code: 'ECONNREFUSED' })), 'ECONNREFUSED');
    assert.equal(errorMessage(new AggregateError([new Error('a'), new Error('a'), new Error('b')])), 'a; b');
    assert.equal(errorMessage('plain'), 'plain');
  });
});

describe('identifiers and literals', () => {
  test('quoteIdent doubles the quote', () => {
    assert.equal(quoteIdent('a"b', '"'), '"a""b"');
    assert.equal(quoteIdent('a`b', '`'), '`a``b`');
    assert.equal(quoteIdent('a]b', '['), '[a]]b]');
  });

  test('identifierFor: bare when safe, quoted for reserved words and odd names', () => {
    const safe = /^[a-z_][a-z0-9_]*$/;
    assert.equal(identifierFor('total', '"', safe), 'total');
    assert.equal(identifierFor('order', '"', safe), '"order"');
    assert.equal(identifierFor('Total', '"', safe), '"Total"');
    assert.equal(identifierFor('a b', '"', safe), '"a b"');
  });

  test('standardLiteral doubles single quotes', () => {
    assert.equal(standardLiteral("it's"), "'it''s'");
  });
});

describe('table pages and the WHERE box', () => {
  test('the page query wraps the condition on its own lines', () => {
    const sql = buildPageQuery('"t"', '"', { limit: 101, offset: 100, orderBy: [{ column: 'id', direction: 'desc' }] }, 'a = 1 -- note');
    assert.equal(sql, 'SELECT * FROM "t" WHERE (\na = 1 -- note\n) ORDER BY "id" DESC LIMIT 101 OFFSET 100;');
    assert.equal(buildPageQuery('"t"', '"', { limit: 10, offset: 0, orderBy: [] }), 'SELECT * FROM "t" LIMIT 10;');
    assert.equal(buildCountQuery('"t"', 'a = 1'), 'SELECT COUNT(*) FROM "t" WHERE (\na = 1\n);');
    assert.equal(buildDumpQuery('"t"', '"', ['a', 'b'], { limit: 5, offset: 0, orderBy: [] }), 'SELECT "a", "b" FROM "t" LIMIT 5;');
  });

  test('filterCondition: one statement only, a trailing ; dropped, empty is none', () => {
    assert.equal(filterCondition('  ', 'postgres'), undefined);
    assert.equal(filterCondition("status = 'a;b';", 'postgres'), "status = 'a;b'");
    assert.throws(() => filterCondition('1=1; DROP TABLE t', 'postgres'), /single condition/);
    assert.throws(() => filterCondition('1=1; DROP TABLE t', 'mysql'), /single condition/);
  });
});

describe('table edits', () => {
  const pg: WriteDialect = {
    quote: '"',
    placeholder: (n) => `$${n}`,
    nullSafeEquals: (c, v) => `${c} IS NOT DISTINCT FROM ${v}`,
    allDefaults: 'DEFAULT VALUES',
    literal: standardLiteral,
    asText: (c) => `${c}::text`,
  };

  test('UPDATE matches the key and the original of each checked cell, NULL-safe', () => {
    const [s] = buildChangeStatements('"t"', pg, [
      {
        kind: 'update',
        key: [{ column: 'id', value: '7' }],
        set: [
          { column: 'name', value: "O'Neil", original: null, check: true },
          { column: 'doc', value: '{}', original: '{"a":1}', check: true, asText: true },
          { column: 'ratio', value: '0.5', original: '0.25', check: false },
        ],
      },
    ]);
    assert.equal(s.sql, 'UPDATE "t" SET "name" = $1, "doc" = $2, "ratio" = $3 WHERE "id" = $4 AND "name" IS NOT DISTINCT FROM $5 AND "doc"::text IS NOT DISTINCT FROM $6');
    assert.deepEqual(s.params, ["O'Neil", '{}', '0.5', '7', null, '{"a":1}']);
    assert.equal(s.display, `UPDATE "t" SET "name" = 'O''Neil', "doc" = '{}', "ratio" = '0.5' WHERE "id" = '7' AND "name" IS NOT DISTINCT FROM NULL AND "doc"::text IS NOT DISTINCT FROM '{"a":1}';`);
  });

  test('INSERT with values or all defaults, DELETE by key', () => {
    const [ins, empty, del] = buildChangeStatements('"t"', pg, [
      { kind: 'insert', values: [{ column: 'a', value: '1' }, { column: 'b', value: null }] },
      { kind: 'insert', values: [] },
      { kind: 'delete', key: [{ column: 'id', value: '1' }, { column: 'part', value: 'x' }] },
    ]);
    assert.equal(ins.sql, 'INSERT INTO "t" ("a", "b") VALUES ($1, $2)');
    assert.deepEqual(ins.params, ['1', null]);
    assert.equal(empty.sql, 'INSERT INTO "t" DEFAULT VALUES');
    assert.equal(del.sql, 'DELETE FROM "t" WHERE "id" = $1 AND "part" = $2');
  });

  test('Generate SQL templates can’t change rows when run unedited', () => {
    const columns: ColumnInfo[] = [
      { name: 'id', type: 'int', nullable: false, primaryKey: true },
      { name: 'note', type: 'text\nevil', nullable: true, primaryKey: false },
    ];
    const ident = (n: string) => n;
    assert.match(buildTemplate('update', 't', columns, ident), /WHERE id = NULL;/);
    assert.match(buildTemplate('delete', 't', columns, ident), /WHERE id = NULL;/);
    assert.match(buildTemplate('delete', 't', [{ ...columns[1] }], ident), /WHERE 1 = 0;/);
    // A line break in a type stays inside its `--` comment.
    assert.doesNotMatch(buildTemplate('insert', 't', columns, ident), /\nevil/);
    assert.match(buildTemplate('select', 't', columns, ident, 'top'), /^SELECT TOP \(100\)/);
    assert.match(buildTemplate('select', 't', columns, ident, 'fetch'), /FETCH FIRST 100 ROWS ONLY;\n$/);
    assert.match(buildTemplate('select', 't', columns, ident), /LIMIT 100;\n$/);
  });
});

describe('dumps and imports', () => {
  test('dumpInserts: chunks of 250 rows, NULL, hex and text', () => {
    const rows = Array.from({ length: 251 }, (_, i) => [String(i), i === 0 ? null : i === 1 ? { hex: 'ff' } : "a'b"]);
    const sql = dumpInserts('"t"', '"', ['n', 'v'], rows, standardLiteral, (h) => `'\\x${h}'`, 'OVERRIDING SYSTEM VALUE');
    assert.equal(sql.match(/INSERT INTO "t" \("n", "v"\) OVERRIDING SYSTEM VALUE VALUES/g)?.length, 2);
    assert.match(sql, /\('0', NULL\)/);
    assert.match(sql, /\('1', '\\xff'\)/);
    assert.match(sql, /\('2', 'a''b'\)/);
    assert.equal(dumpInserts('"t"', '"', ['n'], [], standardLiteral, (h) => h), '');
  });

  test('batch sizes and INSERT placeholders', () => {
    assert.equal(importBatchRows(65535, 10), 1000);
    assert.equal(importBatchRows(2100, 7), 300);
    assert.equal(importBatchRows(10, 50), 1);
    assert.equal(buildInsertBatch('"t"', '"', ['a', 'b'], 2, (n) => `$${n}`), 'INSERT INTO "t" ("a", "b") VALUES ($1, $2), ($3, $4)');
  });

  async function* rowsOf(n: number): AsyncIterable<ImportRow> {
    for (let i = 0; i < n; i++) yield { line: i + 2, values: [String(i)] };
  }

  test('importRowsWith: batches, then a failing batch is retried row by row and names the line', async () => {
    const log: string[] = [];
    const ops = {
      batchRows: 3,
      begin: async () => void log.push('begin'),
      commit: async () => void log.push('commit'),
      rollback: async () => void log.push('rollback'),
      savepoint: async () => {},
      rollbackToSavepoint: async () => {},
      releaseSavepoint: async () => {},
      deleteAll: async () => 9,
      insert: async (rows: ImportRow[]) => {
        if (rows.some((r) => r.values[0] === '4')) throw new Error('bad value');
        log.push(`insert ${rows.length}`);
      },
    };
    assert.deepEqual(await importRowsWith(rowsOf(4), { deleteFirst: true }, { ...ops, insert: async (r) => void log.push(`insert ${r.length}`) }), { inserted: 4, deleted: 9 });
    assert.deepEqual(log, ['begin', 'insert 3', 'insert 1', 'commit']);
    log.length = 0;
    await assert.rejects(importRowsWith(rowsOf(6), { deleteFirst: false }, ops), (err: unknown) => err instanceof ImportError && err.line === 6);
    assert.equal(log.at(-1), 'rollback');
  });
});

describe('runEach', () => {
  test('stops at the first error, keeps earlier results, caps rows', async () => {
    const big = Array.from({ length: MAX_ROWS + 5 }, (_, i) => [i]);
    const results = await runEach(['a', 'b', 'c'], async (sql) => {
      if (sql === 'b') throw new Error('boom');
      return { columns: ['n'], rows: big };
    });
    assert.equal(results.length, 2);
    assert.equal(results[0].rows.length, MAX_ROWS);
    assert.equal(results[0].truncated, true);
    assert.equal(results[1].error, 'boom');
  });

  test('partial results of a failing statement are kept before its error', async () => {
    const results = await runEach(['batch'], async () => {
      throw new PartialResults([{ columns: ['a'], rows: [[1]] }], new Error('second failed'));
    });
    assert.deepEqual(
      results.map((r) => r.error ?? r.rows),
      [[['1']], 'second failed'],
    );
  });

  test('Cancel: the database’s own cancel error says Cancelled, and nothing after it runs', async () => {
    const controller = new AbortController();
    const ran: string[] = [];
    let asked = 0;
    const slow = (sql: string) => {
      ran.push(sql);
      if (sql !== 'slow') return Promise.resolve({ columns: [], rows: [] });
      setTimeout(() => controller.abort(), 5);
      return new Promise<never>((_, reject) => setTimeout(() => reject(new Error('canceling statement due to user request')), 30));
    };
    const results = await runEach(['slow', 'next'], slow, {
      signal: controller.signal,
      cancel: async () => void asked++,
      isCancelError: (e) => /canceling/.test(errorMessage(e)),
    });
    assert.equal(asked, 1);
    assert.deepEqual(ran, ['slow']);
    assert.equal(results.at(-1)?.error, CANCELLED);
  });

  test('without a cancel request the same error is an ordinary error', async () => {
    const results = await runEach(['slow'], () => Promise.reject(new Error('canceling statement due to user request')), {
      signal: new AbortController().signal,
      cancel: async () => {},
      isCancelError: () => true,
    });
    assert.equal(results[0].error, 'canceling statement due to user request');
  });

  test('the timeout cancels a statement that runs too long', async () => {
    let cancelled = false;
    const results = await runEach(
      ['slow', 'never'],
      (sql) =>
        sql === 'slow'
          ? new Promise((_, reject) => setTimeout(() => reject(new Error('cancelled by server')), 80))
          : Promise.resolve({ columns: [], rows: [] }),
      { timeoutMs: 20, cancel: async () => void (cancelled = true), isCancelError: () => true },
    );
    assert.equal(cancelled, true);
    assert.equal(results.length, 1);
    assert.match(results[0].error!, /0\.02 s|timeout|longer/i);
  });

  test('an aborted signal before a statement runs nothing more', async () => {
    const controller = new AbortController();
    controller.abort();
    const results = await runEach(['a'], async () => ({ columns: [], rows: [] }), { signal: controller.signal, cancel: async () => {}, isCancelError: () => false });
    assert.equal(results[0].error, CANCELLED);
  });
});

describe('small formatters', () => {
  test('bytes, durations and tree schema order', () => {
    assert.equal(formatBytes(512), '512 bytes');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatDuration(59), '0m 59s');
    assert.equal(formatDuration(3 * 86400 + 4 * 3600 + 12 * 60), '3d 4h 12m');
    assert.deepEqual(
      treeSchemas(['pg_catalog', 'zeta', 'public', 'alpha'], 'public', (n) => n.startsWith('pg_')).map((s) => s.name),
      ['public', 'alpha', 'zeta', 'pg_catalog'],
    );
  });
});
