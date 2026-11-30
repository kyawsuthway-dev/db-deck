import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildSync, compareSchemas, createOrder, defaultTicks, dropOrder, type Side, type SyncBuilder } from '../../src/compare/compare';
import { createSqlDriver, TABLE_FEATURES } from '../../src/drivers';
import { checkDesign, type ColumnDesign, type TableDesign } from '../../src/design/model';

const col = (name: string, type: string, extra: Partial<ColumnDesign> = {}): ColumnDesign => ({
  key: name,
  name,
  type,
  nullable: true,
  default: '',
  primaryKey: false,
  autoIncrement: false,
  comment: '',
  ...extra,
});
const table = (name: string, columns: ColumnDesign[], extra: Partial<TableDesign> = {}): TableDesign => ({ name, comment: '', columns, indexes: [], foreignKeys: [], checks: [], ...extra });

const customers = table('customers', [col('id', 'integer', { primaryKey: true, nullable: false }), col('name', 'text')]);
const ordersFk = (fkName: string) => ({ name: fkName, columns: ['customer_id'], refTable: 'customers', refColumns: ['id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' });

const from: Side = {
  defaultSchema: 'public',
  tables: [
    customers,
    table('orders', [col('id', 'integer', { primaryKey: true, nullable: false }), col('customer_id', 'integer'), col('total', 'numeric(10,2)')], { foreignKeys: [ordersFk('orders_customer_id_fkey')] }),
    table('audit', [col('id', 'integer')]),
  ],
};
const to: Side = {
  defaultSchema: 'public',
  tables: [
    customers,
    // A server-made FK name that differs, and a column to drop.
    table('orders', [col('id', 'integer', { primaryKey: true, nullable: false }), col('customer_id', 'integer'), col('old', 'text')], { foreignKeys: [ordersFk('fk_1')] }),
    table('legacy', [col('id', 'integer')]),
  ],
};

describe('Compare Structure', () => {
  test('statuses, drops unticked, server-made names aren’t differences', () => {
    const result = compareSchemas(from, to, {}, true);
    const status = Object.fromEntries(result.map((t) => [t.name, t.status]));
    assert.deepEqual(status, { audit: 'new', customers: 'same', legacy: 'onlyTarget', orders: 'changed' });
    const orders = result.find((t) => t.name === 'orders')!;
    assert.equal(orders.items.some((i) => /fk/i.test(i.label)), false);
    const ticks = defaultTicks(result);
    for (const t of result) for (const i of t.items) assert.equal(ticks[t.name].includes(i.id), !i.drop, `${t.name} ${i.label}`);
    assert.ok(orders.items.some((i) => i.drop && /old/.test(i.label)));
    assert.deepEqual(orders.addable, ['total']);
    assert.deepEqual(orders.droppable, ['old']);
  });

  test('a linked rename keeps the column (no drop + add)', () => {
    const result = compareSchemas(from, to, { orders: { total: 'old' } }, true);
    const orders = result.find((t) => t.name === 'orders')!;
    assert.ok(orders.items.some((i) => /rename/i.test(i.label)));
    assert.equal(orders.items.some((i) => i.drop && /old/.test(i.label)), false);
  });

  test('create parents before children, drop children before parents', () => {
    const child = table('child', [col('pid', 'integer')], { foreignKeys: [{ name: 'f', columns: ['pid'], refTable: 'parent', refColumns: ['id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }] });
    const parent = table('parent', [col('id', 'integer', { primaryKey: true })]);
    assert.deepEqual(
      createOrder([child, parent], to).ordered.map((t) => t.name),
      ['parent', 'child'],
    );
    assert.deepEqual(
      dropOrder([parent, child]).map((t) => t.name),
      ['child', 'parent'],
    );
  });

  test('the SQL holds only ticked items, built by the target driver', () => {
    const pg = createSqlDriver({ id: 't', name: 't', type: 'postgres', host: 'h', database: 'd' }, undefined);
    const builder: SyncBuilder = {
      createTableSql: (d) => pg.createTableSql(d),
      alterTableSql: (b, a, c) => pg.alterTableSql(b, a, c),
      dropSql: (t) => pg.dropSql(t),
      check: (d) => Object.values(checkDesign(d, TABLE_FEATURES.postgres, 'postgres'))[0],
    };
    const result = compareSchemas(from, to, {}, true);
    const plan = buildSync(from, to, {}, defaultTicks(result), builder, true);
    const sql = plan.statements.join('\n');
    assert.deepEqual(plan.created, ['audit']);
    assert.deepEqual(plan.dropped, []);
    assert.match(sql, /total/);
    assert.doesNotMatch(sql, /DROP/i);
    const everything = Object.fromEntries(result.map((t) => [t.name, t.items.map((i) => i.id)]));
    const withDrops = buildSync(from, to, {}, everything, builder, true);
    assert.deepEqual(withDrops.dropped, ['legacy']);
    assert.doesNotMatch(withDrops.statements.join('\n'), /CASCADE/i);
  });
});
