import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkForm, initialValues, readValues, type FormContext } from '../../src/connectionForm/fields';
import { kindInfos } from '../../src/connectionForm/kinds';
import { DB_KINDS, offeredKinds } from '../../src/drivers';
import { composeDatabases } from '../../src/env/compose';
import { detectConnections } from '../../src/env/detect';
import { parseDotenv } from '../../src/env/dotenv';
import { addEntry, groupByDay, makeEntry, MAX_ENTRIES, MAX_SQL_LENGTH, readEntries } from '../../src/history/entries';
import { connectionOfPath, extensionOf, nameProblem, queryNameOf } from '../../src/saved/names';
import { parseConnectionString, type ParsedConnectionString } from '../../src/shared/connectionString';

const env = (o: Record<string, string>) => new Map(Object.entries(o));
const opts = { kinds: DB_KINDS, dir: '/p', exists: () => false };
const parsed = (text: string) => {
  const p = parseConnectionString(text);
  assert.notEqual(typeof p, 'string', `${text}: ${String(p)}`);
  return p as ParsedConnectionString;
};

describe('.env files', () => {
  test('quotes, escapes, export, comments, ${VAR} — and $ in passwords kept', () => {
    const v = parseDotenv('﻿# comment\nexport A=1 # note\nB="x \\"q\\" ${A}\\n"\nC=\'lit ${A}\'\nPW=pa$word\nM="line1\nline2"\nnot a line\n');
    assert.equal(v.get('A'), '1');
    assert.equal(v.get('B'), 'x "q" 1\n');
    assert.equal(v.get('C'), 'lit ${A}');
    assert.equal(v.get('PW'), 'pa$word');
    assert.equal(v.get('M'), 'line1\nline2');
    assert.equal(v.size, 5);
  });

  test('Laravel DB_* and DATABASE_URL', () => {
    const [mysql] = detectConnections(env({ DB_CONNECTION: 'mysql', DB_HOST: 'db', DB_PORT: '3307', DB_DATABASE: 'app', DB_USERNAME: 'u', DB_PASSWORD: 's' }), opts);
    assert.deepEqual([mysql.source, mysql.config.type, mysql.config.host, mysql.config.port, mysql.config.database, mysql.password], ['DB_*', 'mysql', 'db', 3307, 'app', 's']);
    const [pg] = detectConnections(env({ DATABASE_URL: 'postgres://u:p%40ss@h:5433/db?sslmode=require' }), opts);
    // libpq's sslmode=require encrypts without checking the certificate: DB Deck's "allow self-signed".
    assert.deepEqual([pg.config.type, pg.config.port, pg.password, pg.config.ssl], ['postgres', 5433, 'p@ss', 'no-verify']);
    const [sqlite] = detectConnections(env({ DATABASE_URL: 'file:./dev.db' }), { ...opts, exists: (f: string) => f.endsWith('prisma/dev.db') });
    assert.equal(sqlite.config.filePath, '/p/prisma/dev.db');
  });

  test('MongoDB and Redis keys', () => {
    const [m] = detectConnections(env({ MONGODB_URI: 'mongodb://app:secret@localhost:27017/shop?authSource=admin' }), opts);
    assert.deepEqual([m.config.type, m.config.database, m.config.authSource, m.password], ['mongodb', 'shop', 'admin', 'secret']);
    assert.equal(detectConnections(env({ MONGO_URL: 'postgres://x@h/db' }), opts).length, 0);
    const [r] = detectConnections(env({ REDIS_URL: 'redis://default:pw@127.0.0.1:6379/2' }), opts);
    assert.deepEqual([r.source, r.config.type, r.config.database, r.password], ['REDIS_URL', 'redis', '2', 'pw']);
    // Laravel lists REDIS_HOST by default: only a connection when something uses Redis.
    assert.equal(detectConnections(env({ REDIS_HOST: '127.0.0.1', CACHE_STORE: 'database' }), opts).length, 0);
    const [used] = detectConnections(env({ REDIS_HOST: 'redis', REDIS_PASSWORD: 'null', QUEUE_CONNECTION: 'redis', REDIS_DB: '1' }), opts);
    assert.deepEqual([used.source, used.password, used.config.database], ['REDIS_*', undefined, '1']);
  });

  test('compose: published ports, credentials from environment, Bitnami passwords', () => {
    const found = composeDatabases(
      'services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_USER: app\n      POSTGRES_PASSWORD: ${PW}\n    ports: ["15432:5432"]\n  cache:\n    image: bitnami/valkey:8\n    environment:\n      VALKEY_PASSWORD: secret\n    ports: ["6391:6379"]\n  internal:\n    image: mysql:8\n',
      'compose.yaml',
      env({ PW: 'from-env' }),
      DB_KINDS,
    );
    const by = Object.fromEntries(found.map((f) => [f.service, f]));
    assert.deepEqual([by.db.config.type, by.db.config.port, by.db.config.user, by.db.password], ['postgres', 15432, 'app', 'from-env']);
    assert.deepEqual([by.cache.config.type, by.cache.password], ['redis', 'secret']);
    assert.equal(by.internal, undefined);
  });
});

