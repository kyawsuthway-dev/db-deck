import assert from 'node:assert/strict';
import { createSqlDriver } from '../../src/drivers';
import { cleanup, RUN, service, SERVERS } from '../helpers';
import { sqlSuite } from './sqlSuite';

const { config, password, start } = SERVERS.oracle;
const later = cleanup();

/** The test user that owns this run's tables (Oracle's schemas are users), made through `system` when missing. */
const TEST_USER = { user: 'dbdeck_test', password: 'dbdeck_test' };
const SYS_PASSWORD = 'DbDeck-ora-2026';

let ensured: Promise<void> | undefined;
/** Creates the test user when it's missing (as the seed does on a new volume). */
const ensureTestUser = () =>
  (ensured ??= (async () => {
    const system = createSqlDriver({ ...config, user: 'system' }, SYS_PASSWORD);
    try {
      const results = await system.query(
        `CREATE USER IF NOT EXISTS ${TEST_USER.user} IDENTIFIED BY ${TEST_USER.password} QUOTA UNLIMITED ON USERS;\nGRANT CREATE SESSION, CREATE TABLE, CREATE PROCEDURE TO ${TEST_USER.user}`,
      );
      assert.ok(results.every((r) => !r.error), JSON.stringify(results.find((r) => r.error)));
    } finally {
      await system.close();
    }
  })());
const testUser = () => createSqlDriver({ ...config, user: TEST_USER.user }, TEST_USER.password);

sqlSuite({
  label: 'Oracle',
  type: 'oracle',
  config,
  password,
  server: { host: 'oracle', port: 1521, start },
  prepare: ensureTestUser,
  writer: testUser,
  types: { int: 'NUMBER(10)', text: 'VARCHAR2(50)', decimal: 'NUMBER(10,2)' },
  slow: 'SELECT COUNT(*) FROM all_objects a, all_objects b',
  analyze: false,
  cancel: true,
});

const ora = service('Oracle', 'oracle', 1521, start);

ora.test('Oracle: value_types arrive exactly as Oracle writes them', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const [r] = await d.query('SELECT big_number, fixed_number, big_integer, plain_date, precise_time, whole_seconds, with_offset, day_interval, month_interval FROM value_types ORDER BY id');
  assert.deepEqual(r.rows[0], [
    '12345678901234567890123456789012345678',
    '1234567890.0123456789',
    '9223372036854775807',
    '0001-01-01 00:00:00',
    '9999-12-31 23:59:59.999999999',
    '2026-11-28 10:20:30',
    '2026-11-28 10:20:30.123456789 +14:00',
    '+123456789 23:59:59.999999999',
    '-123456789-11',
  ]);
  assert.equal(r.rows[1][1], '-0.0000000001');
});

ora.test('Oracle: PL/SQL runs whole and DBMS_OUTPUT shows with the results', async () => {
  const d = createSqlDriver(config, password);
  later(() => d.close());
  const results = await d.query("BEGIN\n  DBMS_OUTPUT.PUT_LINE('hi; there');\nEND;\n/\nSELECT 1 FROM dual");
  assert.equal(results.length, 2);
  assert.ok(results[0].messages?.some((m) => m.includes('hi; there')));
});

ora.test('Oracle: Connect as SYSDBA', async () => {
  const d = createSqlDriver({ ...config, user: 'sys', privilege: 'SYSDBA' }, SYS_PASSWORD);
  later(() => d.close());
  const [r] = await d.query("SELECT SYS_CONTEXT('USERENV', 'ISDBA') FROM dual");
  assert.equal(r.rows[0][0], 'TRUE');
});

ora.test('Oracle: a unit with an error shows its compilation errors', async () => {
  await ensureTestUser();
  const d = testUser();
  later(() => d.close());
  const name = `p_${RUN}`;
  // Dropped at the end: only the procedure this run created.
  later(() => d.query(`DROP PROCEDURE ${name}`));
  const [r] = await d.query(`CREATE OR REPLACE PROCEDURE ${name} AS\nBEGIN\n  no_such_thing;\nEND;\n/`);
  assert.ok(r.messages?.some((m) => /PLS-00201|no_such_thing/i.test(m)), JSON.stringify(r));
});
