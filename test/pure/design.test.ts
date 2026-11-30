import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createSqlDriver, TABLE_FEATURES } from '../../src/drivers';
import { diffDesign } from '../../src/design/diff';
import { checkDesign, parseDesign, singleFragment, withServerFields, type ColumnDesign, type TableDesign } from '../../src/design/model';
import { changeNotes } from '../../src/design/notes';
import type { SqlDbType } from '../../src/types';

const col = (key: string, name: string, type: string, extra: Partial<ColumnDesign> = {}): ColumnDesign => ({
  key,
  name,
  type,
  nullable: true,
  default: '',
  primaryKey: false,
  autoIncrement: false,
  comment: '',
  ...extra,
});

const orders = (): TableDesign => ({
  name: 'orders',
  comment: '',
  columns: [col('k1', 'id', 'integer', { primaryKey: true, nullable: false }), col('k2', 'status', 'varchar(20)'), col('k3', 'total', 'numeric(10,2)')],
  indexes: [{ name: 'orders_status', columns: ['status'], unique: false }],
  foreignKeys: [],
  checks: [{ name: 'positive', expression: 'total >= 0' }],
});

describe('designs from the form are checked before any SQL', () => {
  test('one fragment only: a ; outside quotes is refused', () => {
    assert.equal(singleFragment("'a;b'", 'postgres'), true);
    assert.equal(singleFragment('1; DROP TABLE t', 'postgres'), false);
    assert.equal(singleFragment('1;', 'postgres'), false);
    assert.equal(singleFragment("now() -- it's; fine", 'postgres'), true);
  });

  test('checkDesign names each problem by its field', () => {
    const d = orders();
    d.columns.push(col('k4', 'Status', 'text'), col('k5', 'x', ''), col('k6', 'y', 'int', { default: '1; DROP TABLE t' }));
    d.indexes.push({ name: 'i', columns: ['nope'], unique: false });
    d.checks.push({ name: 'c', expression: '' });
    const errors = checkDesign(d, TABLE_FEATURES.postgres, 'postgres');
    assert.match(errors['columns.3.name'], /already called/);
    assert.match(errors['columns.4.type'], /required/);
    assert.match(errors['columns.5.default'], /can’t contain ;/);
    assert.match(errors['indexes.1.columns'], /isn’t in this table/);
    assert.match(errors['checks.1.expression'], /Type a condition/);
    assert.deepEqual(checkDesign(orders(), TABLE_FEATURES.postgres, 'postgres'), {});
  });

  test('SQLite auto-increment needs a single INTEGER primary key', () => {
    const d = orders();
    d.columns[0] = { ...d.columns[0], type: 'bigint', autoIncrement: true };
    assert.ok(checkDesign(d, TABLE_FEATURES.sqlite, 'sqlite')['columns.0.autoIncrement']);
  });

  test('parseDesign keeps only known fields; server-only fields come from the original', () => {
    const raw = { ...orders(), primaryKeyName: 'evil', preserved: { triggers: ['DROP TABLE x'], indexes: [] }, columns: orders().columns.map((c) => ({ ...c, generated: true, defaultName: 'x' })) };
    const parsed = parseDesign(raw)!;
    assert.equal('primaryKeyName' in parsed, false);
    assert.equal(parsed.columns.some((c) => 'generated' in c || 'defaultName' in c), false);
    assert.equal(parseDesign({ name: 1 }), undefined);
    const original: TableDesign = { ...orders(), primaryKeyName: 'orders_pkey', columns: [...orders().columns.map((c) => (c.key === 'k2' ? { ...c, defaultName: 'DF_orders_status' } : c)), col('g', 'sum', 'int', { generated: true })] };
    const merged = withServerFields(parsed, original);
    assert.equal(merged.primaryKeyName, 'orders_pkey');
    assert.equal(merged.columns.find((c) => c.key === 'k2')?.defaultName, 'DF_orders_status');
    assert.equal(merged.columns.at(-1)?.generated, true);
  });
});

describe('diffDesign', () => {
  test('a renamed column stays a rename, and its index isn’t changed', () => {
    const after = orders();
    after.columns[1] = { ...after.columns[1], name: 'state' };
    after.indexes[0] = { ...after.indexes[0], columns: ['state'] };
    assert.deepEqual(
      diffDesign(orders(), after).map((c) => c.kind),
      ['renameColumn'],
    );
  });

  test('added, dropped and altered columns, keys and checks', () => {
    const after = orders();
    after.columns = after.columns.filter((c) => c.key !== 'k3');
    after.columns[1] = { ...after.columns[1], type: 'text', nullable: false };
    after.columns.push(col('k9', 'note', 'text'));
    after.checks = [];
    const changes = diffDesign(orders(), after);
    const kinds = changes.map((c) => c.kind);
    for (const k of ['dropColumn', 'alterColumn', 'addColumn', 'dropCheck']) assert.ok(kinds.includes(k as never), k);
    const alter = changes.find((c) => c.kind === 'alterColumn');
    assert.ok(alter && alter.kind === 'alterColumn' && alter.type && alter.nullable && !alter.default);
    const notes = changeNotes(changes, () => 3).map((n) => n.text);
    assert.ok(notes.some((t) => /Dropping total deletes its data/.test(t)));
    assert.ok(notes.some((t) => /status has 3 NULL values/.test(t)));
  });

  test('generated columns are never part of a change', () => {
    const before = { ...orders(), columns: [...orders().columns, col('g', 'sum', 'int', { generated: true })] };
    const after = { ...orders(), columns: [...orders().columns, col('g', 'sum', 'bigint', { generated: true })] };
    assert.deepEqual(diffDesign(before, after), []);
  });
});

describe('DDL from each database’s pure builders (no connection)', () => {
  const configs: Record<SqlDbType, Record<string, unknown>> = {
    postgres: { host: 'h', database: 'd' },
    mysql: { host: 'h', database: 'd' },
    sqlite: { filePath: '/tmp/none.sqlite' },
    sqlserver: { host: 'h', database: 'd' },
    oracle: { host: 'h', database: 'FREEPDB1' },
  };
  for (const type of Object.keys(configs) as SqlDbType[]) {
    test(`${type}: CREATE TABLE, rename, drop — never CASCADE`, () => {
      const d = createSqlDriver({ id: 't', name: 't', type, ...configs[type] } as never, undefined);
      const create = d.createTableSql(orders()).join('\n');
      assert.match(create, /CREATE TABLE/i);
      assert.match(create, /orders/);
      assert.match(create, /total >= 0/);
      const table = { name: 'orders', kind: 'table' as const };
      assert.match(d.renameTableSql(table, 'orders2'), /orders2/);
      assert.doesNotMatch(d.dropSql(table), /CASCADE/i);
      const after = orders();
      after.columns.push(col('k9', 'note', 'varchar(10)'));
      const alter = d.alterTableSql(orders(), after, diffDesign(orders(), after));
      assert.ok(alter.statements.join('\n').includes('note'));
    });
  }
});