describe('connection strings', () => {
  test('PostgreSQL, MySQL, SQL Server, Oracle', () => {
    const pg = parsed('postgresql://al%40ice:p%23w@db.example.com:5433/sales?sslmode=verify-full');
    assert.deepEqual([pg.kind, pg.user, pg.password, pg.host, pg.port, pg.database], ['PostgreSQL', 'al@ice', 'p#w', 'db.example.com', '5433', 'sales']);
    assert.equal(parsed('mysql://root@localhost/app').kind, 'MySQL');
    const ado = parsed('Server=tcp:x.database.windows.net,1433;Initial Catalog=db;User ID=u;Password=p;Encrypt=True;');
    assert.deepEqual([ado.host, ado.port, ado.database, ado.user, ado.password], ['x.database.windows.net', '1433', 'db', 'u', 'p']);
    const easy = parsed('dbhost:1521/FREEPDB1');
    assert.deepEqual([easy.kind, easy.host, easy.port, easy.database], ['Oracle', 'dbhost', '1521', 'FREEPDB1']);
    assert.equal(typeof parseConnectionString('not a url'), 'string');
  });

  test('MongoDB: hosts, options kept or dropped, SRV, self-signed, IPv6', () => {
    const a = parsed('mongodb://ad%40min:p%40ss@db1.example.com:27018,db2.example.com:27019/sales?replicaSet=rs0&authSource=admin&tls=true&foo=1');
    assert.deepEqual([a.kind, a.host, a.port, a.user, a.password, a.database, a.authSource, a.ssl, a.options], ['MongoDB', 'db1.example.com', '27018', 'ad@min', 'p@ss', 'sales', 'admin', 'require', 'replicaSet=rs0']);
    assert.ok(a.dropped?.some((x) => x.includes('db2')) && a.dropped.includes('foo'));
    const srv = parsed('mongodb+srv://u:p@cluster0.example.net/?retryWrites=true');
    assert.deepEqual([srv.srv, srv.port, srv.ssl], [true, undefined, 'require']);
    assert.equal(parsed('mongodb://h/?tls=true&tlsAllowInvalidCertificates=true').ssl, 'no-verify');
    assert.deepEqual([parsed('mongodb://[::1]:27017/x').host, parsed('mongodb://[::1]:27017/x').port], ['::1', '27017']);
  });

  test('Redis: redis://, rediss:// (TLS), valkey://', () => {
    const r = parsed('redis://alice:s%40cret@cache.example.com:6380/3');
    assert.deepEqual([r.kind, r.host, r.port, r.user, r.password, r.database, r.ssl], ['Redis', 'cache.example.com', '6380', 'alice', 's@cret', '3', 'off']);
    const tls = parsed('rediss://:pw@h');
    assert.deepEqual([tls.ssl, tls.user, tls.password], ['require', undefined, 'pw']);
    assert.equal(parsed('valkey://h:6379/0').kind, 'Redis');
  });
});

