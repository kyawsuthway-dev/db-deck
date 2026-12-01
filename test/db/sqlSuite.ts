// The tests every SQL database runs against its Docker test database: browsing the seed (read only), queries, table
// pages, edits with the conflict check, dump → restore (through Run SQL File's runScript), Import CSV, table design, Cancel, read-only
// connections and the tools. Writes go only to tables this run creates in the test schema, dropped at the end.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { createSqlDriver, type SqlConnectionConfig } from '../../src/drivers';
import { CANCELLED, ChangeConflict, ImportError } from '../../src/drivers/common';
import { diffDesign } from '../../src/design/diff';
import type { ColumnDesign, TableDesign } from '../../src/design/model';
import { writeDump } from '../../src/transfer/dumpWriter';
import { analyzeScript } from '../../src/transfer/script';
import type { Driver, ImportRow, SqlDbType, TableInfo } from '../../src/types';
import { cleanup, RUN, service, within } from '../helpers';

export interface SqlSuite {
  label: string;
  type: SqlDbType;
  config: SqlConnectionConfig;
  password: string | undefined;
  /** Where the service listens (undefined: a file, always there). */
  server?: { host: string; port: number; start: string };
  /** Makes the test schema exist (CREATE … IF NOT EXISTS), and the `schema` tables in it get. */
  prepare?: (d: Driver) => Promise<void>;
  schema?: string;
  /** The driver tests write with, when not the seed's own (Oracle: the test user). */
  writer?: () => Driver;
  /** Type names for the test table: integer key, text, exact decimal. */
  types: { int: string; text: string; decimal: string };
  /** A statement that runs for several seconds, for Cancel. */
  slow: string;
  /** Explain Analyze is offered. */
  analyze: boolean;
  /** Cancel stops a statement while it runs (not SQLite, which checks between statements). */
  cancel: boolean;
}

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

