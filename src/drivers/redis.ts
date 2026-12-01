import { randomUUID } from 'crypto';
import type * as redisLibType from './redisLib';
import { cliArg, keyCommands, KeyConflict } from '../keyvalue/changes';
import { commandName, CommandSyntaxError, parseCommandLine, readingCommand, refusedCommand, splitCommandRanges } from '../keyvalue/commandLine';
import { localForward, type LocalForward } from '../ssh/localForward';
import type { Cell, ConnectionConfig, ExplainResult, KeyChange, KeyContent, KeyDatabase, KeyEntry, KeyValueDriver, NewKey, RunOptions, ServerItem, ServerProcess, SlowLogEntry, StatementResult, StreamOpener } from '../types';
import { errorMessage, formatDuration, MAX_ROWS, runEach } from './common';
import { bytesText, cellOf, keyText, MAX_VALUE_BYTES, replyGrid, streamGrid, type StreamEntry } from './redisValues';

type RedisLib = typeof redisLibType;
type Client = InstanceType<RedisLib['Redis']>;

/** SCAN steps per tree load at most, so a sparse pattern over a big database can't run long. */
const MAX_SCAN_STEPS = 50;

/**
 * Redis through ioredis (5.11, loaded on first use from `redisLib.ts`). One client for the command editor on the
 * connection's own database, and one per database the tree browses, so the editor never needs SELECT.
 * Every reply is read as bytes (`callBuffer`), so values stay exact.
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
    // The tree's own client, so a long command in the editor doesn't hold the listing up (or a Cancel break it).
    const client = await this.browseClient(this.defaultDatabase());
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
    // The exact bytes behind editable cells; shortened ones aren't kept, so they can't be matched.
    const keep = (b: Buffer): Uint8Array | undefined => (b.length > MAX_VALUE_BYTES ? undefined : b);
    const base = { type, ttlMs: Number(ttlMs), memory };
    const done = (c: Omit<KeyContent, 'type' | 'ttlMs' | 'memory'>): KeyContent => ({ ...base, ...c, messages: [...(c.messages ?? []), ...notes] });
    const scanAll = async (command: 'HSCAN' | 'SSCAN', pairs: boolean) => {
      const rows: Cell[][] = [];
      const raw: (Uint8Array | undefined)[][] = [];
      let cursor = '0';
      do {
        const [c, items] = (await client.callBuffer(command, k, cursor, 'COUNT', '1000')) as [Buffer, Buffer[]];
        cursor = c.toString();
        if (pairs) {
          for (let i = 0; i + 1 < items.length; i += 2) {
            rows.push([cell(items[i]), cell(items[i + 1])]);
            raw.push([keep(items[i]), keep(items[i + 1])]);
          }
        } else {
          for (const item of items) {
            rows.push([cell(item)]);
            raw.push([keep(item)]);
          }
        }
      } while (cursor !== '0' && rows.length < MAX_ROWS);
      return { rows: rows.slice(0, MAX_ROWS), raw: raw.slice(0, MAX_ROWS) };
    };
    switch (type) {
      case 'none':
        return done({ columns: [], rows: [], truncated: false, messages: ['This key doesn’t exist (any more).'] });
      case 'string': {
        const length = Number(await client.strlen(k));
        const value = (await client.callBuffer('GET', k)) as Buffer | null;
        const shown = value ? bytesText(value) : undefined;
        if (shown?.shortened) notes.add(`The value is ${length.toLocaleString('en-US')} bytes; DB Deck shows the first 1 MB.`);
        return done({ columns: ['value'], rows: [[shown ? shown.text : null]], raw: [[value ? keep(value) : undefined]], length, truncated: false });
      }
      case 'hash': {
        const length = Number(await client.hlen(k));
        const { rows, raw } = await scanAll('HSCAN', true);
        return done({ columns: ['field', 'value'], rows, raw, length, truncated: rows.length < length });
      }
      case 'set': {
        const length = Number(await client.scard(k));
        const { rows, raw } = await scanAll('SSCAN', false);
        return done({ columns: ['member'], rows, raw, length, truncated: rows.length < length });
      }
      case 'list': {
        const length = Number(await client.llen(k));
        const items = (await client.callBuffer('LRANGE', k, '0', String(MAX_ROWS - 1))) as Buffer[];
        return done({ columns: ['index', 'value'], rows: items.map((v, i) => [String(i), cell(v)]), raw: items.map((v) => [undefined, keep(v)]), length, truncated: items.length < length });
      }
      case 'zset': {
        const length = Number(await client.zcard(k));
        const items = (await client.callBuffer('ZRANGE', k, '0', String(MAX_ROWS - 1), 'WITHSCORES')) as Buffer[];
        const rows: Cell[][] = [];
        const raw: (Uint8Array | undefined)[][] = [];
        for (let i = 0; i + 1 < items.length; i += 2) {
          rows.push([cell(items[i]), items[i + 1].toString()]);
          raw.push([keep(items[i]), items[i + 1]]);
        }
        return done({ columns: ['member', 'score'], rows, raw, length, truncated: rows.length < length });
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
   * The command editor's text: one command per line. Every line is parsed and checked first, so a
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

  /**
   * One save of a key view: on a short-lived client, WATCH the key, re-read the type and every
   * original the changes touch, and only if all match send the commands in one MULTI / EXEC. EXEC answering nil
   * (the key changed after WATCH) is a conflict too. Nothing is written on a conflict.
   */
  async applyKeyChanges(database: number, key: Uint8Array, type: string, changes: KeyChange[]): Promise<void> {
    this.refuseReadOnly();
    if (!changes.length) return;
    const k = Buffer.from(key);
    const client = await this.open(database, () => {});
    try {
      await client.callBuffer('WATCH', k);
      const checks = client.pipeline();
      checks.callBuffer('TYPE', k);
      for (const c of changes) {
        const read = originalRead(c);
        if (read) checks.callBuffer(read[0], k, ...read.slice(1).map((a) => (typeof a === 'string' ? a : Buffer.from(a))));
      }
      const answers = (await checks.exec()) ?? [];
      const conflict = (what: string) => new KeyConflict(`${what} Nothing was saved: show the key again to see its current value.`);
      if (answers[0]?.[0]) throw new Error(errorMessage(answers[0][0]));
      const now = bytesString(answers[0]?.[1]);
      if (now !== type) {
        await client.call('UNWATCH');
        throw conflict(now === 'none' ? 'The key was deleted since it was read.' : `The key is now a ${now}.`);
      }
      // Only now: with another type, the reads fail with WRONGTYPE.
      const replies = answers.map(([err, reply]) => {
        if (err) throw new Error(errorMessage(err));
        return reply;
      });
      let i = 1;
      for (const c of changes) {
        if (!originalRead(c)) continue;
        if (!originalMatches(c, replies[i++])) {
          await client.call('UNWATCH');
          throw conflict(describeConflict(c));
        }
      }
      const marker = Buffer.from(`dbdeck:deleted:${randomUUID()}`);
      const commands = keyCommands(key, changes, marker).map(([name, ...args]) => [Buffer.from(name).toString(), ...args.map((a) => Buffer.from(a))]);
      const tx = client.multi();
      for (const [name, ...args] of commands) tx.callBuffer(name as string, ...(args as Buffer[]));
      const result = await tx.exec();
      if (result === null) throw conflict('The key changed while DB Deck was saving.');
      const failed = result.findIndex(([err]) => err);
      if (failed >= 0) {
        // Redis doesn't roll back a transaction whose command fails at run time (the checks above make this rare).
        throw new Error(`Redis refused ${commands[failed][0]} (${errorMessage(result[failed][0])})${failed ? `; the ${failed} command${failed === 1 ? '' : 's'} before it in the transaction were applied` : ''}. Show the key again to see its current value.`);
      }
    } finally {
      await client.quit().catch(() => client.disconnect());
    }
  }

  async setTtl(database: number, key: Uint8Array, ttlMs: number | undefined): Promise<void> {
    this.refuseReadOnly();
    const client = await this.browseClient(database);
    const k = Buffer.from(key);
    if (ttlMs === undefined) {
      if (!Number(await client.exists(k))) throw new Error(GONE);
      await client.persist(k);
      return;
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('A TTL is a whole number of milliseconds above 0.');
    if (!Number(await client.pexpire(k, ttlMs))) throw new Error(GONE);
  }

  async renameKey(database: number, key: Uint8Array, to: Uint8Array): Promise<void> {
    this.refuseReadOnly();
    if (!to.length) throw new Error('A key name can’t be empty.');
    const client = await this.browseClient(database);
    let renamed: unknown;
    try {
      renamed = await client.callBuffer('RENAMENX', Buffer.from(key), Buffer.from(to));
    } catch (err) {
      if (/no such key/i.test(errorMessage(err))) throw new Error(GONE);
      throw err;
    }
    if (!Number(renamed)) throw new KeyConflict(`A key named ${cliArg(to)} already exists in db${database}. Nothing was renamed.`);
  }

  async deleteKey(database: number, key: Uint8Array): Promise<void> {
    this.refuseReadOnly();
    const client = await this.browseClient(database);
    const k = Buffer.from(key);
    let removed: unknown;
    try {
      // UNLINK frees a big value in the background (Redis 4.0+).
      removed = await client.callBuffer('UNLINK', k);
    } catch (err) {
      if (!/unknown command/i.test(errorMessage(err))) throw err;
      removed = await client.callBuffer('DEL', k);
    }
    if (!Number(removed)) throw new Error(GONE);
  }

  async createKey(database: number, key: Uint8Array, value: NewKey): Promise<void> {
    this.refuseReadOnly();
    if (!key.length) throw new Error('A key name can’t be empty.');
    const k = Buffer.from(key);
    const command: Buffer[] =
      value.type === 'string'
        ? [Buffer.from('SET'), k, Buffer.from(value.value)]
        : value.type === 'hash'
          ? [Buffer.from('HSET'), k, Buffer.from(value.field), Buffer.from(value.value)]
          : value.type === 'list'
            ? [Buffer.from('RPUSH'), k, Buffer.from(value.value)]
            : value.type === 'set'
              ? [Buffer.from('SADD'), k, Buffer.from(value.member)]
              : [Buffer.from('ZADD'), k, Buffer.from(value.score), Buffer.from(value.member)];
    const taken = () => new KeyConflict(`A key named ${cliArg(key)} already exists in db${database}. Nothing was created.`);
    const client = await this.open(database, () => {});
    try {
      await client.callBuffer('WATCH', k);
      if (Number(await client.exists(k))) {
        await client.call('UNWATCH');
        throw taken();
      }
      const result = await client.multi().callBuffer(command[0].toString(), ...command.slice(1)).exec();
      if (result === null) throw taken();
      if (result[0]?.[0]) throw new Error(errorMessage(result[0][0]));
    } finally {
      await client.quit().catch(() => client.disconnect());
    }
  }

  // --- Server panel. Read through the connection's own browse client, so a long
  // command in the editor doesn't hold the panel up.

  async explain(): Promise<ExplainResult> {
    throw new Error('Redis has no query plans to explain.');
  }

  /** INFO, as cards: which server (Redis, Valkey, KeyDB), uptime, clients, memory, keys, persistence, replication. */
  async serverStatus(): Promise<ServerItem[]> {
    const client = await this.browseClient(this.defaultDatabase());
    let text: string;
    try {
      text = String(await client.call('INFO'));
    } catch (err) {
      const why = noPermission(err) ? 'Needs INFO (+info)' : errorMessage(err);
      return ['Server', 'Uptime', 'Clients', 'Memory', 'Keys', 'Persistence', 'Replication'].map((label) => ({ label, value: 'n/a', detail: why }));
    }
    const info = parseInfo(text);
    const n = (k: string) => Number(info.get(k) ?? 0).toLocaleString('en-US');
    const items: ServerItem[] = [];
    items.push({ label: 'Server', value: serverName(info), detail: [info.get('redis_mode') && `${info.get('redis_mode')} mode`, info.get('os')].filter(Boolean).join(' · ') || undefined });
    if (info.has('uptime_in_seconds')) items.push({ label: 'Uptime', value: formatDuration(Number(info.get('uptime_in_seconds'))) });
    if (info.has('connected_clients')) items.push({ label: 'Clients', value: `${n('connected_clients')} connected`, detail: `${n('blocked_clients')} blocked` });
    if (info.has('used_memory')) {
      const max = Number(info.get('maxmemory') ?? 0);
      items.push({
        label: 'Memory',
        value: `${info.get('used_memory_human') ?? `${n('used_memory')} B`} used`,
        detail: [`peak ${info.get('used_memory_peak_human') ?? '?'}`, max ? `limit ${info.get('maxmemory_human') ?? max} (${info.get('maxmemory_policy') ?? ''})` : 'no limit'].join(' · '),
      });
    }
    const dbs = [...info].filter(([k]) => /^db\d+$/.test(k));
    const keys = dbs.reduce((sum, [, v]) => sum + Number(/keys=(\d+)/.exec(v)?.[1] ?? 0), 0);
    items.push({ label: 'Keys', value: keys.toLocaleString('en-US'), detail: dbs.map(([k, v]) => `${k}: ${/keys=(\d+)/.exec(v)?.[1] ?? 0}`).join(', ') || 'no keys' });
    if (info.has('total_commands_processed')) {
      const hits = Number(info.get('keyspace_hits') ?? 0);
      const misses = Number(info.get('keyspace_misses') ?? 0);
      items.push({
        label: 'Commands',
        value: n('total_commands_processed'),
        detail: [`${n('instantaneous_ops_per_sec')} per second now`, hits + misses ? `hit rate ${((hits / (hits + misses)) * 100).toFixed(1)}%` : ''].filter(Boolean).join(' · '),
      });
    }
    if (info.has('aof_enabled') || info.has('rdb_last_save_time')) {
      const aof = info.get('aof_enabled') === '1';
      const saved = Number(info.get('rdb_last_save_time') ?? 0);
      items.push({
        label: 'Persistence',
        value: aof ? 'AOF on' : 'RDB snapshots only',
        detail: [saved ? `last snapshot ${utcText(saved)}` : '', `${n('rdb_changes_since_last_save')} changes since`].filter(Boolean).join(' · '),
      });
    }
    if (info.has('role')) {
      const role = info.get('role')!;
      items.push({
        label: 'Replication',
        value: role === 'master' ? 'Primary' : role === 'slave' ? 'Replica' : role,
        detail: role === 'master' ? `${n('connected_slaves')} replica${info.get('connected_slaves') === '1' ? '' : 's'}` : [info.get('master_host') && `of ${info.get('master_host')}:${info.get('master_port')}`, info.get('master_link_status') && `link ${info.get('master_link_status')}`].filter(Boolean).join(' · ') || undefined,
      });
    }
    return items;
  }

  /** CONFIG GET *, sorted by name; passwords are never shown (core rule 2). */
  async serverSettings(): Promise<ServerItem[]> {
    const client = await this.browseClient(this.defaultDatabase());
    let reply: unknown;
    try {
      reply = await client.callBuffer('CONFIG', 'GET', '*');
    } catch (err) {
      if (noPermission(err) || /unknown command|unknown subcommand/i.test(errorMessage(err))) {
        throw new Error('Reading the settings needs CONFIG GET (+config|get). Managed services often don’t allow it.');
      }
      throw err;
    }
    const items: ServerItem[] = [];
    const pairs = Array.isArray(reply) ? reply : [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const label = keyText(pairs[i] as Uint8Array);
      // Usually text, but not always: KeyDB answers tls-allowlist with an empty list.
      const value = cellOf(pairs[i + 1], new Set()) ?? '';
      items.push({ label, value: secretSetting(label) && value !== '' ? '(hidden)' : value });
    }
    return items.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** CLIENT LIST (everyone's; a login without it sees its own client through CLIENT INFO). */
  async listProcesses(): Promise<ServerProcess[]> {
    const client = await this.browseClient(this.defaultDatabase());
    let text: string;
    try {
      text = String(await client.call('CLIENT', 'LIST'));
    } catch (err) {
      if (!noPermission(err)) throw err;
      text = String(await client.call('CLIENT', 'INFO'));
    }
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const f = clientFields(line);
        const idle = Number(f.get('idle') ?? 0);
        const age = Number(f.get('age') ?? 0);
        return {
          id: f.get('id') ?? '',
          user: f.get('user') ?? '',
          database: f.has('db') ? `db${f.get('db')}` : '',
          client: [f.get('name'), f.get('addr'), f.get('lib-name')].filter(Boolean).join(' · '),
          state: [f.get('flags') && f.get('flags') !== 'N' ? `flags ${f.get('flags')}` : '', `idle ${formatDuration(idle)}`, `connected ${formatDuration(age)}`].filter(Boolean).join(', '),
          query: f.get('cmd') && f.get('cmd') !== 'NULL' ? `last: ${f.get('cmd')}` : '',
          own: f.get('name') === 'DB-Deck',
        };
      })
      .filter((p) => p.id);
  }

  /** Kill Client: CLIENT KILL ID. Redis can't stop a running command, so there's no Cancel Query. */
  async endProcess(id: string, how: 'cancel' | 'terminate'): Promise<void> {
    if (how !== 'terminate') throw new Error('Redis can’t stop a running command; Kill Client disconnects the client.');
    if (!/^\d+$/.test(id)) throw new Error('That isn’t a client id.');
    this.refuseReadOnly();
    const client = await this.browseClient(this.defaultDatabase());
    const killed = await client.call('CLIENT', 'KILL', 'ID', id);
    if (!Number(killed)) throw new Error(`Client ${id} has already disconnected.`);
  }

  /** SLOWLOG GET 128, newest first. */
  async slowLog(): Promise<SlowLogEntry[]> {
    const client = await this.browseClient(this.defaultDatabase());
    let reply: unknown;
    try {
      reply = await client.callBuffer('SLOWLOG', 'GET', '128');
    } catch (err) {
      if (noPermission(err)) throw new Error('Reading the slow log needs SLOWLOG (+slowlog). Managed services often don’t allow it.');
      throw err;
    }
    return (Array.isArray(reply) ? reply : []).map((entry: unknown[]) => {
      const [id, at, micros, args, addr, name] = entry;
      const words = Array.isArray(args) ? (args as Uint8Array[]).map((a) => cliArg(a)) : [];
      return {
        id: String(id),
        time: utcText(Number(at)),
        micros: Number(micros),
        command: words.join(' '),
        client: [name instanceof Uint8Array ? keyText(name) : '', addr instanceof Uint8Array ? keyText(addr) : ''].filter(Boolean).join(' · '),
      };
    });
  }

  /** Writes are checked here too, not only by hiding the menus and grid controls (core rule 4). */
  private refuseReadOnly(): void {
    if (this.config.readOnly) throw new Error('This connection is read-only, so DB Deck doesn’t change its keys.');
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
        throw new Error(`This is a Redis ${mode === 'cluster' ? 'Cluster node' : 'Sentinel'}: DB Deck connects to single servers and replicas only.`);
      }
    } catch (err) {
      // A login without INFO: it can't be checked, so carry on.
      if (/DB Deck connects to single servers/.test(errorMessage(err))) throw err;
    }
    return client;
  }
}

