// Redis against the Docker `redis` service. Reads the seeded database 0; writes only keys under
// `dbdeck:test:<run>:*` in database 9, each with an expiry, and deletes only keys this run created.
import assert from 'node:assert/strict';
import { RedisDriver } from '../../src/drivers/redis';
import { buildKeyChanges, KeyConflict } from '../../src/keyvalue/changes';
import type { KeyContent } from '../../src/types';
import { cleanup, RUN, service, SERVERS } from '../helpers';

const { config, password, start } = SERVERS.redis;
const redis = service('Redis', 'redis', 6379, start);
const later = cleanup();
const P = `dbdeck:test:${RUN}`;
const DB = 9;
const B = (s: string) => Buffer.from(s);

const open = (extra: Partial<typeof config> = {}, pw: string | undefined = password) => {
  const d = new RedisDriver({ ...config, ...extra }, pw);
  later(() => d.close());
  return d;
};
let main: RedisDriver | undefined;
const d = () => (main ??= open());
const run = async (cmd: string) => {
  const [r] = await d().query(cmd);
  assert.equal(r.error, undefined, `${cmd}: ${r.error}`);
  return r;
};
const read = (key: string) => d().readKey(DB, B(key));
const save = (key: string, c: KeyContent, pending: unknown) => d().applyKeyChanges(DB, B(key), c.type, buildKeyChanges(pending, c));

redis.test('Redis: databases, SCAN with Load More, every type read exactly', async () => {
  assert.ok((await d().listDatabases(false)).some((x) => x.index === 0 && (x.keys ?? 0) > 2500));
  const first = await d().scanKeys(0, '*', '0', 1000);
  assert.ok(first.keys.length >= 1000 && first.cursor !== '0');
  const cell = (c: KeyContent, row = 0, col = 0) => c.rows[row]?.[col];
  const seed = (k: string) => d().readKey(0, B(k));
  assert.equal(cell(await seed('bin:png')), '0x89504e470d0a1a0a00fffe');
  assert.equal(cell(await seed('text:unicode')), 'ŝtr 😀 မြန်မာ');
  assert.equal(cell(await seed('text:quotes')), 'O\'Brien said "hi"\nsecond line');
  const big = await seed('big:string');
  assert.ok(String(cell(big)).length === 1048576 && big.length === 1572864 && big.messages?.some((m) => /first 1 MB/.test(m)));
  const hash = await seed('big:hash');
  assert.ok(hash.rows.length === 10000 && hash.length === 12000 && hash.truncated);
  assert.deepEqual(
    (await seed('leaderboard')).rows.map((r) => r[1]),
    ['-inf', '1e-7', '1.5', '42', '100', 'inf'],
  );
  assert.equal((await seed('events')).columns[0], 'id');
  assert.ok(String(cell(await seed('doc:1'))).includes('9007199254740993'));
  assert.equal((await seed('no:such:key')).type, 'none');
});

redis.test('Redis: the command editor — replies, MULTI left open, refusals, read-only, the reader user', async () => {
  const r = await d().query(`SET ${P}:a "hello world" EX 3600\nHSET ${P}:h f1 v1 f2 v2\nEXPIRE ${P}:h 3600\nHGETALL ${P}:h\nGET ${P}:missing`);
  assert.ok(r.every((x) => !x.error));
  assert.deepEqual(r[3].columns, ['field', 'value']);
  assert.equal(r[4].rows[0][0], null);
  const open1 = await d().query(`MULTI\nINCR ${P}:n`);
  assert.match(open1.at(-1)?.messages?.join() ?? '', /DISCARD/);
  assert.equal((await run(`GET ${P}:n`)).rows[0][0], null);
  const refused = await d().query(`GET ${P}:a\nSELECT 1\nGET ${P}:a`);
  assert.ok(refused.length === 1 && /SELECT/.test(refused[0].error ?? ''));
  const ro = open({ readOnly: true });
  assert.match((await ro.query('SET x 1'))[0].error ?? '', /read-only/);
  assert.ok((await ro.query('INFO server\nCONFIG GET maxmemory'))[1].columns.join() === 'name,value');
  const reader = open({ user: 'reader' }, 'reader');
  assert.match((await reader.query(`SET ${P}:r 1`))[0].error ?? '', /NOPERM/);
});

redis.test('Redis: the timeout stops waiting and the next run reconnects', async () => {
  const w = open();
  const [r] = await w.query('EVAL "local i = 0 while i < 100000000 do i = i + 1 end return i" 0', { timeoutMs: 200 });
  assert.match(r.error ?? '', /Cancelled after 0\.2 s/);
  await new Promise((res) => setTimeout(res, 1500));
  assert.equal((await w.query('PING'))[0].rows[0]?.[0], 'PONG');
});