export function sqlSuite(s: SqlSuite): void {
  // A server's tests are skipped when it isn't running; SQLite's (a file) always run.
  const test = s.server ? service(s.label, s.server.host, s.server.port, s.server.start).test : nodeTest;
  const later = cleanup();
  const open = (extra: Partial<SqlConnectionConfig> = {}) => {
    const d = createSqlDriver({ ...s.config, ...extra } as SqlConnectionConfig, s.password);
    later(() => d.close());
    return d;
  };
  let reader: Driver | undefined;
  let writer: Driver | undefined;
  const read = () => (reader ??= open());
  const write = () => {
    if (!writer) {
      writer = s.writer ? s.writer() : read();
      if (s.writer) later(() => writer!.close());
    }
    return writer;
  };
  const table = (name: string): TableInfo => ({ name: `t_${RUN}_${name}`, kind: 'table', ...(s.schema ? { schema: s.schema } : {}) });
  const design = (t: TableInfo): TableDesign => ({
    ...(t.schema ? { schema: t.schema } : {}),
    name: t.name,
    comment: '',
    columns: [col('id', s.types.int, { primaryKey: true, nullable: false }), col('name', s.types.text), col('amount', s.types.decimal)],
    indexes: [],
    foreignKeys: [],
    checks: [],
  });
  let prepared: Promise<void> | undefined;
  /** A table this run creates (dropped at the end: only tables the run made). */
  const create = async (name: string): Promise<TableInfo> => {
    const d = write();
    await (prepared ??= s.prepare ? s.prepare(d) : Promise.resolve());
    const t = table(name);
    await d.runScript(d.createTableSql(design(t)), { transaction: false });
    later(() => d.runScript([d.dropSql(t)], { transaction: false }));
    return t;
  };
  // Amounts as numbers: SQLite's NUMERIC stores 1.50 as 1.5 (exact value text is each database's own test).
  const rowsOf = async (d: Driver, t: TableInfo) =>
    (await d.selectPage(t, { limit: 100, offset: 0, orderBy: [{ column: 'id', direction: 'asc' }] })).rows.map(([id, name, amount]) => [id, name, amount === null ? null : Number(amount)]);

  test(`${s.label}: connects; a wrong password is refused`, async () => {
    await read().connect();
    if (s.server) {
      const wrong = createSqlDriver(s.config, 'not-the-password');
      later(() => wrong.close());
      await assert.rejects(wrong.connect());
    }
  });

  test(`${s.label}: browses the seed (customers, orders, paid_orders)`, async () => {
    const d = read();
    const tables = await d.listTables();
    const names = tables.map((t) => t.name.toLowerCase());
    for (const n of ['customers', 'orders']) assert.ok(names.includes(n), n);
    assert.equal(tables.find((t) => t.name.toLowerCase() === 'paid_orders')?.kind, 'view');
    const customers = tables.find((t) => t.name.toLowerCase() === 'customers')!;
    const columns = await d.listColumns(customers);
    assert.equal(columns.find((c) => c.name.toLowerCase() === 'id')?.primaryKey, true);
    assert.match(await d.objectDdl(customers), /customers/i);
    const diagram = await d.schemaDiagram();
    assert.ok(diagram.foreignKeys.some((f) => f.table.toLowerCase() === 'orders' && f.refTable.toLowerCase() === 'customers'));
  });

  test(`${s.label}: runs statements until the first error`, async () => {
    const d = read();
    const results = await d.query('SELECT name FROM customers ORDER BY id;\nSELECT * FROM no_such_table_here;\nSELECT 1 FROM customers');
    assert.equal(results.length, 2);
    assert.ok(results[0].rows.length >= 3);
    assert.ok(results[1].error);
  });

  test(`${s.label}: table pages filter, sort and count; a second statement in the filter is refused`, async () => {
    const d = read();
    const orders = (await d.listTables()).find((t) => t.name.toLowerCase() === 'orders')!;
    // Column names as the database reports them (Oracle: upper case).
    const name = async (lower: string) => (await d.listColumns(orders)).find((c) => c.name.toLowerCase() === lower)!.name;
    const page = await d.selectPage(orders, { limit: 2, offset: 0, orderBy: [{ column: await name('total'), direction: 'desc' }] });
    assert.equal(page.rows.length, 2);
    const paid = `${d.filterIdentifier(await name('status'))} = 'paid'`;
    const filtered = await d.selectPage(orders, { limit: 10, offset: 0, orderBy: [] }, paid);
    assert.ok(filtered.rows.length >= 1);
    assert.equal(await d.countRows(orders, paid), String(filtered.rows.length));
    await assert.rejects(d.countRows(orders, '1=1; DELETE FROM orders'), /single condition/);
    // A table page reports it as the page's error (or throws it, depending on the driver).
    const bad = await d.selectPage(orders, { limit: 1, offset: 0, orderBy: [] }, '1=1; DELETE FROM orders').catch((e: Error) => ({ error: e.message }));
    assert.match(String(bad.error), /single condition/);
  });

  test(`${s.label}: edits apply in one transaction and a concurrent change is a conflict`, async () => {
    const d = write();
    const t = await create('edit');
    await d.applyChanges(
      d.changeStatements(t, [
        { kind: 'insert', values: [{ column: 'id', value: '1' }, { column: 'name', value: "O'Neil" }, { column: 'amount', value: '1.50' }] },
        { kind: 'insert', values: [{ column: 'id', value: '2' }, { column: 'name', value: null }, { column: 'amount', value: '2.00' }] },
      ]),
    );
    assert.deepEqual(await rowsOf(d, t), [
      ['1', "O'Neil", 1.5],
      ['2', null, 2],
    ]);
    // NULL-safe: the original NULL still matches.
    await d.applyChanges(d.changeStatements(t, [{ kind: 'update', key: [{ column: 'id', value: '2' }], set: [{ column: 'name', value: 'Bo', original: null, check: true }] }]));
    // Someone else changes row 1 (each save runs on its own connection); a save that read the old value then matches
    // nothing, and its other change (the delete) isn't kept either.
    await d.applyChanges(d.changeStatements(t, [{ kind: 'update', key: [{ column: 'id', value: '1' }], set: [{ column: 'name', value: 'Other', original: "O'Neil", check: true }] }]));
    await assert.rejects(
      d.applyChanges(
        d.changeStatements(t, [
          { kind: 'delete', key: [{ column: 'id', value: '2' }] },
          { kind: 'update', key: [{ column: 'id', value: '1' }], set: [{ column: 'name', value: 'Mine', original: "O'Neil", check: true }] },
        ]),
      ),
      ChangeConflict,
    );
    assert.deepEqual(await rowsOf(d, t), [
      ['1', 'Other', 1.5],
      ['2', 'Bo', 2],
    ]);
  });

  test(`${s.label}: a dump restores the same rows`, async () => {
    const d = write();
    const t = await create('dump');
    await d.applyChanges(
      d.changeStatements(
        t,
        Array.from({ length: 30 }, (_, i) => ({ kind: 'insert' as const, values: [{ column: 'id', value: String(i + 1) }, { column: 'name', value: i % 3 ? `n'${i}\n;` : null }, { column: 'amount', value: `${i}.25` }] })),
      ),
    );
    const before = await rowsOf(d, t);
    let text = '';
    await writeDump(d, { tables: [t], views: [], content: 'all', header: '', write: async (chunk) => void (text += chunk) });
    await d.runScript([d.dropSql(t)], { transaction: false });
    await d.runScript(analyzeScript(text, s.type).statements.map((x) => x.sql), { transaction: true });
    assert.deepEqual(await rowsOf(d, t), before);
  });

  test(`${s.label}: Import CSV names the failing line and keeps nothing`, async () => {
    const d = write();
    const t = await create('import');
    async function* rows(bad: boolean): AsyncIterable<ImportRow> {
      // A repeated key fails in every database (SQLite would take any text as a number).
      for (let i = 1; i <= 5; i++) yield { line: i + 1, values: [bad && i === 4 ? '1' : String(i), `row ${i}`, `${i}.5`] };
    }
    await assert.rejects(d.importRows(t, ['id', 'name', 'amount'], rows(true), { deleteFirst: false }), (e: unknown) => e instanceof ImportError && e.line === 5);
    assert.deepEqual(await rowsOf(d, t), []);
    assert.equal((await d.importRows(t, ['id', 'name', 'amount'], rows(false), { deleteFirst: false })).inserted, 5);
    assert.equal((await rowsOf(d, t)).length, 5);
  });

  test(`${s.label}: Design Table reads the same table the same way, and adds a column`, async () => {
    const d = write();
    const t = await create('design');
    const before = await d.readDesign(t);
    assert.equal(JSON.stringify(await d.readDesign(t)), JSON.stringify(before));
    const after: TableDesign = { ...before, columns: [...before.columns, col('note', s.types.text)] };
    const { statements } = d.alterTableSql(before, after, diffDesign(before, after));
    await d.runScript(statements, { transaction: false });
    assert.ok((await d.listColumns(t)).some((c) => c.name.toLowerCase() === 'note'));
  });

  test(`${s.label}: Cancel stops a running statement and nothing after it runs`, async (t) => {
    if (!s.cancel) {
      t.skip(`${s.label} can't stop a statement once it runs`);
      return;
    }
    const d = open();
    await d.connect();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    const results = await within(8000, 'the cancelled statement', d.query(`${s.slow};\nSELECT 1 FROM customers`, { signal: controller.signal })).finally(() => clearTimeout(timer));
    assert.equal(results.length, 1);
    assert.equal(results[0].error, CANCELLED);
    // The connection still works afterwards.
    assert.ok(!(await d.query('SELECT 1 FROM customers'))[0].error);
  });

  test(`${s.label}: a read-only connection refuses writes`, async () => {
    const d = open({ readOnly: true });
    const results = await d.query('UPDATE orders SET status = status WHERE 1 = 0');
    assert.ok(results[0].error, 'the write ran');
  });

  test(`${s.label}: Explain and the Server panel's reads`, async () => {
    const d = read();
    const plan = await d.explain('SELECT * FROM orders', false);
    assert.ok(plan.plan.label && plan.raw);
    if (s.analyze) assert.ok((await d.explain('SELECT * FROM orders', true)).plan);
    else await assert.rejects(d.explain('SELECT * FROM orders', true));
    assert.ok((await d.serverStatus()).length > 0);
    assert.ok((await d.serverSettings()).length > 0);
  });
}
