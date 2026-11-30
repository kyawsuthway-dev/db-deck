import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Binary, BSONRegExp, Decimal128, Double, Int32, Long, ObjectId, Timestamp, UUID } from 'mongodb';
import { editorSelection, editorStatementAt, editorStatementStarts, explainStatement } from '../../src/drivers';
import { toBson } from '../../src/drivers/mongodb';
import { describeDocumentChanges, InvalidDocumentChanges, pendingDeletes, reorderedField, reviewCommands } from '../../src/document/changes';
import { documentGrid } from '../../src/document/grid';
import { parseFilter, parseValue, ShellSyntaxError } from '../../src/document/shellSyntax';
import { databaseAt, parseStatement, readingStatement, runText, shellCompletion, splitShellRanges, statementCollection } from '../../src/document/shellStatement';
import { canonicalJson, quote, shellText, typeName } from '../../src/document/values';
import * as mongodb from 'mongodb';

describe('MongoDB values', () => {
  test('mongosh notation keeps every type visible and exact', () => {
    assert.equal(shellText(new Int32(42)), '42');
    assert.equal(shellText(new Double(1)), '1.0');
    assert.equal(shellText(Long.fromString('9007199254740993')), "Long('9007199254740993')");
    assert.equal(shellText(Decimal128.fromString('19.990')), "Decimal128('19.990')");
    assert.equal(shellText(new ObjectId('6650a1f0c2e4b0a1b2c3d401')), "ObjectId('6650a1f0c2e4b0a1b2c3d401')");
    assert.equal(shellText(new Date('2026-01-02T03:04:05.006Z')), "ISODate('2026-01-02T03:04:05.006Z')");
    assert.equal(shellText(new UUID('3b241101-e2bb-4255-8caf-4136c566a962')), "UUID('3b241101-e2bb-4255-8caf-4136c566a962')");
    assert.equal(shellText(new BSONRegExp('a/b', 'i')), '/a\\/b/i');
    assert.equal(shellText(new Timestamp({ t: 1700000000, i: 1 })), 'Timestamp({ t: 1700000000, i: 1 })');
    assert.equal(shellText(new Binary(Buffer.from([1, 2, 3]))), "BinData(0, 'AQID')");
    assert.equal(shellText({ 'a b': 'it\'s', n: [new Int32(1)] }), "{ 'a b': 'it\\'s', n: [ 1 ] }");
    assert.equal(quote('a\nb\u0001'), "'a\\nb\\u0001'");
  });

  test('type names for the detail pane', () => {
    assert.deepEqual([new Int32(1), Long.fromNumber(1), 'x', null, [], {}, new UUID()].map(typeName), ['Int32', 'Int64', 'String', 'Null', 'Array', 'Document', 'UUID']);
  });

  test('canonical Extended JSON for export', () => {
    const ej = JSON.parse(canonicalJson({ i: new Int32(42), l: Long.fromString('9007199254740993'), d: new Double(1), t: new Date(-14182939877) }));
    assert.deepEqual(ej, { i: { $numberInt: '42' }, l: { $numberLong: '9007199254740993' }, d: { $numberDouble: '1.0' }, t: { $date: { $numberLong: '-14182939877' } } });
  });

  test('a page as grid columns: _id first, missing fields NULL, strings bare for copy, mixed types', () => {
    const grid = documentGrid([
      { name: 'Ann', _id: new Int32(1), n: new Int32(5) },
      { _id: new Int32(2), n: 'five', extra: true },
    ]);
    assert.deepEqual(grid.columns, ['_id', 'name', 'n', 'extra']);
    assert.deepEqual(grid.rows[1], ['2', null, "'five'", 'true']);
    assert.deepEqual(grid.plain[1], ['2', null, 'five', 'true']);
    assert.equal(grid.types.n, 'Mixed');
  });
});

describe('the Filter box: parsed, never evaluated', () => {
  test('literals, dotted keys, regex, constructors', () => {
    for (const text of ["{ 'a.b': 1, $or: [ { x: /a\\/b/ }, { y: { $in: [1, 2.5, -3e2] } } ] }", '{ a: new Date(0) }', "{ a: NumberLong('123') }", '{ // note\n a: 1, }'])
      assert.doesNotThrow(() => parseFilter(text), text);
  });

  test('anything that would run code is refused', () => {
    for (const text of ['{ a: Math.max(1) }', '{ a: 1 }; db.x.drop()', "{ $where: 'sleep(1000)' }", '{ a: function () {} }'])
      assert.throws(() => parseFilter(text), ShellSyntaxError, text);
  });

  test('numbers become exact BSON types', () => {
    const doc = toBson(parseValue('{ i: 1, big: 9007199254740993, d: 1.5, dec: Decimal128(\'0.1\') }'), mongodb) as Record<string, unknown>;
    assert.equal(doc.i, 1);
    assert.equal(String(doc.big), '9007199254740993');
    assert.equal((doc.big as { _bsontype: string })._bsontype, 'Long');
    assert.equal((doc.d as { _bsontype: string })._bsontype, 'Double');
    const ordered = toBson(parseValue("{ b: 1, '0': 2, a: 3 }"), mongodb, true) as Map<string, unknown>;
    assert.deepEqual([...ordered.keys()], ['b', '0', 'a']);
  });
});

