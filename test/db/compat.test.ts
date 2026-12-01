// Compatibility services (task up:compat): a MongoDB without a replica set, and Valkey and KeyDB, which speak Redis's
// protocol. They have no seeds; the tests make only their own per-run data (dropped, or keys that expire).
import assert from 'node:assert/strict';
import { MongoDriver } from '../../src/drivers/mongodb';
import { RedisDriver } from '../../src/drivers/redis';
import { DocumentConflict } from '../../src/document/changes';
import { buildKeyChanges, KeyConflict } from '../../src/keyvalue/changes';
import { cleanup, RUN, service, SERVERS, TEST_SCHEMA } from '../helpers';

const later = cleanup();

const standalone = SERVERS.mongoStandalone;
const mongo = service('MongoDB (standalone)', 'mongo-standalone', 27017, standalone.start);

mongo.test('MongoDB without a replica set: no transactions, so edits run one by one and stop at the first conflict', async () => {
  const d = new MongoDriver(standalone.config, standalone.password);
  later(() => d.close());
  assert.equal(await d.supportsTransactions(), false);
  const name = `t_${RUN}_edit`;
  later(() => d.query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').drop()`));
  const insert = (t: string) => ({ kind: 'insert' as const, document: d.documentFromText(t), display: t });
  await d.applyDocumentChanges(TEST_SCHEMA, name, [insert('{ _id: 1, n: 1 }'), insert('{ _id: 2, n: 2 }')]);
  const one = (await d.findById(TEST_SCHEMA, name, 1))!;
  const two = (await d.findById(TEST_SCHEMA, name, 2))!;
  await d.query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').updateOne({ _id: 2 }, { $set: { n: 20 } })`);
  await assert.rejects(
    d.applyDocumentChanges(TEST_SCHEMA, name, [
      { kind: 'delete', original: one },
      { kind: 'delete', original: two },
    ]),
    (e: unknown) => e instanceof DocumentConflict && /before it was saved/.test(e.message),
  );
  // The first delete stayed (no transaction to roll it back), the second didn't happen.
  assert.equal(await d.count(TEST_SCHEMA, name), '1');
});

for (const [label, server, name] of [
  ['Valkey', SERVERS.valkey, /^Valkey \d/],
  ['KeyDB', SERVERS.keydb, /^KeyDB \d/],
] as const) {
  const svc = service(label, server.config.host!, 6379, server.start);
  const P = `dbdeck:test:${RUN}`;
  const DB = 9;
  const B = (s: string) => Buffer.from(s);
  let driver: RedisDriver | undefined;
  const d = () => {
    if (!driver) {
      driver = new RedisDriver(server.config, server.password);
      later(() => driver!.close());
    }
    return driver;
  };
  const run = async (cmd: string) => {
    const [r] = await d().query(cmd);
    assert.equal(r.error, undefined, `${cmd}: ${r.error}`);
    return r;
  };

  svc.test(`${label}: the server is named, the command editor runs and refuses what it should`, async () => {
    const status = Object.fromEntries((await d().serverStatus()).map((i) => [i.label, i.value]));
    assert.match(status.Server, name);
    const r = await d().query(`SET ${P}:a "x y" EX 3600\nGET ${P}:a\nHSET ${P}:h f v\nEXPIRE ${P}:h 3600\nHGETALL ${P}:h`);
    assert.ok(r.every((x) => !x.error) && r[1].rows[0][0] === 'x y' && r[4].columns.join() === 'field,value');
    assert.match((await d().query('SELECT 1'))[0].error ?? '', /SELECT/);
    assert.ok(!JSON.stringify(await d().serverSettings()).includes(server.password));
    assert.ok((await d().listProcesses()).some((p) => p.own));
    assert.ok(Array.isArray(await d().slowLog()));
  });

  svc.test(`${label}: key edits with WATCH / MULTI, KEEPTTL and conflicts`, async () => {
    await run(`SET ${P}:s v1 EX 3600`);
    let c = await d().readKey(DB, B(`${P}:s`));
    await d().applyKeyChanges(DB, B(`${P}:s`), c.type, buildKeyChanges({ updates: [{ row: 0, col: 0, value: 'v2' }] }, c));
    assert.ok(Number((await run(`PTTL ${P}:s`)).rows[0][0]) > 3_000_000);
    await run(`RPUSH ${P}:l a b c`);
    await run(`EXPIRE ${P}:l 3600`);
    c = await d().readKey(DB, B(`${P}:l`));
    await d().applyKeyChanges(DB, B(`${P}:l`), c.type, buildKeyChanges({ deletes: [1] }, c));
    assert.deepEqual(
      (await run(`LRANGE ${P}:l 0 -1`)).rows.map((x) => x[1]),
      ['a', 'c'],
    );
    c = await d().readKey(DB, B(`${P}:l`));
    await run(`LSET ${P}:l 0 changed`);
    await assert.rejects(d().applyKeyChanges(DB, B(`${P}:l`), c.type, buildKeyChanges({ deletes: [0] }, c)), KeyConflict);
  });

  svc.test(`${label}: key actions — New Key, RENAMENX, PERSIST, UNLINK`, async () => {
    const k = `${P}:act`;
    await d().createKey(DB, B(k), { type: 'set', member: B('m') });
    await assert.rejects(d().createKey(DB, B(k), { type: 'string', value: B('x') }), KeyConflict);
    await d().setTtl(DB, B(k), 3_600_000);
    await run(`SET ${P}:taken 1 EX 3600`);
    await assert.rejects(d().renameKey(DB, B(k), B(`${P}:taken`)), KeyConflict);
    await d().renameKey(DB, B(k), B(`${k}2`));
    await d().setTtl(DB, B(`${k}2`), undefined);
    assert.equal((await run(`TTL ${k}2`)).rows[0][0], '-1');
    // Deletes only the key this test created.
    await d().deleteKey(DB, B(`${k}2`));
    assert.equal((await run(`EXISTS ${k}2`)).rows[0][0], '0');
  });
}
