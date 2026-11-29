// Seed for the MongoDB test service (docker-compose.yml, `task up:mongo`): run by the image's entrypoint as root on a
// new volume, before the replica set starts. The same shape as the SQL seeds, plus value_types: one document with
// every BSON type, for checking that DB Deck shows values exactly.

const sample = db.getSiblingDB('sample');

const customers = [
  { _id: ObjectId('6650a1f0c2e4b0a1b2c3d401'), name: 'Aung Aung', email: 'aung@example.com', created_at: ISODate('2026-01-05T09:30:00Z') },
  { _id: ObjectId('6650a1f0c2e4b0a1b2c3d402'), name: 'Somchai', email: 'somchai@example.com', created_at: ISODate('2026-02-11T14:05:00Z') },
  { _id: ObjectId('6650a1f0c2e4b0a1b2c3d403'), name: 'Mya Mya', email: 'mya@example.com', created_at: ISODate('2026-03-20T18:45:00Z'), tags: ['vip'] },
];
sample.customers.insertMany(customers);
sample.customers.createIndex({ email: 1 }, { unique: true });

sample.orders.insertMany([
  { customer_id: customers[0]._id, total: NumberDecimal('250.00'), status: 'paid', items: [{ sku: 'A-1', qty: 2 }] },
  { customer_id: customers[1]._id, total: NumberDecimal('99.50'), status: 'pending', items: [{ sku: 'B-7', qty: 1 }] },
  { customer_id: customers[2]._id, total: NumberDecimal('1200.00'), status: 'shipped', items: [{ sku: 'C-3', qty: 4 }, { sku: 'A-1', qty: 1 }] },
]);
sample.orders.createIndex({ customer_id: 1, status: 1 });

sample.createView('paid_orders', 'orders', [{ $match: { status: 'paid' } }]);

sample.value_types.insertOne({
  _id: 1,
  int32: NumberInt(42),
  int64_big: NumberLong('9007199254740993'),
  int64_min: NumberLong('-9223372036854775808'),
  double_whole: Double(1),
  double_frac: Double(0.1),
  double_big: Double(1e300),
  double_neg_zero: Double(-0),
  double_nan: NaN,
  double_inf: Infinity,
  decimal: NumberDecimal('1234567890123456789012345678901234'),
  decimal_frac: NumberDecimal('-0.000000001'),
  date_old: ISODate('1969-07-20T20:17:40.123Z'),
  date_future: ISODate('2100-01-01T00:00:00Z'),
  oid: ObjectId('6650a1f0c2e4b0a1b2c3d4ff'),
  uuid: UUID('3b241101-e2bb-4255-8caf-4136c566a962'),
  binary: BinData(0, 'AQIDBA=='),
  regex: /ab+c/i,
  timestamp: Timestamp({ t: 1700000000, i: 3 }),
  nested: { a: { b: [1, 'x', null, { c: true }] } },
  empty_array: [],
  empty_doc: {},
  nothing: null,
  flag: true,
  min: MinKey(),
  max: MaxKey(),
  code: Code('function () { return 1; }'),
  text: 'O\'Brien said "hi"\nsecond line',
  unicode: 'ŝtr 😀 မြန်မာ',
  'dotted.key': 'a field name with a dot',
  $dollar_key: 'a field name starting with $',
});

// A user that may read `sample` only, for the "can't list databases" case.
db.getSiblingDB('admin').createUser({ user: 'reader', pwd: 'reader', roles: [{ role: 'read', db: 'sample' }] });
