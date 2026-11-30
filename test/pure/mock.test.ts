import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ColumnDesign, TableDesign } from '../../src/design/model';
import { dateOf, dayNumber, email, randomInteger, seededRng, uuid, withSuffix } from '../../src/mock/generators';
import { checkInList, checkMock, generateRows, MockError, mockTable, typeInfo, type MockData } from '../../src/mock/plan';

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

const customers: TableDesign = {
  name: 'customers',
  comment: '',
  columns: [
    col('id', 'integer', { primaryKey: true, nullable: false, autoIncrement: true }),
    col('email', 'varchar(40)', { nullable: false }),
    col('first_name', 'varchar(20)'),
    col('status', 'varchar(10)'),
    col('country_id', 'integer'),
    col('signed_up', 'date'),
    col('ratio', 'numeric(4,2)'),
  ],
  indexes: [{ name: 'u_email', columns: ['email'], unique: true }],
  foreignKeys: [{ name: 'fk', columns: ['country_id'], refTable: 'countries', refColumns: ['id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }],
  checks: [{ name: 'c', expression: "status IN ('new', 'active', 'gone')" }],
};

const settingsOf = (t: ReturnType<typeof mockTable>) => t.columns.map((c) => c.setting);
/** Where a column is in a generated row: rows hold only the columns that aren't skipped. */
const position = (t: ReturnType<typeof mockTable>, name: string) => t.columns.filter((c) => c.setting.generator !== 'skip').findIndex((c) => c.name === name);
const noData = (t: ReturnType<typeof mockTable>, parents: string[][] = [['1'], ['2']]): MockData => ({
  existing: t.uniqueKeys.map(() => ({ rows: [], capped: false })),
  parents: t.foreignKeys.map(() => ({ rows: parents, capped: false })),
});

describe('mock data generators', () => {
  test('a seed repeats the same values', () => {
    const a = seededRng(42);
    const b = seededRng(42);
    assert.deepEqual([email(a), uuid(a)], [email(b), uuid(b)]);
    assert.match(uuid(seededRng(1)), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('integers stay in range even beyond 2^53', () => {
    const rng = seededRng(7);
    for (let i = 0; i < 200; i++) {
      const n = randomInteger(rng, 9007199254740990n, 9007199254740999n);
      assert.ok(n >= 9007199254740990n && n <= 9007199254740999n);
    }
  });

  test('dates and unique suffixes', () => {
    assert.equal(dateOf(dayNumber('2026-11-30')), '2026-11-30');
    assert.equal(withSuffix('ann@x.com', 3, 9).length <= 9, true);
  });
});

describe('the plan for a table', () => {
  test('types are read from the database’s type names', () => {
    assert.deepEqual(typeInfo('smallint'), { kind: 'integer', min: -32768n, max: 32767n });
    assert.equal(typeInfo('numeric(10,2)').scale, 2);
    assert.equal(typeInfo('varchar(20)').length, 20);
    assert.equal(typeInfo('timestamp with time zone').kind, 'datetime');
    assert.equal(typeInfo('uniqueidentifier').kind, 'uuid');
  });

  test('CHECK … IN lists become choices', () => {
    assert.deepEqual(checkInList("status IN ('new', 'it''s')"), { column: 'status', values: ['new', "it's"] });
    assert.equal(checkInList('total > 0'), undefined);
  });

  test('generators are picked by name and type; auto-increment is left to the database', () => {
    const t = mockTable(customers, {});
    const byName = Object.fromEntries(t.columns.map((c) => [c.name, c.setting.generator]));
    assert.equal(byName.email, 'email');
    assert.equal(byName.first_name, 'firstName');
    assert.equal(byName.country_id, 'foreignKey');
    assert.deepEqual(t.columns.find((c) => c.name === 'status')?.choices, ['new', 'active', 'gone']);
    assert.equal(byName.id, 'skip');
  });

  test('the form’s settings are checked', () => {
    const t = mockTable(customers, {});
    assert.ok(checkMock(t, '0', '1', settingsOf(t)).errors.some((e) => /Rows/.test(e)));
    assert.ok(checkMock(t, '10', '-1', settingsOf(t)).errors.some((e) => /Seed/.test(e)));
    assert.ok(checkMock(t, '10', '1', []).errors.some((e) => /don’t match/.test(e)));
    assert.deepEqual(checkMock(t, '10', '1', settingsOf(t)).errors, []);
  });

  test('rows: repeatable, unique where required, foreign keys from parent rows, lengths respected', () => {
    const t = mockTable(customers, {});
    const { request } = checkMock(t, '200', '5', settingsOf(t));
    assert.ok(request);
    const rows = generateRows(t, request, noData(t));
    assert.deepEqual(generateRows(t, request, noData(t)), rows);
    const at = (name: string) => position(t, name);
    const emails = rows.map((r) => r[at('email')]);
    assert.equal(new Set(emails).size, emails.length);
    assert.ok(emails.every((e) => e !== null && e.length <= 40));
    assert.ok(rows.every((r) => r[at('country_id')] === null || ['1', '2'].includes(r[at('country_id')]!)));
    assert.ok(rows.every((r) => r[at('status')] === null || ['new', 'active', 'gone'].includes(r[at('status')]!)));
    assert.ok(rows.every((r) => r[at('ratio')] === null || /^-?\d{1,2}(\.\d{1,2})?$/.test(r[at('ratio')]!)));
  });

  test('existing unique values are avoided, and too few possible values is an error', () => {
    const t = mockTable(customers, {});
    const { request } = checkMock(t, '5', '9', settingsOf(t));
    const first = generateRows(t, request!, noData(t));
    const emailKey = t.uniqueKeys.findIndex((k) => k.length === 1 && t.columns[k[0]].name === 'email');
    const data = noData(t);
    const e = position(t, 'email');
    data.existing[emailKey] = { rows: first.map((r) => [r[e]]), capped: false };
    const again = generateRows(t, request!, data);
    assert.equal(again.some((r) => first.some((f) => f[e] === r[e])), false);
    const settings = settingsOf(t).map((s, i) => (t.columns[i].name === 'email' ? { generator: 'fixed' as const, options: { value: 'same@x.com' } } : s));
    const fixed = checkMock(t, '3', '1', settings);
    assert.throws(() => generateRows(t, fixed.request!, noData(t)), MockError);
  });
});