/** CONFIG GET values that are passwords or secrets: never shown (core rule 2). */
const SECRET_SETTING = /^(requirepass|masterauth)$|pass(word)?$|secret/i;

export function secretSetting(name: string): boolean {
  return SECRET_SETTING.test(name);
}

/** Unix seconds as `2026-11-29 10:00:00 UTC`. */
function utcText(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

function noPermission(err: unknown): boolean {
  return /NOPERM|no permissions/i.test(errorMessage(err));
}

/** INFO text → field → value (`# Section` lines and blanks skipped). */
export function parseInfo(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf(':');
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1));
  }
  return map;
}

/** Which server INFO describes: Valkey says so, KeyDB has its own fields, otherwise Redis. */
export function serverName(info: Map<string, string>): string {
  const valkey = info.get('valkey_version');
  if (info.get('server_name') === 'valkey' || valkey) return `Valkey ${valkey ?? info.get('redis_version') ?? ''}`.trim();
  if ([...info.keys()].some((k) => /keydb|mvcc/i.test(k)) || /keydb/i.test(info.get('executable') ?? '')) return `KeyDB ${info.get('redis_version') ?? ''}`.trim();
  return `Redis ${info.get('redis_version') ?? ''}`.trim();
}

/** One CLIENT LIST line (`id=3 addr=… name=…`) → field → value. Values have no spaces except `cmd`'s last field. */
export function clientFields(line: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of line.split(' ')) {
    const at = part.indexOf('=');
    if (at > 0) map.set(part.slice(0, at), part.slice(at + 1));
  }
  return map;
}

