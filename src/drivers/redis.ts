import type * as redisLibType from './redisLib';
import { commandName, CommandSyntaxError, parseCommandLine, readingCommand, refusedCommand, splitCommandRanges } from '../keyvalue/commandLine';
import { localForward, type LocalForward } from '../ssh/localForward';
import type { Cell, ConnectionConfig, KeyContent, KeyDatabase, KeyEntry, KeyValueDriver, RunOptions, StatementResult, StreamOpener } from '../types';
import { errorMessage, MAX_ROWS, runEach } from './common';
import { bytesText, cellOf, keyText, replyGrid, streamGrid, type StreamEntry } from './redisValues';

type RedisLib = typeof redisLibType;
type Client = InstanceType<RedisLib['Redis']>;

/** SCAN steps per tree load at most, so a sparse pattern over a big database can't run long. */
const MAX_SCAN_STEPS = 50;

/**
 * Redis through ioredis (5.11, loaded on first use from `redisLib.ts`). One client for the command editor on the
 * connection's own database, and one per database the tree browses, so the editor never needs SELECT (decision R8).
 * Every reply is read as bytes (`callBuffer`), so values stay exact (decision R5).
 */
export class RedisDriver implements KeyValueDriver {
  private editor?: Promise<Client>;
  private readonly browse = new Map<number, Promise<Client>>();
  /** Through an SSH tunnel: a 127.0.0.1 port whose sockets go to the server through the tunnel. */
  private forward?: Promise<LocalForward>;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly password: string | undefined,
    private readonly opener?: StreamOpener,
  ) {}

  async connect(): Promise<void> {
    await this.editorClient();
  }

  defaultDatabase(): number {
    const n = Number(this.config.database ?? '');
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  }

  async listDatabases(all: boolean): Promise<KeyDatabase[]> {
    const client = await this.editorClient();
    const own = this.defaultDatabase();
    const counts = new Map<number, { keys: number; expires: number }>();
    try {
      const info = String(await client.call('INFO', 'keyspace'));
      for (const m of info.matchAll(/^db(\d+):keys=(\d+),expires=(\d+)/gm)) counts.set(Number(m[1]), { keys: Number(m[2]), expires: Number(m[3]) });
    } catch {
      // A login without INFO still sees its own database.
    }
    let indexes: number[];
    if (all) {
      let total = 16;
      try {
        const reply = (await client.call('CONFIG', 'GET', 'databases')) as string[];
        const n = Number(reply[1]);
        if (Number.isSafeInteger(n) && n > 0) total = n;
      } catch {
        // Managed services often refuse CONFIG: Redis's default is 16.
      }
      indexes = [...Array(Math.max(total, own + 1)).keys()];
    } else {
      indexes = [...new Set([own, ...counts.keys()])].sort((a, b) => a - b);
    }
    return indexes.map((index) => ({ index, own: index === own, ...counts.get(index) }));
  }

  async scanKeys(database: number, pattern: string, cursor: string, count: number): Promise<{ cursor: string; keys: KeyEntry[] }> {
    const client = await this.browseClient(database);
    const found: Uint8Array[] = [];
    let next = cursor;
    for (let step = 0; step < MAX_SCAN_STEPS; step++) {
      const [c, keys] = (await client.callBuffer('SCAN', next, 'MATCH', pattern || '*', 'COUNT', String(count))) as [Buffer, Buffer[]];
      next = c.toString();
      found.push(...keys);
      if (next === '0' || found.length >= count) break;
    }
    const pipeline = client.pipeline();
    for (const key of found) {
      pipeline.type(Buffer.from(key));
      pipeline.pttl(Buffer.from(key));
    }
    const replies = found.length ? ((await pipeline.exec()) ?? []) : [];
    const keys = found.map((key, i) => ({
      key,
      name: keyText(key),
      type: String(replies[2 * i]?.[1] ?? 'none'),
      ttlMs: Number(replies[2 * i + 1]?.[1] ?? -1),
    }));
    return { cursor: next, keys };
  }

  async readKey(database: number, key: Uint8Array): Promise<KeyContent> {
    const client = await this.browseClient(database);
    const k = Buffer.from(key);
    const [type, ttlMs] = await Promise.all([client.type(k), client.pttl(k)]);
    const memory = await client.call('MEMORY', 'USAGE', k).then(
      (n) => (typeof n === 'number' ? n : undefined),
      () => undefined,
    );
    const notes = new Set<string>();
    const cell = (v: unknown): Cell => cellOf(v, notes);
    const base = { type, ttlMs: Number(ttlMs), memory };
    const done = (c: Omit<KeyContent, 'type' | 'ttlMs' | 'memory'>): KeyContent => ({ ...base, ...c, messages: [...(c.messages ?? []), ...notes] });
    const scanAll = async (command: 'HSCAN' | 'SSCAN', pairs: boolean) => {
      const rows: Cell[][] = [];
      let cursor = '0';
      do {
        const [c, items] = (await client.callBuffer(command, k, cursor, 'COUNT', '1000')) as [Buffer, Buffer[]];
        cursor = c.toString();
        if (pairs) for (let i = 0; i + 1 < items.length; i += 2) rows.push([cell(items[i]), cell(items[i + 1])]);
        else for (const item of items) rows.push([cell(item)]);
      } while (cursor !== '0' && rows.length < MAX_ROWS);
      return rows.slice(0, MAX_ROWS);
    };
    switch (type) {
      case 'none':
        return done({ columns: [], rows: [], truncated: false, messages: ['This key doesn’t exist (any more).'] });
      case 'string': {
        const length = Number(await client.strlen(k));
        const value = (await client.callBuffer('GET', k)) as Buffer | null;
        const shown = value ? bytesText(value) : undefined;
        if (shown?.shortened) notes.add(`The value is ${length.toLocaleString('en-US')} bytes; DB Deck shows the first 1 MB.`);
        return done({ columns: ['value'], rows: [[shown ? shown.text : null]], length, truncated: false });
      }
      case 'hash': {
        const length = Number(await client.hlen(k));
        const rows = await scanAll('HSCAN', true);
        return done({ columns: ['field', 'value'], rows, length, truncated: rows.length < length });
      }
      case 'set': {
        const length = Number(await client.scard(k));
        const rows = await scanAll('SSCAN', false);
        return done({ columns: ['member'], rows, length, truncated: rows.length < length });
      }
      case 'list': {
        const length = Number(await client.llen(k));
        const items = (await client.callBuffer('LRANGE', k, '0', String(MAX_ROWS - 1))) as Buffer[];
        return done({ columns: ['index', 'value'], rows: items.map((v, i) => [String(i), cell(v)]), length, truncated: items.length < length });
      }
      case 'zset': {
        const length = Number(await client.zcard(k));
        const items = (await client.callBuffer('ZRANGE', k, '0', String(MAX_ROWS - 1), 'WITHSCORES')) as Buffer[];
        const rows: Cell[][] = [];
        for (let i = 0; i + 1 < items.length; i += 2) rows.push([cell(items[i]), items[i + 1].toString()]);
        return done({ columns: ['member', 'score'], rows, length, truncated: rows.length < length });
      }
      case 'stream': {
        const length = Number(await client.xlen(k));
        const entries = (await client.callBuffer('XRANGE', k, '-', '+', 'COUNT', String(MAX_ROWS))) as StreamEntry[];
        const grid = streamGrid(entries, notes);
        return done({ columns: grid.columns, rows: grid.rows, length, truncated: entries.length < length });
      }
      case 'ReJSON-RL': {
        const value = (await client.callBuffer('JSON.GET', k)) as Buffer | null;
        return done({ columns: ['value'], rows: [[value ? cell(value) : null]], truncated: false });
      }
      default:
        return done({ columns: [], rows: [], truncated: false, messages: [`DB Deck can’t show ${type} values yet; the command editor can read them.`] });
    }
  }

  /**
   * The command editor's text: one command per line (decisions R7–R10). Every line is parsed and checked first, so a
   * quoting error, a refused command or a write on a read-only connection runs nothing. Cancel and the timeout stop
   * waiting by closing the editor's connection; Redis finishes the command it's running.
   */
  async query(text: string, options?: RunOptions): Promise<StatementResult[]> {
    const { commandFlags } = redisLib();
    const commands: { text: string; args: Uint8Array[] }[] = [];
    for (const r of splitCommandRanges(text)) {
      const fail = (error: string): StatementResult[] => [{ sql: r.text, columns: [], rows: [], durationMs: 0, error }];
      let args: Uint8Array[];
      try {
        args = parseCommandLine(r.text);
      } catch (err) {
        if (err instanceof CommandSyntaxError) return fail(err.message);
        throw err;
      }
      const refused = refusedCommand(args, commandFlags);
      if (refused) return fail(refused);
      if (this.config.readOnly && !readingCommand(args, commandFlags)) {
        return fail('This connection is read-only, so DB Deck runs only commands that read (GET, HGETALL, SCAN, INFO, …).');
      }
      commands.push({ text: r.text, args });
    }
    if (!commands.length) return [];
    const opened = this.editorClient();
    const client = await opened;
    let next = 0;
    let inMulti = false;
    // Cancel / the timeout: stop waiting now (closing the socket waits for a busy server to answer).
    let stop: (err: Error) => void = () => {};
    const results = await runEach(
      commands.map((c) => c.text),
      async () => {
        const { args } = commands[next++];
        const { name } = commandName(args);
        const words = args.slice(0, 8).map((a) => new TextDecoder().decode(a).toUpperCase());
        try {
          const stopped = new Promise<never>((_, reject) => (stop = reject));
          const reply = await Promise.race([client.callBuffer(name, ...args.slice(1).map((a) => Buffer.from(a))), stopped]);
          if (name === 'MULTI') inMulti = true;
          if (name === 'EXEC' || name === 'DISCARD') inMulti = false;
          return replyGrid(reply, words);
        } catch (err) {
          throw new Error(errorMessage(err));
        }
      },
      {
        ...options,
        // Redis can't stop a command once it runs; closing the connection stops waiting for it.
        cancel: async () => {
          stop(new Error('Connection is closed.'));
          // The next run opens a new client at once; this one ends only when the busy server lets go.
          if (this.editor === opened) this.editor = undefined;
          client.disconnect();
        },
        isCancelError: (err) => /Connection is closed/i.test(errorMessage(err)),
      },
    );
    // A transaction belongs to one run: one left open would hold the next run's commands.
    if (inMulti) {
      await client.call('DISCARD').catch(() => {});
      const last = results[results.length - 1];
      if (last) last.messages = [...(last.messages ?? []), 'MULTI without EXEC: DB Deck sent DISCARD, so nothing queued ran.'];
    }
    return results;
  }

  async close(): Promise<void> {
    const clients = [this.editor, ...this.browse.values()];
    this.editor = undefined;
    this.browse.clear();
    await Promise.all(clients.map(async (c) => (await c?.catch(() => undefined))?.quit().catch(() => {})));
    const forward = this.forward;
    this.forward = undefined;
    if (forward) (await forward.catch(() => undefined))?.close();
  }

  private editorClient(): Promise<Client> {
    if (!this.editor) {
      const opening: Promise<Client> = this.open(this.defaultDatabase(), () => {
        if (this.editor === opening) this.editor = undefined;
      });
      this.editor = opening;
    }
    return this.editor;
  }

  private browseClient(database: number): Promise<Client> {
    if (!Number.isSafeInteger(database) || database < 0) return Promise.reject(new Error('Not a database index.'));
    let client = this.browse.get(database);
    if (!client) {
      const opening: Promise<Client> = this.open(database, () => {
        if (this.browse.get(database) === opening) this.browse.delete(database);
      });
      client = opening;
      this.browse.set(database, client);
    }
    return client;
  }

  /** A connected client on `database`; `forget` drops it when it closes, so the next call opens a new one. */
  private async open(database: number, forget: () => void): Promise<Client> {
    const c = this.config;
    const { Redis } = redisLib();
    if (!c.host) throw new Error('No host set for this connection.');
    const port = c.port ?? 6379;
    const through = this.opener ? await (this.forward ??= localForward(this.opener, c.host, port)) : undefined;
    const tls = c.ssl === 'require' || c.ssl === 'no-verify';
    let lastError: unknown;
    const client = new Redis({
      host: through ? '127.0.0.1' : c.host,
      port: through ? through.port : port,
      ...(c.user ? { username: c.user } : {}),
      ...(this.password ? { password: this.password } : {}),
      db: database,
      // The certificate is checked against the real host name, also through a tunnel (SNI + host name check).
      ...(tls ? { tls: { servername: c.host, rejectUnauthorized: c.ssl !== 'no-verify' } } : {}),
      connectionName: 'DB-Deck',
      lazyConnect: true,
      // The ready check runs INFO, which a limited login may not have; nothing is queued while disconnected.
      enableReadyCheck: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      // No reconnecting behind the user's back: a closed client is replaced on the next call.
      retryStrategy: () => null,
      connectTimeout: 10_000,
    });
    client.on('error', (err: unknown) => (lastError = err));
    client.on('end', forget);
    try {
      await client.connect();
      // connect() resolves before the server answers AUTH: a PING proves the sign-in too.
      await client.ping();
    } catch (err) {
      client.disconnect();
      forget();
      throw connectError(lastError ?? err, c);
    }
    try {
      const mode = /redis_mode:(\w+)/.exec(String(await client.call('INFO', 'server')))?.[1];
      if (mode === 'cluster' || mode === 'sentinel') {
        client.disconnect();
        forget();
        throw new Error(`This is a Redis ${mode === 'cluster' ? 'Cluster node' : 'Sentinel'}: DB Deck connects to single servers and replicas only (decision R9).`);
      }
    } catch (err) {
      // A login without INFO: it can't be checked, so carry on.
      if (/DB Deck connects to single servers/.test(errorMessage(err))) throw err;
    }
    return client;
  }
}

/** ioredis and its command table, loaded on first use: dist/redis.js in the extension (esbuild.mjs LIBRARY_BUNDLES). */
function redisLib(): RedisLib {
  return require('./redisLib') as RedisLib;
}

/** A connection failure that says what to check (never the password). */
function connectError(err: unknown, c: ConnectionConfig): Error {
  const message = errorMessage(err);
  if (/WRONGPASS|invalid password|invalid username-password/i.test(message)) {
    return new Error(`Sign-in failed for ${c.user || 'the default user'}: check the user and password.`);
  }
  if (/NOAUTH/i.test(message)) return new Error('This server needs a password (and possibly a user).');
  if (/self[- ]signed certificate|unable to verify|certificate/i.test(message)) {
    return new Error(`${message}. If this server uses a self-signed certificate, set Encryption to "SSL, allow self-signed".`);
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/.test(message)) return new Error(`Couldn’t reach the server: ${message}`);
  return new Error(message);
}
