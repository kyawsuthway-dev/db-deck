import assert from 'node:assert/strict';
import { createSqlDriver } from '../../src/drivers';
import { cleanup, service, SERVERS, TEST_SCHEMA } from '../helpers';
import { sqlSuite } from './sqlSuite';

const { config, password, start } = SERVERS.postgres;

sqlSuite({
  label: 'PostgreSQL',
  type: 'postgres',
  config,
  password,
  server: { host: 'postgres', port: 5432, start },
  prepare: async (d) => void (await d.query(`CREATE SCHEMA IF NOT EXISTS ${TEST_SCHEMA}`)),
  schema: TEST_SCHEMA,
  types: { int: 'integer', text: 'varchar(50)', decimal: 'numeric(10,2)' },
  slow: 'SELECT pg_sleep(10)',
  analyze: true,
  cancel: true,
});

const pg = service('PostgreSQL', 'postgres', 5432, start);
const later = cleanup();

pg.test('PostgreSQL: values arrive exactly as the database writes them', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const [r] = await d.query(
    "SELECT 9007199254740993::bigint, 12345678901234567890.123456789::numeric, '2026-01-02 03:04:05.123456+05:30'::timestamptz AT TIME ZONE 'UTC', '{\"a\": 1.10}'::json, '\\x00ff'::bytea, true, NULL",
  );
  assert.deepEqual(r.rows[0], ['9007199254740993', '12345678901234567890.123456789', '2026-01-01 21:34:05.123456', '{"a": 1.10}', '\\x00ff', 'true', null]);
});
