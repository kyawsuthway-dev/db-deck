// SSH tunnels through the Docker `sshd` service to each database that's up. Reads only.
import assert from 'node:assert/strict';
import { createSqlDriver } from '../../src/drivers';
import { CANCELLED } from '../../src/drivers/common';
import { MongoDriver } from '../../src/drivers/mongodb';
import { RedisDriver } from '../../src/drivers/redis';
import { SshTunnel } from '../../src/ssh/sshTunnel';
import { cleanup, reachable, service, SERVERS, SSH, within } from '../helpers';

const sshd = service('The SSH test server', SSH.host, SSH.port, 'task up');
const later = cleanup();

const tunnel = () => {
  const t = new SshTunnel({ host: SSH.host, port: SSH.port, user: SSH.user, auth: 'password' }, SSH.password, async () => true);
  later(async () => t.close());
  return (host: string, port: number) => t.openStream(host, port);
};

sshd.test('SSH: PostgreSQL and MySQL through the tunnel (streams, no local port)', async () => {
  const opener = tunnel();
  for (const s of [SERVERS.postgres, SERVERS.mysql]) {
    const d = createSqlDriver(s.config, s.password, opener);
    later(() => d.close());
    const [r] = await d.query('SELECT name FROM customers ORDER BY id');
    assert.ok(!r.error && r.rows.length >= 3, `${s.config.type}: ${r.error}`);
  }
});

sshd.test('SSH: MongoDB and Redis through the tunnel (a 127.0.0.1 port for their own sockets)', async (t) => {
  const opener = tunnel();
  if (await reachable('mongo', 27017)) {
    const m = new MongoDriver(SERVERS.mongodb.config, SERVERS.mongodb.password, opener);
    later(() => m.close());
    assert.equal(await m.count('sample', 'customers'), '3');
  } else t.diagnostic('MongoDB not running: skipped');
  if (await reachable('redis', 6379)) {
    const r = new RedisDriver(SERVERS.redis.config, SERVERS.redis.password, opener);
    later(() => r.close());
    assert.equal((await r.query('PING'))[0].rows[0][0], 'PONG');
    const tls = new RedisDriver({ ...SERVERS.redis.config, port: 6380, ssl: 'no-verify' }, SERVERS.redis.password, opener);
    later(() => tls.close());
    assert.equal((await tls.query('PING'))[0].rows[0][0], 'PONG');
  } else t.diagnostic('Redis not running: skipped');
});

sshd.test('SSH: a wrong password and an untrusted host key are refused', async () => {
  const wrong = new SshTunnel({ host: SSH.host, port: SSH.port, user: SSH.user, auth: 'password' }, 'nope', async () => true);
  later(async () => wrong.close());
  await assert.rejects(wrong.openStream('postgres', 5432));
  const untrusted = new SshTunnel({ host: SSH.host, port: SSH.port, user: SSH.user, auth: 'password' }, SSH.password, async () => false);
  later(async () => untrusted.close());
  await assert.rejects(untrusted.openStream('postgres', 5432));
});

sshd.test('SSH: Cancel reaches PostgreSQL through the tunnel', async () => {
  // PostgreSQL cancels on a second, short-lived connection: it must go through the tunnel too.
  const d = createSqlDriver(SERVERS.postgres.config, SERVERS.postgres.password, tunnel());
  later(() => d.close());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  const results = await within(8000, 'the cancelled statement', d.query('SELECT pg_sleep(10);\nSELECT 1', { signal: controller.signal })).finally(() => clearTimeout(timer));
  assert.equal(results.length, 1);
  assert.equal(results[0].error, CANCELLED);
});
