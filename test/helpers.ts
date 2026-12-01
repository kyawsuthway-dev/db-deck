// Shared by the tests: run ids, the Docker test databases as connection configs, and a check that skips a database's
// tests when its service isn't running (opt-in services like SQL Server and Oracle often aren't).
import { connect } from 'node:net';
import { after, test, type TestContext } from 'node:test';
import type { SqlConnectionConfig } from '../src/drivers';
import type { ConnectionConfig } from '../src/types';

/** Unique per run, so per-run tables, collections and keys never meet an earlier run's. */
export const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

/** The schema / database where tests create their own objects (and drop only those). */
export const TEST_SCHEMA = 'dbdeck_test';

/** Whether something listens at host:port (1 s). */
export function reachable(host: string, port: number, ms = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Service host names that must be up (`DBDECK_TEST_REQUIRE=postgres,mysql,…`, set by CI): their tests fail instead of
 * being skipped, so a database that didn't start can't turn a run green.
 */
const REQUIRED = new Set((process.env.DBDECK_TEST_REQUIRE ?? '').split(',').map((s) => s.trim()).filter(Boolean));

/**
 * Tests that need one database service: each is skipped, with how to start it, when the service doesn't answer (or
 * fails, when the run requires that service). The check runs once, at the first test.
 */
export function service(label: string, host: string, port: number, start: string) {
  let up: Promise<boolean> | undefined;
  const ready = () => (up ??= reachable(host, port));
  return {
    test(name: string, fn: (t: TestContext) => Promise<void> | void): void {
      test(name, async (t) => {
        if (!(await ready())) {
          if (REQUIRED.has(host)) throw new Error(`${label} isn't running, and this run requires it (DBDECK_TEST_REQUIRE).`);
          t.skip(`${label} isn't running (${start})`);
          return;
        }
        await fn(t);
      });
    },
  };
}

/** Cleanups registered by tests, run in reverse order after the file's tests. Only for what the run created. */
export function cleanup(): (fn: () => Promise<unknown>) => void {
  const steps: (() => Promise<unknown>)[] = [];
  after(async () => {
    for (const step of steps.reverse()) await step().catch(() => {});
  });
  return (fn) => void steps.push(fn);
}

/** The Docker test databases, as the extension would configure them (host names inside the compose network). */
export const SERVERS = {
  postgres: { config: { id: 'pg', name: 'pg', type: 'postgres', host: 'postgres', port: 5432, user: 'postgres', database: 'sample', ssl: 'off' } as SqlConnectionConfig, password: 'postgres', start: 'task up' },
  mysql: { config: { id: 'my', name: 'my', type: 'mysql', host: 'mysql', port: 3306, user: 'root', database: 'sample', ssl: 'off' } as SqlConnectionConfig, password: 'mysql', start: 'task up' },
  sqlserver: {
    config: { id: 'ms', name: 'ms', type: 'sqlserver', host: 'sqlserver', port: 1433, user: 'sa', database: 'sample', ssl: 'no-verify' } as SqlConnectionConfig,
    password: 'DbDeck-sa-2026',
    start: 'task up:sqlserver',
  },
  oracle: { config: { id: 'ora', name: 'ora', type: 'oracle', host: 'oracle', port: 1521, user: 'sample', database: 'FREEPDB1', ssl: 'off' } as SqlConnectionConfig, password: 'sample', start: 'task up:oracle' },
  mongodb: {
    config: { id: 'mg', name: 'mg', type: 'mongodb', host: 'mongo', port: 27017, user: 'root', authSource: 'admin', options: 'directConnection=true', ssl: 'off' } as ConnectionConfig,
    password: 'DbDeck-mongo-2026',
    start: 'task up:mongo',
  },
  redis: { config: { id: 'rd', name: 'rd', type: 'redis', host: 'redis', port: 6379, ssl: 'off', database: '9' } as ConnectionConfig, password: 'DbDeck-redis-2026', start: 'task up:redis' },
  // Compatibility services (task up:compat).
  mongoStandalone: {
    config: { id: 'mgs', name: 'mgs', type: 'mongodb', host: 'mongo-standalone', port: 27017, user: 'root', authSource: 'admin', ssl: 'off' } as ConnectionConfig,
    password: 'DbDeck-mongo-2026',
    start: 'task up:compat',
  },
  valkey: { config: { id: 'vk', name: 'vk', type: 'redis', host: 'valkey', port: 6379, ssl: 'off', database: '9' } as ConnectionConfig, password: 'DbDeck-valkey-2026', start: 'task up:compat' },
  keydb: { config: { id: 'kd', name: 'kd', type: 'redis', host: 'keydb', port: 6379, ssl: 'off', database: '9' } as ConnectionConfig, password: 'DbDeck-keydb-2026', start: 'task up:compat' },
} as const;

/** The test SSH server: through it the databases are reachable by the same host names. */
export const SSH = { host: 'sshd', port: 22, user: 'dbdeck', password: 'dbdeck' } as const;

/** Waits for a promise that should settle within `ms`, or fails the test with `what`. */
export async function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