describe('the connection form’s checks (the extension’s, not the webview’s)', () => {
  const kinds = kindInfos();
  const kind = (type: string) => kinds.find((k) => k.type === type)!;
  const ctx: FormContext = { mode: 'add', id: 'x', kinds, hasSshSecret: false, hasWorkspace: true, fileExists: () => true };

  test('every kind is offered in releases now', () => {
    assert.deepEqual(
      offeredKinds().map((k) => k.type),
      DB_KINDS.map((k) => k.type),
    );
  });

  test('untrusted input is rejected before checking', () => {
    assert.equal(readValues({ kind: 1 }), undefined);
    assert.ok(readValues(initialValues(kind('postgres'))));
  });

  test('PostgreSQL needs a user; MongoDB and Redis don’t', () => {
    const pg = checkForm({ ...initialValues(kind('postgres')), host: 'h', user: '' }, ctx);
    assert.ok(!pg.ok && pg.errors.user);
    const mongo = checkForm({ ...initialValues(kind('mongodb')), host: 'localhost' }, ctx);
    assert.ok(mongo.ok && !mongo.config.user && !mongo.config.authSource);
    const redis = checkForm({ ...initialValues(kind('redis')), host: 'h' }, ctx);
    assert.ok(redis.ok);
  });

  test('MongoDB options: a fixed list, stable order, no auth tricks, no SRV through SSH', () => {
    const v = { ...initialValues(kind('mongodb')), host: 'localhost', user: 'root' };
    const ok = checkForm({ ...v, options: 'directConnection=true&replicaSet=rs0' }, ctx);
    assert.ok(ok.ok && ok.config.options === 'replicaSet=rs0&directConnection=true' && ok.config.authSource === 'admin');
    const auth = checkForm({ ...v, options: 'authSource=x' }, ctx);
    assert.ok(!auth.ok && /Auth database/.test(auth.errors.options ?? ''));
    const gss = checkForm({ ...v, options: 'authMechanism=GSSAPI' }, ctx);
    assert.ok(!gss.ok);
    const srv = checkForm({ ...v, host: 'c.example.net', srv: true, sshEnabled: true, sshHost: 'h', sshUser: 'u' }, ctx);
    assert.ok(!srv.ok && srv.errors.srv);
  });

  test('Redis database index is a number', () => {
    const bad = checkForm({ ...initialValues(kind('redis')), host: 'h', database: 'cache' }, ctx);
    assert.ok(!bad.ok && /database number/i.test(bad.errors.database ?? ''));
  });
});

describe('query history and saved queries', () => {
  const entry = (sql: string, at = new Date('2026-11-30T10:00:00Z')) =>
    makeEntry({ id: sql.slice(0, 8) + Math.random(), connectionId: 'c', connectionName: 'C', sql, at, results: [{ sql, columns: ['a'], rows: [['1'], ['2']], durationMs: 3 }] });

  test('entries: summary, shortened SQL can’t run again, newest first, capped', () => {
    const e = entry('SELECT 1');
    assert.equal(e.summary, '2 rows');
    const long = entry('x'.repeat(MAX_SQL_LENGTH + 10));
    assert.equal(long.shortened, true);
    let list = [] as ReturnType<typeof entry>[];
    for (let i = 0; i < MAX_ENTRIES + 5; i++) list = addEntry(list, entry(`SELECT ${i}`));
    assert.equal(list.length, MAX_ENTRIES);
    assert.equal(list[0].sql, `SELECT ${MAX_ENTRIES + 4}`);
    assert.deepEqual(readEntries([{ junk: true }, e]), [e]);
  });

  test('grouped by day', () => {
    const groups = groupByDay([entry('a', new Date('2026-11-30T09:00:00')), entry('b', new Date('2026-11-29T09:00:00'))], new Date('2026-11-30T12:00:00'));
    assert.deepEqual(
      groups.map((g) => g.label),
      ['Today', 'Yesterday'],
    );
  });

  test('saved query names and paths', () => {
    assert.equal(nameProblem('Monthly report'), undefined);
    assert.ok(nameProblem(' x'));
    assert.ok(nameProblem('a/b'));
    assert.ok(nameProblem('CON'));
    assert.equal(extensionOf('q.redis'), 'redis');
    assert.equal(extensionOf('.sql'), undefined);
    assert.equal(queryNameOf('daily.js'), 'daily');
    assert.equal(connectionOfPath('/store/queries', '/store/queries/conn-1/daily.sql'), 'conn-1');
    assert.equal(connectionOfPath('/store/queries', '/store/queries/conn-1/sub/daily.sql'), undefined);
  });
});
