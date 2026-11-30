import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildRowChanges, describeChanges, InvalidChanges, isApproximateType, isTextComparedType, type EditContext } from '../../src/edit/changes';
import { columnIndexes, delimitedLine, isBinaryType, pickColumns, streamFormat, toDelimited, toJson, uniqueKeys, UTF8_BOM } from '../../src/export/formats';
import { analyzeScript } from '../../src/transfer/script';

describe('table edits from the grid (untrusted input)', () => {
  const page: EditContext = {
    columns: ['id', 'name', 'price', 'blob', 'doc'],
    rows: [
      ['1', 'Ann', '1.5', '0xff', '{"a":1}'],
      ['2', null, '2.5', '0x00', null],
    ],
    key: ['id'],
    readOnly: new Set(['blob']),
    approximate: new Set(['price']),
    asText: new Set(['doc']),
  };

  test('originals and keys come from the page, not the webview', () => {
    const changes = buildRowChanges(
      {
        updates: [
          { row: 0, col: 1, value: 'Bob' },
          { row: 0, col: 2, value: '9' },
          { row: 0, col: 4, value: '{}' },
          { row: 1, col: 1, value: null }, // same as the original: no change
        ],
        deletes: [1],
        inserts: [[{ col: 1, value: 'New' }]],
      },
      page,
    );
    assert.equal(describeChanges(changes), '1 update, 1 insert, 1 delete');
    const update = changes.find((c) => c.kind === 'update');
    assert.ok(update && update.kind === 'update');
    assert.deepEqual(update.key, [{ column: 'id', value: '1' }]);
    assert.deepEqual(
      update.set.map((s) => [s.column, s.original, s.check, s.asText ?? false]),
      [
        ['name', 'Ann', true, false],
        ['price', '1.5', false, false],
        ['doc', '{"a":1}', true, true],
      ],
    );
  });

  test('refuses read-only columns, unknown rows and columns, and malformed values', () => {
    const bad = (input: unknown, re: RegExp) => assert.throws(() => buildRowChanges(input, page), (e: unknown) => e instanceof InvalidChanges && re.test(e.message));
    bad({ updates: [{ row: 0, col: 3, value: 'x' }] }, /can’t be edited/);
    bad({ updates: [{ row: 9, col: 1, value: 'x' }] }, /isn’t on this page/);
    bad({ updates: [{ row: 0, col: 99, value: 'x' }] }, /unknown column/);
    bad({ updates: [{ row: 0, col: 1, value: 5 }] }, /malformed/);
    bad({ updates: 'nope' }, /malformed/);
    assert.throws(() => buildRowChanges({ deletes: [0] }, { ...page, key: [] }), /primary key/);
  });

  test('approximate and text-compared types', () => {
    assert.equal(isApproximateType('double precision'), true);
    assert.equal(isApproximateType('numeric(10,2)'), false);
    assert.equal(isTextComparedType('json'), true);
    assert.equal(isTextComparedType('jsonb'), false);
  });
});

describe('export and copy formats', () => {
  test('CSV: NULL empty, empty string quoted, quotes doubled, CRLF lines', () => {
    assert.equal(delimitedLine([null, '', 'a,b', 'say "hi"', 'x\ny', 'plain'], ','), ',"","a,b","say ""hi""","x\ny",plain');
    assert.equal(toDelimited(['a', 'b'], [['1', null]], '\t', true), 'a\tb\r\n1\t');
  });

  test('JSON: values stay strings, repeated names made unique', () => {
    assert.deepEqual(uniqueKeys(['id', 'id', 'id_2', 'id']), ['id', 'id_2', 'id_2_2', 'id_3']);
    assert.equal(toJson(['n', 'n'], [['9007199254740993', null]]), '[\n  {"n":"9007199254740993","n_2":null}\n]');
    assert.equal(toJson(['n'], []), '[]');
  });

  test('streamed files: CSV with a byte order mark, JSON across batches, SQL needs a table', () => {
    const csv = streamFormat('csv');
    assert.equal(csv.start(['a']), `${UTF8_BOM}a\r\n`);
    const json = streamFormat('json');
    const text = json.start(['a']) + json.rows([['1']]) + json.rows([['2']]) + json.end();
    assert.deepEqual(JSON.parse(text), [{ a: '1' }, { a: '2' }]);
    const empty = streamFormat('json');
    assert.deepEqual(JSON.parse(empty.start(['a']) + empty.end()), []);
    assert.throws(() => streamFormat('sql'), /needs a table/);
  });

  test('visible columns from the webview are checked', () => {
    assert.deepEqual(columnIndexes([2, 0], 3), [2, 0]);
    assert.equal(columnIndexes([3], 3), undefined);
    assert.equal(columnIndexes('x', 3), undefined);
    assert.deepEqual(pickColumns([['a', 'b', 'c']], [2, 0]), [['c', 'a']]);
    assert.equal(isBinaryType('bytea'), true);
    assert.equal(isBinaryType('LONG RAW'), true);
    assert.equal(isBinaryType('text'), false);
  });
});

describe('Run SQL File: what a script does before it runs', () => {
  test('statements with their lines, schema changes, own transactions', () => {
    const a = analyzeScript('-- setup\nCREATE TABLE t (a int);\n\nINSERT INTO t VALUES (1);\nBEGIN;\nUPDATE t SET a = 2;\nCOMMIT;', 'postgres');
    assert.deepEqual(
      a.statements.map((s) => s.line),
      [2, 4, 5, 6, 7],
    );
    assert.equal(a.schemaChanges, true);
    assert.equal(a.ownTransactions, true);
    assert.equal(analyzeScript('INSERT INTO t VALUES (1);', 'mysql').ownTransactions, false);
  });

  test('MySQL DELIMITER is detected, not split', () => {
    assert.equal(analyzeScript('DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;', 'mysql').delimiter, true);
  });

  test('SQL Server: one statement per GO batch, transactions anywhere in a batch', () => {
    const a = analyzeScript('CREATE TABLE t (a int)\nGO\nBEGIN TRAN\nINSERT INTO t VALUES (1)\nCOMMIT\nGO', 'sqlserver');
    assert.equal(a.statements.length, 2);
    assert.equal(a.statements[1].line, 3);
    assert.equal(a.ownTransactions, true);
  });

  test('Oracle: SQL*Plus commands skipped and listed, EXEC as a block, @file refused', () => {
    const a = analyzeScript('SET SERVEROUTPUT ON\nPROMPT hi\nEXEC p(1)\nSELECT 1 FROM dual;\n@other.sql', 'oracle');
    assert.deepEqual(a.skipped.sort(), ['@', 'PROMPT', 'SET']);
    assert.ok(a.statements.some((s) => s.sql === 'BEGIN p(1); END;'));
    assert.equal(a.includes, true);
  });
});
