import assert from 'node:assert/strict';
import { createSqlDriver } from '../../src/drivers';
import { cleanup, service, SERVERS, TEST_SCHEMA } from '../helpers';
import { sqlSuite } from './sqlSuite';

const { config, password, start } = SERVERS.sqlserver;

sqlSuite({
  label: 'SQL Server',
  type: 'sqlserver',
  config,
  password,
  server: { host: 'sqlserver', port: 1433, start },
  prepare: async (d) => void (await d.query(`IF SCHEMA_ID('${TEST_SCHEMA}') IS NULL EXEC('CREATE SCHEMA ${TEST_SCHEMA}')`)),
  schema: TEST_SCHEMA,
  types: { int: 'int', text: 'nvarchar(50)', decimal: 'decimal(10,2)' },
  slow: "WAITFOR DELAY '00:00:10'",
  analyze: false,
  cancel: true,
});

const ms = service('SQL Server', 'sqlserver', 1433, start);
const later = cleanup();

ms.test('SQL Server: value_types arrive exactly as SQL Server writes them', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const [r] = await d.query('SELECT big_decimal, money_value, small_money, precise_time, with_offset, time_only, legacy_datetime, big FROM value_types ORDER BY id');
  assert.deepEqual(r.rows, [
    ['1234567890123456789012345678.1234567891', '922337203685477.5807', '214748.3647', '2026-11-28 13:45:12.1234567', '2026-11-28 13:45:12.1234567 +06:30', '23:59:59.9999999', '2026-11-28 13:45:12.997', '9223372036854775807'],
    ['-0.0000000001', '-922337203685477.5808', '-214748.3648', '0001-01-01 00:00:00.0000000', '9999-12-31 23:59:59.9999999 +14:00', '00:00:00.0000000', '1753-01-01 00:00:00.000', '-9223372036854775808'],
  ]);
});

ms.test('SQL Server: GO batches keep their variables; PRINT shows with the results', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const results = await d.query("DECLARE @a int = 41;\nSELECT @a + 1;\nPRINT 'hello'\nGO\nSELECT 2");
  assert.equal(results[0].rows[0][0], '42');
  assert.ok(results.some((x) => x.messages?.includes('hello')));
  assert.equal(results.at(-1)?.rows[0][0], '2');
});
