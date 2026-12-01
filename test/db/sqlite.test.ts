import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createSqlDriver } from '../../src/drivers';
import { RUN } from '../helpers';
import { sqlSuite } from './sqlSuite';

// SQLite has no Docker service: a file in /tmp with the seed's shape, removed afterwards.
const file = `/tmp/dbdeck-test-${RUN}.sqlite`;
const config = { id: 'lite', name: 'lite', type: 'sqlite' as const, filePath: file };

before(async () => {
  writeFileSync(file, new Uint8Array());
  const d = createSqlDriver(config, undefined);
  const results = await d.query(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total NUMERIC NOT NULL, status TEXT DEFAULT 'pending');
    INSERT INTO customers (name, email) VALUES ('Aung Aung', 'aung@example.com'), ('Somchai', 'somchai@example.com'), ('Mya Mya', 'mya@example.com');
    INSERT INTO orders (customer_id, total, status) VALUES (1, 250.00, 'paid'), (2, 99.50, 'pending'), (3, 1200.00, 'shipped');
    CREATE VIEW paid_orders AS SELECT * FROM orders WHERE status = 'paid';`);
  assert.ok(results.every((r) => !r.error), JSON.stringify(results.find((r) => r.error)));
  await d.close();
});
after(() => rmSync(file, { force: true }));

sqlSuite({
  label: 'SQLite',
  type: 'sqlite',
  config,
  password: undefined,
  types: { int: 'INTEGER', text: 'TEXT', decimal: 'NUMERIC' },
  slow: '',
  analyze: false,
  cancel: false,
});

test('SQLite: a read-only connection refuses the write and never writes the file back', async () => {
  const d = createSqlDriver({ ...config, readOnly: true }, undefined);
  const [write] = await d.query("UPDATE orders SET status = 'x'");
  assert.ok(write.error, 'the write ran');
  await d.close();
  const check = createSqlDriver(config, undefined);
  const [r] = await check.query("SELECT COUNT(*) FROM orders WHERE status = 'x'");
  assert.equal(r.rows[0][0], '0');
  await check.close();
});
