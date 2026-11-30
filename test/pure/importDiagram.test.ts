import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkLayout, mergeLayout, relations } from '../../src/diagram/model';
import { assembleDiagram } from '../../src/drivers/common';
import { CsvParser, detectDelimiter, parseCsv } from '../../src/import/csv';
import { autoMap, checkMapping, importTargets, normalizeName } from '../../src/import/mapping';
import type { ColumnInfo } from '../../src/types';

describe('CSV', () => {
  const opts = { delimiter: ',', nullEmpty: true };

  test('quotes, escaped quotes, newlines in fields, blank lines, line numbers', () => {
    const records = parseCsv('id,note\r\n1,"a, ""b""\nc"\n\n2,plain\n', opts);
    assert.deepEqual(records, [
      { line: 1, fields: ['id', 'note'] },
      { line: 2, fields: ['1', 'a, "b"\nc'] },
      { line: 5, fields: ['2', 'plain'] },
    ]);
  });

  test('empty unquoted is NULL, quoted "" is the empty string (export round-trips)', () => {
    assert.deepEqual(parseCsv('a,"",b\n', opts)[0].fields, ['a', '', 'b']);
    assert.deepEqual(parseCsv(',x\n', opts)[0].fields, [null, 'x']);
    assert.deepEqual(parseCsv(',x\n', { ...opts, nullEmpty: false })[0].fields, ['', 'x']);
  });

  test('chunks split anywhere give the same records, \\r\\n across chunks included', () => {
    const text = 'a,"b\r\nc"\r\n1,2\r\n';
    const whole = parseCsv(text, opts);
    for (let cut = 1; cut < text.length; cut++) {
      const p = new CsvParser(opts);
      assert.deepEqual([...p.push(text.slice(0, cut)), ...p.push(text.slice(cut)), ...p.end()], whole, `cut at ${cut}`);
    }
  });

  test('delimiter detection ignores delimiters inside quotes', () => {
    assert.equal(detectDelimiter('a;b;c\n1;"x,y";3\n'), ';');
    assert.equal(detectDelimiter('a\tb\n1\t2\n'), '\t');
    assert.equal(detectDelimiter('single\n'), ',');
  });
});

describe('CSV → table mapping', () => {
  const cols: ColumnInfo[] = [
    { name: 'id', type: 'integer', nullable: false, primaryKey: true, hasDefault: true },
    { name: 'first_name', type: 'text', nullable: false, primaryKey: false },
    { name: 'photo', type: 'bytea', nullable: true, primaryKey: false },
    { name: 'total', type: 'numeric', nullable: true, primaryKey: false, generated: true },
  ];

  test('binary and generated columns aren’t targets; headers match loosely', () => {
    const targets = importTargets(cols);
    assert.deepEqual(
      targets.map((c) => c.name),
      ['id', 'first_name'],
    );
    assert.equal(normalizeName('﻿First Name'), normalizeName('first_name'));
    assert.deepEqual(autoMap(3, ['First-Name', 'ID', 'other'], targets), ['first_name', 'id', null]);
    assert.deepEqual(autoMap(3, undefined, targets), ['id', 'first_name', null]);
  });

  test('checks: nothing mapped, duplicates, required columns left out', () => {
    const targets = importTargets(cols);
    assert.ok(checkMapping([null, null], targets).errors.length);
    assert.ok(checkMapping(['id', 'id'], targets).errors.some((e) => /Two CSV columns/.test(e)));
    assert.ok(checkMapping(['id'], targets).warnings.some((w) => /first_name/.test(w)));
    assert.deepEqual(checkMapping(['first_name'], targets).errors, []);
  });
});

describe('ER diagram model', () => {
  const diagram = assembleDiagram(
    [
      { table: 'orders', name: 'id', type: 'int', nullable: false },
      { table: 'orders', name: 'customer_id', type: 'int', nullable: true },
      { table: 'customers', name: 'id', type: 'int', nullable: false },
      { table: 'profiles', name: 'customer_id', type: 'int', nullable: false },
    ],
    [
      { table: 'orders', key: 'pk', primary: true, column: 'id' },
      { table: 'customers', key: 'pk', primary: true, column: 'id' },
      { table: 'profiles', key: 'pk', primary: true, column: 'customer_id' },
    ],
    [
      { table: 'orders', name: 'fk_o', column: 'customer_id', refTable: 'customers', refColumn: 'id' },
      { table: 'profiles', name: 'fk_p', column: 'customer_id', refTable: 'customers', refColumn: 'id' },
    ],
  );

  test('relations: many / one and optional ends', () => {
    const r = Object.fromEntries(relations(diagram).map((x) => [x.name, x]));
    assert.equal(r.fk_o.one, false);
    assert.equal(r.fk_o.optional, true);
    assert.equal(r.fk_p.one, true);
    assert.equal(r.fk_p.optional, false);
  });

  test('a saved layout keeps only tables that still exist', () => {
    const { layout, unplaced } = mergeLayout(
      { positions: { orders: { x: 1, y: 2 }, gone: { x: 0, y: 0 } }, groups: [{ id: 'g', name: 'G', color: 'blue', tables: ['gone'] }], colors: { gone: 'red' } },
      diagram,
    );
    assert.deepEqual(Object.keys(layout.positions), ['orders']);
    assert.deepEqual(layout.groups, []);
    assert.equal(layout.colors, undefined);
    assert.deepEqual(unplaced.sort(), ['customers', 'profiles']);
  });

  test('a layout from the page is refused unless every field is valid', () => {
    const tables = new Set(['orders', 'customers']);
    const good = { positions: { orders: { x: 10, y: -5 } }, groups: [{ id: 'g-1', name: 'Sales', color: 'green', tables: ['orders'] }], view: { x: 0, y: 0, zoom: 1 } };
    assert.ok(checkLayout(good, tables));
    assert.equal(checkLayout({ ...good, positions: { nope: { x: 1, y: 1 } } }, tables), undefined);
    assert.equal(checkLayout({ ...good, positions: { orders: { x: Infinity, y: 1 } } }, tables), undefined);
    assert.equal(checkLayout({ ...good, groups: [{ id: 'g', name: 'x', color: 'url(evil)', tables: ['orders'] }] }, tables), undefined);
    assert.equal(checkLayout({ ...good, groups: [{ id: '../x', name: 'x', color: 'red', tables: ['orders'] }] }, tables), undefined);
  });
});