redis.test('Redis: key edits per type, TTL kept, conflicts write nothing', async () => {
  await run(`SET ${P}:str hello EX 3600`);
  let c = await read(`${P}:str`);
  await save(`${P}:str`, c, { updates: [{ row: 0, col: 0, value: 'world ŝ' }] });
  assert.equal((await read(`${P}:str`)).rows[0][0], 'world ŝ');
  assert.ok(Number((await run(`PTTL ${P}:str`)).rows[0][0]) > 3_000_000);

  await run(`HSET ${P}:hash a 1 b 2 c 3`);
  await run(`EXPIRE ${P}:hash 3600`);
  c = await read(`${P}:hash`);
  const at = (name: string) => c.rows.findIndex((r) => r[0] === name);
  await save(`${P}:hash`, c, { updates: [{ row: at('a'), col: 1, value: '10' }], deletes: [at('b')], inserts: [[{ col: 0, value: 'd' }, { col: 1, value: '4' }]] });
  assert.deepEqual((await run(`HGETALL ${P}:hash`)).rows.map((r) => r.join('=')).sort(), ['a=10', 'c=3', 'd=4']);
  c = await read(`${P}:hash`);
  await run(`HSET ${P}:hash c 33`);
  await assert.rejects(save(`${P}:hash`, c, { updates: [{ row: c.rows.findIndex((r) => r[0] === 'a'), col: 1, value: 'A' }], deletes: [c.rows.findIndex((r) => r[0] === 'c')] }), KeyConflict);
  assert.equal((await run(`HGET ${P}:hash a`)).rows[0][0], '10');

  await run(`RPUSH ${P}:list x0 x1 x2 x3`);
  await run(`EXPIRE ${P}:list 3600`);
  c = await read(`${P}:list`);
  await save(`${P}:list`, c, { updates: [{ row: 1, col: 1, value: 'X1' }], deletes: [0], inserts: [[{ col: 1, value: 'x4' }]] });
  assert.deepEqual(
    (await run(`LRANGE ${P}:list 0 -1`)).rows.map((r) => r[1]),
    ['X1', 'x2', 'x3', 'x4'],
  );
  c = await read(`${P}:list`);
  await run(`LPUSH ${P}:list front`);
  await assert.rejects(save(`${P}:list`, c, { deletes: [0] }), KeyConflict);
});

redis.test('Redis: a write between the checks and EXEC aborts the save', async () => {
  const w = open();
  await w.query(`SET ${P}:watch v1 EX 3600`);
  const c = await w.readKey(DB, B(`${P}:watch`));
  const other = open();
  // Reach into the save's client: another client writes after the checks, just before EXEC.
  const inner = w as unknown as { open: (db: number, forget: () => void) => Promise<{ multi: (...a: unknown[]) => { exec: () => Promise<unknown> } }> };
  const original = inner.open.bind(w);
  inner.open = async (db, forget) => {
    const client = await original(db, forget);
    const multi = client.multi.bind(client);
    client.multi = (...a: unknown[]) => {
      const tx = multi(...a);
      const exec = tx.exec.bind(tx);
      tx.exec = async () => {
        await other.query(`SET ${P}:watch sneaky KEEPTTL`);
        return exec();
      };
      return tx;
    };
    return client;
  };
  await assert.rejects(w.applyKeyChanges(DB, B(`${P}:watch`), c.type, buildKeyChanges({ updates: [{ row: 0, col: 0, value: 'mine' }] }, c)), /changed while DB Deck was saving/);
  inner.open = original;
  assert.equal((await w.readKey(DB, B(`${P}:watch`))).rows[0][0], 'sneaky');
});

redis.test('Redis: key actions — New Key, TTL, RENAMENX, UNLINK; read-only refused', async () => {
  const k = `${P}:act`;
  await d().createKey(DB, B(k), { type: 'hash', field: B('f'), value: B('v') });
  await assert.rejects(d().createKey(DB, B(k), { type: 'string', value: B('x') }), KeyConflict);
  await d().setTtl(DB, B(k), 3_600_000);
  assert.ok(Number((await run(`PTTL ${k}`)).rows[0][0]) > 3_000_000);
  await run(`SET ${P}:taken 1 EX 3600`);
  await assert.rejects(d().renameKey(DB, B(k), B(`${P}:taken`)), KeyConflict);
  await d().renameKey(DB, B(k), B(`${k}2`));
  // Deletes only the key this test created.
  await d().deleteKey(DB, B(`${k}2`));
  assert.equal((await run(`EXISTS ${k}2`)).rows[0][0], '0');
  const ro = open({ readOnly: true });
  for (const p of [ro.setTtl(DB, B(`${P}:taken`), 1000), ro.deleteKey(DB, B(`${P}:taken`)), ro.createKey(DB, B(`${P}:no`), { type: 'string', value: B('v') })]) await assert.rejects(p, /read-only/);
});

redis.test('Redis: the Server panel — status, settings without passwords, clients, Kill Client, slow log', async () => {
  const status = Object.fromEntries((await d().serverStatus()).map((i) => [i.label, i]));
  assert.match(status.Server.value, /^Redis \d/);
  const settings = await d().serverSettings();
  assert.ok(settings.length > 100 && !JSON.stringify(settings).includes(password));
  const victim = open();
  const id = String((await victim.query('CLIENT ID'))[0].rows[0][0]);
  assert.ok((await d().listProcesses()).some((p) => p.id === id && p.own));
  // Kills only the client this test opened.
  await d().endProcess(id, 'terminate');
  assert.ok(!(await d().listProcesses()).some((p) => p.id === id));
  await assert.rejects(d().endProcess(id, 'cancel'), /can’t stop a running command/);
  assert.ok(Array.isArray(await d().slowLog()));
});