const GONE = 'The key doesn’t exist any more. Refresh the tree to see the keys as they are now.';

/** The command that reads a change's original under WATCH (undefined: nothing to check, RPUSH). */
function originalRead(c: KeyChange): [string, ...(string | Uint8Array)[]] | undefined {
  switch (c.kind) {
    case 'set':
      return ['GET'];
    case 'hset':
      return c.original === undefined ? ['HEXISTS', c.field] : ['HGET', c.field];
    case 'hdel':
      return ['HGET', c.field];
    case 'lset':
    case 'ldel':
      return ['LINDEX', String(c.index)];
    case 'rpush':
      return undefined;
    case 'sadd':
    case 'srem':
      return ['SISMEMBER', c.member];
    case 'zadd':
    case 'zrem':
      return ['ZSCORE', c.member];
  }
}

function originalMatches(c: KeyChange, reply: unknown): boolean {
  switch (c.kind) {
    case 'set':
    case 'hdel':
    case 'lset':
    case 'ldel':
      return sameBytes(reply, c.original);
    case 'hset':
      return c.original === undefined ? Number(reply) === 0 : sameBytes(reply, c.original);
    case 'rpush':
      return true;
    case 'sadd':
      return Number(reply) === 0;
    case 'srem':
      return Number(reply) === 1;
    case 'zadd':
      return c.original === undefined ? reply === null : bytesString(reply) === c.original;
    case 'zrem':
      return bytesString(reply) === c.original;
  }
}

