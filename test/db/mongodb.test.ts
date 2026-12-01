// MongoDB against the Docker `mongo` service (a one-member replica set). Reads the `sample` seed; writes only to
// collections this run creates in the `dbdeck_test` database, dropped at the end.
import assert from 'node:assert/strict';
import { CANCELLED } from '../../src/drivers/common';
import { MongoDriver } from '../../src/drivers/mongodb';
import { DocumentConflict } from '../../src/document/changes';
import { shellText } from '../../src/document/values';
import { cleanup, RUN, service, SERVERS, TEST_SCHEMA, within } from '../helpers';

const { config, password, start } = SERVERS.mongodb;
const mongo = service('MongoDB', 'mongo', 27017, start);
const later = cleanup();

let driver: MongoDriver | undefined;
const d = () => {
  if (!driver) {
    driver = new MongoDriver(config, password);
    later(() => driver!.close());
  }
  return driver;
};
/** A collection this run makes (the editor's `db.<name>.drop()` removes it at the end). */
const collection = (name: string) => {
  const full = `t_${RUN}_${name}`;
  later(() => d().query(`use ${TEST_SCHEMA}\ndb.getCollection('${full}').drop()`));
  return full;
};

mongo.test('MongoDB: databases, collections, views and indexes', async () => {
  const dbs = await d().listDatabases();
  assert.ok(dbs.some((x) => x.name === 'sample' && !x.system));
  // System databases (admin, config, local) come last.
  const firstSystem = dbs.findIndex((x) => x.system);
  assert.ok(firstSystem >= 0 && dbs.slice(firstSystem).every((x) => x.system));
  const colls = await d().listCollections('sample');
  assert.ok(colls.some((c) => c.name === 'customers' && c.kind === 'collection'));
  assert.ok(colls.some((c) => c.name === 'paid_orders' && c.kind === 'view'));
  assert.ok((await d().listIndexes('sample', 'customers')).some((i) => i.name === '_id_'));
});

mongo.test('MongoDB: pages filter, sort and count; values keep their exact types', async () => {
  const page = await d().find('sample', 'orders', { filter: "{ status: 'paid' }", sort: { column: 'total', direction: 'desc' }, skip: 0, limit: 10 });
  assert.ok(page.length >= 1 && page.every((o) => o.status === 'paid'));
  assert.equal(await d().count('sample', 'orders', "{ status: 'paid' }"), String(page.length));
  const [vt] = await d().find('sample', 'value_types', { skip: 0, limit: 1 });
  const text = (k: string) => shellText(vt[k]);
  assert.match(text('int64_big'), /^Long\('9007199254740993'\)$/);
  assert.match(text('double_whole'), /^1\.0$/);
  assert.match(text('int32'), /^42$/);
  await assert.rejects(d().find('sample', 'orders', { filter: "{ $where: 'sleep(1000)' }", skip: 0, limit: 1 }), /JavaScript|isn't something/);
});

mongo.test('MongoDB: document edits match exactly, and a change meanwhile is a conflict', async () => {
  const name = collection('edit');
  const docs = ['{ _id: 1, name: \'a\', qty: 1 }', '{ _id: 2, name: \'b\', qty: Long(\'2\') }'].map((t) => ({ kind: 'insert' as const, document: d().documentFromText(t), display: t }));
  await d().applyDocumentChanges(TEST_SCHEMA, name, docs);
  const one = (await d().findById(TEST_SCHEMA, name, 1))!;
  const two = (await d().findById(TEST_SCHEMA, name, 2))!;
  // Someone else changes document 2's type only (2 → 2.0): the exact-match check still sees it.
  await d().query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').updateOne({ _id: 2 }, { $set: { qty: 2.0 } })`);
  const edited = shellText(one, 2).replace("'a'", "'a2'");
  await assert.rejects(
    d().applyDocumentChanges(TEST_SCHEMA, name, [
      { kind: 'replace', original: one, replacement: d().documentFromText(edited, one), display: edited },
      { kind: 'delete', original: two },
    ]),
    DocumentConflict,
  );
  // One transaction on a replica set: the first change wasn't kept either.
  assert.equal((await d().findById(TEST_SCHEMA, name, 1))?.name, 'a');
  assert.equal(await d().count(TEST_SCHEMA, name), '2');
});

mongo.test('MongoDB: the query editor runs the mongosh subset and refuses writes on read-only connections', async () => {
  const name = collection('editor');
  const results = await d().query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').insertMany([{ a: 1 }, { a: 2 }])\ndb.getCollection('${name}').find({ a: { $gt: 1 } })\ndb.getCollection('${name}').countDocuments()`);
  assert.equal(results.length, 3);
  assert.equal(results[2].rows[0][0], '2');
  const ro = new MongoDriver({ ...config, readOnly: true }, password);
  later(() => ro.close());
  const [refused] = await ro.query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').insertOne({ a: 3 })`);
  assert.match(refused.error ?? '', /read-only/);
  assert.equal(await d().count(TEST_SCHEMA, name), '2');
});

mongo.test('MongoDB: Cancel stops a slow find on the server', async () => {
  const name = collection('slow');
  await d().query(`use ${TEST_SCHEMA}\ndb.getCollection('${name}').insertMany([${Array.from({ length: 60 }, (_, i) => `{ i: ${i} }`).join(', ')}])`);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  // Depends on each document, so the server can't fold it into one constant (about 2.5 s for 60 documents).
  const slow = '{ $expr: { $gt: [ { $size: { $range: [ 0, { $add: [ 3000000, "$i" ] } ] } }, 0 ] } }';
  await within(5000, 'the cancelled find', assert.rejects(d().find(TEST_SCHEMA, name, { filter: slow, skip: 0, limit: 100 }, { signal: controller.signal }), { message: CANCELLED }));
});

mongo.test('MongoDB: Explain and the Server panel’s reads; the reader user can’t write', async () => {
  const plan = await d().explain('use sample\ndb.orders.find({ status: \'paid\' })', false);
  assert.ok(plan.raw.includes('queryPlanner'));
  assert.ok((await d().serverStatus()).some((i) => i.label === 'Version' && /^MongoDB/.test(i.value)));
  assert.ok((await d().serverSettings()).length > 10);
  const reader = new MongoDriver({ ...config, user: 'reader', authSource: 'admin' }, 'reader');
  later(() => reader.close());
  const [r] = await reader.query("use sample\ndb.orders.insertOne({ x: 1 })");
  assert.ok(r.error, 'the reader user could write');
});
