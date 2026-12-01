import assert from 'node:assert/strict';
import { createSqlDriver } from '../../src/drivers';
import { cleanup, service, SERVERS, TEST_SCHEMA } from '../helpers';
import { sqlSuite } from './sqlSuite';

const { config, password, start } = SERVERS.mysql;

sqlSuite({
  label: 'MySQL',
  type: 'mysql',
  config,
  password,
  server: { host: 'mysql', port: 3306, start },
  prepare: async (d) => void (await d.query(`CREATE DATABASE IF NOT EXISTS ${TEST_SCHEMA}`)),
  schema: TEST_SCHEMA,
  types: { int: 'int', text: 'varchar(50)', decimal: 'decimal(10,2)' },
  // SLEEP() returns 1 when killed instead of failing, so a slow query that fails when cancelled.
  slow: 'SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c',
  analyze: true,
  cancel: true,
});

const my = service('MySQL', 'mysql', 3306, start);
const later = cleanup();

my.test('MySQL: values arrive exactly as the database writes them', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const [r] = await d.query("SELECT CAST(9007199254740993 AS UNSIGNED), CAST('12345678901234567890.123456789' AS DECIMAL(40,9)), CAST('2026-01-02 03:04:05.123456' AS DATETIME(6)), JSON_OBJECT('a', 1.10), NULL");
  assert.deepEqual(r.rows[0], ['9007199254740993', '12345678901234567890.123456789', '2026-01-02 03:04:05.123456', '{"a": 1.10}', null]);
});