/** Why a change's check failed, as a sentence. */
function describeConflict(c: KeyChange): string {
  // The name may also be past the first 10,000 elements shown, so the grid didn't know it was taken.
  const added = (what: string) => `${what} already exists in the key (added since it was read, or past the first 10,000 shown).`;
  const changed = (what: string) => `${what} changed or was removed since the key was read.`;
  switch (c.kind) {
    case 'set':
      return changed('The value');
    case 'hset':
      return c.original === undefined ? added(`Field ${cliArg(c.field)}`) : changed(`Field ${cliArg(c.field)}`);
    case 'hdel':
      return changed(`Field ${cliArg(c.field)}`);
    case 'lset':
    case 'ldel':
      return changed(`Element ${c.index}`);
    case 'rpush':
      return changed('The list');
    case 'sadd':
      return added(`Member ${cliArg(c.member)}`);
    case 'srem':
      return `Member ${cliArg(c.member)} was removed since the key was read.`;
    case 'zadd':
      return c.original === undefined ? added(`Member ${cliArg(c.member)}`) : changed(`The score of ${cliArg(c.member)}`);
    case 'zrem':
      return changed(`The score of ${cliArg(c.member)}`);
  }
}

function sameBytes(reply: unknown, expected: Uint8Array): boolean {
  return reply instanceof Uint8Array && Buffer.compare(Buffer.from(reply), Buffer.from(expected)) === 0;
}

function bytesString(reply: unknown): string | null {
  if (reply === null || reply === undefined) return null;
  return reply instanceof Uint8Array ? Buffer.from(reply).toString() : String(reply);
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