describe('the query editor’s mongosh subset', () => {
  const script = "use sample\n// a comment; with a semicolon\ndb.orders.find({ status: 'paid; really' })\n  .sort({ total: -1 })\n  .limit(2)\ndb.customers.countDocuments(); db.customers.findOne({\n  name: /a;b/i\n})\n/* block\ncomment */ show collections";

  test('splitting: chains and multi-line documents stay together', () => {
    const ranges = splitShellRanges(script);
    assert.equal(ranges.length, 5);
    assert.ok(ranges[1].text.endsWith('.limit(2)'));
    assert.ok(ranges[3].text.includes('/a;b/i'));
    assert.equal(runText(script, ranges[2].start, ranges[2].end), 'use sample\ndb.customers.countDocuments()');
    assert.equal(databaseAt(script, ranges[2].start), 'sample');
    assert.equal(editorStatementStarts('mongodb', script).length, 5);
    assert.ok(editorStatementAt('mongodb', script, ranges[1].start + 5)?.text.startsWith('use sample\ndb.orders.find'));
    assert.ok(editorSelection('mongodb', script, ranges[3].start, ranges[3].end).startsWith('use sample\n'));
  });

  test('parsing and refusals', () => {
    assert.equal((parseStatement("db.getCollection('my orders').find()") as { collection: string }).collection, 'my orders');
    assert.equal(parseStatement('db.runCommand({ ping: 1 })').kind, 'command');
    assert.throws(() => parseStatement('db.orders.mapReduce()'), /isn't a method DB Deck runs/);
    assert.throws(() => parseStatement('var x = 1'), /DB Deck runs db/);
    assert.throws(() => parseStatement("db.orders.find({ $where: 'sleep(1)' })"), /runs JavaScript/);
    assert.throws(() => parseStatement("db.runCommand({ mapReduce: 'orders' })"), /runs JavaScript/);
    assert.throws(() => parseStatement('db.orders.updateOne({}, { a: 1 })'), /update operators/);
    assert.throws(() => parseStatement('db.orders.insertOne({}).limit(1)'), /Nothing can follow/);
  });

  test('what a read-only connection runs', () => {
    const reads = (t: string) => readingStatement(parseStatement(t));
    for (const t of ['db.o.find()', 'db.o.aggregate([{ $match: {} }])', 'db.o.countDocuments()', "db.o.distinct('a')", 'show dbs', 'db.runCommand({ ping: 1 })']) assert.equal(reads(t), true, t);
    for (const t of ['db.o.insertOne({})', "db.o.aggregate([{ $out: 'x' }])", "db.o.aggregate([{ $merge: 'x' }])", "db.runCommand({ drop: 'o' })", 'db.o.createIndex({ a: 1 })', 'db.o.drop()'])
      assert.equal(reads(t), false, t);
  });

  test('completion contexts and Explain targets', () => {
    assert.equal(shellCompletion('db.or')?.kind, 'db');
    assert.equal(shellCompletion('db.orders.fi')?.kind, 'method');
    assert.equal(shellCompletion('db.orders.find({}).so')?.kind, 'cursor');
    assert.equal(shellCompletion('db.orders.find({ total: { $g')?.kind, 'operator');
    assert.deepEqual(shellCompletion('db.orders.find({ sta'), { kind: 'field', collection: 'orders' });
    assert.equal(statementCollection("db.getCollection('x.y').find("), 'x.y');
    assert.ok('statement' in explainStatement('mongodb', 'use sample\ndb.orders.find({})'));
    assert.ok('problem' in explainStatement('mongodb', 'db.orders.insertOne({})'));
    assert.ok('problem' in explainStatement('redis', 'GET a'));
  });
});

describe('document edits from the grid', () => {
  test('only deletes are accepted from the grid, rows checked', () => {
    assert.deepEqual(pendingDeletes({ deletes: [2, 0, 2] }, 3), [0, 2]);
    assert.throws(() => pendingDeletes({ updates: [{ row: 0, col: 0, value: 'x' }] }, 3), InvalidDocumentChanges);
    assert.throws(() => pendingDeletes({ deletes: [3] }, 3), InvalidDocumentChanges);
  });

  test('numeric field names make a document read-only; review text', () => {
    assert.equal(reorderedField({ a: { b: [{ '12': 1 }] } }), '12');
    assert.equal(reorderedField({ a: new Int32(1), b: '0' }), undefined);
    const changes = [
      { kind: 'delete' as const, original: { _id: new Int32(1) } },
      { kind: 'insert' as const, document: {}, display: '{ a: 1 }' },
    ];
    assert.equal(describeDocumentChanges(changes), '1 new document, 1 deleted document');
    assert.deepEqual(reviewCommands('orders', changes), ["db.getCollection('orders').deleteOne({ _id: 1 })", "db.getCollection('orders').insertOne({ a: 1 })"]);
  });
});
