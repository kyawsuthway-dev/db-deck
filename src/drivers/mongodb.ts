import type * as mongodbType from 'mongodb';
import { randomUUID } from 'crypto';
import { parseMongoOptions } from '../shared/mongoOptions';
import { DocumentConflict, reorderedField, type DocumentChange } from '../document/changes';
import { parseFilter, parseValue, ShellSyntaxError, type ShellValue } from '../document/shellSyntax';
import { shellText } from '../document/values';
import { localForward, type LocalForward } from '../ssh/localForward';
import type {
  CollectionInfo,
  ConnectionConfig,
  DocumentDatabase,
  DocumentDriver,
  DocumentIndex,
  DocumentQuery,
  RunOptions,
  StreamOpener,
} from '../types';
import { CANCELLED, cancelledAfter, errorMessage } from './common';

type Mongo = typeof mongodbType;
type MongoClient = mongodbType.MongoClient;

/** Databases MongoDB keeps for itself: listed last in the tree. */
const SYSTEM_DATABASES = new Set(['admin', 'local', 'config']);

/**
 * Whether the server stopped the operation (killOp → `Interrupted`, 11601). With promoteValues off the server's own
 * numbers arrive as BSON classes too (an Int32 code), so codes are compared through Number().
 */
function interrupted(err: unknown): boolean {
  const e = err as { code?: unknown; codeName?: unknown } | undefined;
  return e?.codeName === 'Interrupted' || Number(e?.code) === 11601;
}

/**
 * MongoDB through the official Node.js driver (6.22, loaded on first use from `mongodbLib.ts`). One client per
 * connection; the driver pools its own sockets, so Cancel's killOp goes out on another socket of the same client.
 * Values are read without promotion (Int32 / Int64 / Double / Decimal128 keep their types, decision M2).
 */
export class MongoDriver implements DocumentDriver {
  private client?: MongoClient;
  private connecting?: Promise<MongoClient>;
  /** Through an SSH tunnel: a 127.0.0.1 port whose sockets go to the server through the tunnel. */
  private forward?: Promise<LocalForward>;
  /** Whether the server has transactions (asked once per client: `hello`). */
  private transactions?: Promise<boolean>;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly password: string | undefined,
    /** Set when the connection goes through an SSH tunnel. */
    private readonly opener?: StreamOpener,
  ) {}

  async connect(): Promise<void> {
    await this.getClient();
  }

  defaultDatabase(): string {
    return this.config.database ?? '';
  }

  /** Databases the user may list (`authorizedDatabases`, so a limited user sees its own); else the connection's own. */
  async listDatabases(): Promise<DocumentDatabase[]> {
    const client = await this.getClient();
    let names: string[];
    try {
      const result = await client.db('admin').command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true });
      names = (result.databases as { name: string }[]).map((d) => d.name);
    } catch (err) {
      if (!this.config.database) throw mongoError(err);
      names = [this.config.database];
    }
    if (this.config.database && !names.includes(this.config.database)) names.push(this.config.database);
    const order = (n: string) => (SYSTEM_DATABASES.has(n) ? 1 : 0);
    return names
      .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
      .map((name) => ({ name, system: SYSTEM_DATABASES.has(name) }));
  }

  async listCollections(database: string): Promise<CollectionInfo[]> {
    const client = await this.getClient();
    try {
      const list = await client.db(database).listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray();
      return list
        .map((c) => ({ name: c.name, kind: c.type === 'view' ? ('view' as const) : ('collection' as const), system: c.name.startsWith('system.') }))
        .sort((a, b) => Number(a.system) - Number(b.system) || a.name.localeCompare(b.name));
    } catch (err) {
      throw mongoError(err);
    }
  }

  async listIndexes(database: string, collection: string): Promise<DocumentIndex[]> {
    const client = await this.getClient();
    try {
      const list = await client.db(database).collection(collection).listIndexes().toArray();
      return list.map((ix) => {
        const notes = [
          ix.unique ? 'unique' : '',
          ix.sparse ? 'sparse' : '',
          ix.hidden ? 'hidden' : '',
          ix.expireAfterSeconds !== undefined ? `TTL ${Number(ix.expireAfterSeconds)} s` : '',
          ix.partialFilterExpression ? `partial ${shellText(ix.partialFilterExpression)}` : '',
        ].filter(Boolean);
        return { name: String(ix.name), keys: shellText(ix.key), detail: notes.join(', ') || undefined };
      });
    } catch (err) {
      throw mongoError(err);
    }
  }

  /**
   * One page, sorted by the chosen field and then `_id` (stable pages, decision M4). The query carries a unique
   * `comment`, so Cancel and the timeout can find it on the server and stop it with killOp.
   */
  async find(database: string, collection: string, query: DocumentQuery, options?: RunOptions): Promise<Record<string, unknown>[]> {
    const client = await this.getClient();
    const filter = this.filter(query.filter);
    // Pairs, not an object: an object would put integer-like field names first, and `__proto__` would be lost.
    const sort: [string, 1 | -1][] = [];
    if (query.sort) sort.push([query.sort.column, query.sort.direction === 'desc' ? -1 : 1]);
    if (!query.sort || query.sort.column !== '_id') sort.push(['_id', 1]);
    if (options?.signal?.aborted) throw new Error(CANCELLED);
    const tag = `DB Deck ${randomUUID()}`;
    const run = client
      .db(database)
      .collection(collection)
      .find(filter, { sort, skip: Math.max(0, Math.trunc(query.skip)), limit: Math.max(1, Math.trunc(query.limit)), comment: tag })
      .toArray();
    let stopped: 'cancel' | 'timeout' | undefined;
    const stop = (why: 'cancel' | 'timeout') => {
      if (stopped) return;
      stopped = why;
      this.killByComment(client, tag).catch((err: unknown) => options?.onCancelFailed?.(err));
    };
    const onAbort = () => stop('cancel');
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = options?.timeoutMs ?? 0;
    const timer = timeoutMs > 0 ? setTimeout(() => stop('timeout'), timeoutMs) : undefined;
    try {
      return (await run) as Record<string, unknown>[];
    } catch (err) {
      if (stopped && interrupted(err)) throw new Error(stopped === 'timeout' ? cancelledAfter(timeoutMs) : CANCELLED);
      throw mongoError(err);
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
    }
  }

  async count(database: string, collection: string, filter?: string): Promise<string> {
    const client = await this.getClient();
    try {
      return String(await client.db(database).collection(collection).countDocuments(this.filter(filter)));
    } catch (err) {
      throw mongoError(err);
    }
  }

  editProblem(doc: Record<string, unknown>): string | undefined {
    const field = reorderedField(doc);
    if (field !== undefined) {
      return `It has a field named '${field}': JavaScript moves numeric names to the front, so DB Deck can’t keep this document’s field order.`;
    }
    try {
      const back = this.documentFromText(shellText(doc));
      if (!this.sameDocument(back, doc)) return 'It holds a value DB Deck can’t write back exactly.';
    } catch (err) {
      return `It holds a value DB Deck can’t write back exactly (${errorMessage(err)}).`;
    }
    return undefined;
  }

  documentFromText(text: string, original?: Record<string, unknown>): unknown {
    const { mongodb } = mongodbLib();
    let parsed: ShellValue;
    try {
      parsed = parseValue(text);
    } catch (err) {
      if (err instanceof ShellSyntaxError) throw new Error(err.message);
      throw err;
    }
    if (parsed.t !== 'object') throw new Error('A document is one { … } in braces.');
    let doc: Map<string, unknown>;
    try {
      doc = toBson(parsed, mongodb, true) as Map<string, unknown>;
    } catch (err) {
      if (err instanceof FilterValueError) throw new Error(err.message);
      throw err;
    }
    if (original) {
      if (!doc.has('_id')) throw new Error('The _id field is missing: a document’s _id can’t be removed.');
      if (!this.sameDocument({ _id: doc.get('_id') }, { _id: original._id })) throw new Error('The _id was changed: a document’s _id can’t be changed (insert a new document instead).');
    }
    return doc;
  }

  sameDocument(a: unknown, b: unknown): boolean {
    const { BSON } = mongodbLib().mongodb;
    return Buffer.from(BSON.serialize(a as mongodbType.Document)).equals(Buffer.from(BSON.serialize(b as mongodbType.Document)));
  }

  supportsTransactions(): Promise<boolean> {
    const asked = (this.transactions ??= this.getClient().then(async (client) => {
      const hello = await client.db('admin').command({ hello: 1 });
      return typeof hello.setName === 'string' || hello.msg === 'isdbgrid';
    }));
    // A failed question is asked again next time.
    asked.catch(() => (this.transactions = undefined));
    return asked;
  }

  async applyDocumentChanges(database: string, collection: string, changes: DocumentChange[]): Promise<unknown[]> {
    // Checked here too, not only by the grid and the commands (core.md rule 4).
    if (this.config.readOnly) throw new Error('This connection is read-only, so its documents can’t be changed.');
    const { mongodb } = mongodbLib();
    const client = await this.getClient();
    const coll = client.db(database).collection(collection);
    const transaction = changes.length > 1 && (await this.supportsTransactions());
    const session = transaction ? client.startSession() : undefined;
    const ids: unknown[] = [];
    let saved = 0;
    try {
      session?.startTransaction();
      for (const [index, change] of changes.entries()) {
        const options = session ? { session } : {};
        if (change.kind === 'insert') {
          const doc = change.document as Map<string, unknown>;
          // Our own _id first when the text has none, so the id we report is the one stored.
          const withId = doc.has('_id') ? doc : new Map<string, unknown>([['_id', new mongodb.ObjectId()], ...doc]);
          await coll.insertOne(withId as unknown as mongodbType.Document, options);
          ids.push(withId.get('_id'));
        } else {
          // Exactly as read, types included: the byte comparison sees 1 vs 1.0, which the server's $eq doesn't; the
          // filter's $eq on the whole document makes the write itself conditional (atomic without a transaction).
          const byId = { _id: change.original._id } as mongodbType.Filter<mongodbType.Document>;
          const current = await coll.findOne(byId, options);
          if (!current || !this.sameDocument(current, change.original)) throw new DocumentConflict(index, saved, transaction);
          const filter = { ...byId, $expr: { $eq: ['$$ROOT', { $literal: change.original }] } } as mongodbType.Filter<mongodbType.Document>;
          const n =
            change.kind === 'replace'
              ? (await coll.replaceOne(filter, change.replacement as mongodbType.Document, options)).matchedCount
              : (await coll.deleteOne(filter, options)).deletedCount;
          // The server's counts arrive as Int32 objects too (promoteValues off).
          if (Number(n) !== 1) throw new DocumentConflict(index, saved, transaction);
        }
        saved++;
      }
      await session?.commitTransaction();
      return ids;
    } catch (err) {
      if (session?.inTransaction()) await session.abortTransaction().catch(() => {});
      if (err instanceof DocumentConflict) throw err;
      const before = !transaction && saved ? ` The ${saved} change${saved === 1 ? '' : 's'} before it ${saved === 1 ? 'was' : 'were'} saved.` : transaction ? ' Nothing was saved.' : '';
      throw new Error(`Change ${saved + 1} failed: ${errorMessage(mongoError(err))}${before}`);
    } finally {
      await session?.endSession().catch(() => {});
    }
  }

  async findById(database: string, collection: string, id: unknown): Promise<Record<string, unknown> | undefined> {
    const client = await this.getClient();
    try {
      return ((await client.db(database).collection(collection).findOne({ _id: id as mongodbType.ObjectId })) ?? undefined) as Record<string, unknown> | undefined;
    } catch (err) {
      throw mongoError(err);
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.transactions = undefined;
    await client?.close().catch(() => {});
    const forward = this.forward;
    this.forward = undefined;
    if (forward) (await forward.catch(() => undefined))?.close();
  }

  /** The Filter box's text as a BSON document; a syntax error names where. */
  private filter(text: string | undefined): Record<string, unknown> {
    try {
      return toBson(parseFilter(text ?? ''), mongodbLib().mongodb) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof ShellSyntaxError || err instanceof FilterValueError) throw new Error(`Filter: ${err.message}`);
      throw err;
    }
  }

  /** Stops our own operation with that comment (any user may stop their own operations; `allUsers` stays false). */
  private async killByComment(client: MongoClient, tag: string): Promise<void> {
    const admin = client.db('admin');
    const ops = await admin.aggregate([{ $currentOp: {} }, { $match: { 'command.comment': tag } }]).toArray();
    for (const op of ops) await admin.command({ killOp: 1, op: op.opid });
  }

  private getClient(): Promise<MongoClient> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= this.open().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private async open(): Promise<MongoClient> {
    const c = this.config;
    const { mongodb } = mongodbLib();
    const parsed = parseMongoOptions(c.options);
    if ('error' in parsed) throw new Error(`Options: ${parsed.error}`);
    const extra = parsed.options;
    if (!c.host) throw new Error('No host set for this connection.');
    if (this.opener && c.srv) {
      throw new Error('A mongodb+srv:// connection can’t go through an SSH tunnel (the server list comes from DNS): use one member’s host and port instead.');
    }
    const port = c.port ?? 27017;
    const through = this.opener ? await (this.forward ??= localForward(this.opener, c.host, port)) : undefined;
    const address = through ? `127.0.0.1:${through.port}` : c.srv ? c.host : `${bracket(c.host)}:${port}`;
    const tls = c.ssl === 'require' || c.ssl === 'no-verify';
    const client = new mongodb.MongoClient(`${c.srv && !through ? 'mongodb+srv' : 'mongodb'}://${address}/`, {
      ...(c.user ? { auth: { username: c.user, password: this.password ?? '' }, authSource: c.authSource || 'admin' } : {}),
      // mongodb+srv turns TLS on by default; the Encryption field decides everywhere.
      tls,
      ...(c.ssl === 'no-verify' ? { tlsAllowInvalidCertificates: true } : {}),
      // Through a tunnel the client sees 127.0.0.1, so the certificate can't name it: it's still verified, only the
      // host name match is off (the SSH host was checked by its key), as for Oracle.
      ...(through && tls ? { tlsAllowInvalidHostnames: true } : {}),
      // Through a tunnel only the one server is reachable: don't follow the replica set's member names.
      directConnection: through ? true : extra.directConnection === 'true',
      ...(extra.replicaSet && !through ? { replicaSet: extra.replicaSet } : {}),
      ...(extra.authMechanism ? { authMechanism: extra.authMechanism as mongodbType.AuthMechanism } : {}),
      ...(extra.readPreference ? { readPreference: extra.readPreference as mongodbType.ReadPreferenceMode } : {}),
      ...(extra.compressors ? { compressors: extra.compressors as 'zlib' | 'none' } : {}),
      ...(extra.retryWrites ? { retryWrites: extra.retryWrites === 'true' } : {}),
      ...(extra.loadBalanced ? { loadBalanced: extra.loadBalanced === 'true' } : {}),
      ...(extra.tlsCAFile ? { tlsCAFile: extra.tlsCAFile } : {}),
      ...(extra.tlsCertificateKeyFile ? { tlsCertificateKeyFile: extra.tlsCertificateKeyFile } : {}),
      appName: 'DB Deck',
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
      // Exact values (core.md rule 5): keep BSON's own number classes, Binary and regex objects.
      promoteValues: false,
      promoteLongs: false,
      promoteBuffers: false,
      bsonRegExp: true,
    });
    try {
      await client.connect();
      // connect() succeeds before sign-in with some topologies; a ping proves both.
      await client.db(c.authSource || 'admin').command({ ping: 1 });
    } catch (err) {
      await client.close().catch(() => {});
      throw connectError(err, c);
    }
    this.client = client;
    return client;
  }
}

/**
 * The MongoDB driver, loaded on first use. In the extension this is dist/mongodb.js, its own bundle (esbuild.mjs
 * LIBRARY_BUNDLES), so VS Code never reads it unless a MongoDB connection opens.
 */
function mongodbLib(): { mongodb: Mongo } {
  return require('./mongodbLib') as { mongodb: Mongo };
}

/** A value in the filter that has the right syntax but can't be a BSON value (a bad ObjectId, a date that isn't one). */
class FilterValueError extends Error {}

/**
 * The parsed text as BSON, with the library's classes for typed values; big integers stay exact (Long). `ordered`
 * (documents to write) builds Maps, which keep the typed field order even for numeric names.
 */
export function toBson(v: ShellValue, m: Mongo, ordered = false): unknown {
  switch (v.t) {
    case 'object':
      return ordered ? new Map(v.entries.map(([k, x]) => [k, toBson(x, m, true)])) : Object.fromEntries(v.entries.map(([k, x]) => [k, toBson(x, m)]));
    case 'array':
      return v.items.map((x) => toBson(x, m, ordered));
    case 'string':
      return v.v;
    case 'bool':
      return v.v;
    case 'null':
      return null;
    case 'regex':
      return new m.BSONRegExp(v.pattern, v.flags);
    case 'number':
      return numberValue(v.raw, m);
    case 'call':
      return callValue(v, m);
  }
}

function numberValue(raw: string, m: Mongo): unknown {
  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= -2147483648 && n <= 2147483647 && raw !== '-0') return n;
    // Beyond 2^53 a JavaScript number would lose digits: an Int64 keeps them exactly.
    const big = BigInt(raw);
    if (big >= -(2n ** 63n) && big < 2n ** 63n) return m.Long.fromString(raw);
  }
  return new m.Double(Number(raw));
}

function callValue(v: ShellValue & { t: 'call' }, m: Mongo): unknown {
  const [a, b] = v.args;
  const text = (x: ShellValue | undefined) => (x?.t === 'string' ? x.v : x?.t === 'number' ? x.raw : undefined);
  const need = (ok: boolean, example: string) => {
    if (!ok) throw new FilterValueError(`${v.name} needs ${example}.`);
  };
  switch (v.name) {
    case 'ObjectId': {
      if (!a) return new m.ObjectId();
      const hex = text(a);
      need(!!hex && /^[0-9a-fA-F]{24}$/.test(hex), "24 hex digits, like ObjectId('6650a1f0c2e4b0a1b2c3d401')");
      return new m.ObjectId(hex!);
    }
    case 'ISODate':
    case 'Date': {
      if (!a) return new Date();
      const d = a.t === 'number' ? new Date(Number(a.raw)) : new Date(text(a) ?? NaN);
      need(!Number.isNaN(d.getTime()), "a date, like ISODate('2026-11-29T10:00:00Z')");
      return d;
    }
    case 'NumberInt':
    case 'Int32': {
      const n = Number(text(a));
      need(Number.isInteger(n) && n >= -2147483648 && n <= 2147483647, 'a whole number within 32 bits');
      return new m.Int32(n);
    }
    case 'NumberLong':
    case 'Long': {
      const s = text(a);
      need(!!s && /^-?\d+$/.test(s) && BigInt(s) >= -(2n ** 63n) && BigInt(s) < 2n ** 63n, "a whole number within 64 bits, like Long('9007199254740993')");
      return m.Long.fromString(s!);
    }
    case 'NumberDecimal':
    case 'Decimal128': {
      const s = text(a);
      need(!!s, "a number as text, like Decimal128('19.99')");
      try {
        return m.Decimal128.fromString(s!);
      } catch {
        throw new FilterValueError(`${s} isn't a Decimal128 number.`);
      }
    }
    case 'Double': {
      const s = text(a);
      need(s !== undefined && (s === 'NaN' || !Number.isNaN(Number(s))), 'a number');
      return new m.Double(Number(s));
    }
    case 'UUID': {
      if (!a) return new m.UUID();
      const s = text(a);
      need(!!s && /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/.test(s), "a UUID, like UUID('3b241101-e2bb-4255-8caf-4136c566a962')");
      return new m.UUID(s!);
    }
    case 'Timestamp': {
      let t: number | undefined;
      let i: number | undefined;
      if (a?.t === 'object') {
        const get = (k: string) => a.entries.find(([key]) => key === k)?.[1];
        t = Number(text(get('t')));
        i = Number(text(get('i')));
      } else {
        t = Number(text(a));
        i = Number(text(b));
      }
      need(Number.isInteger(t) && Number.isInteger(i) && t >= 0 && i >= 0 && t <= 4294967295 && i <= 4294967295, 'seconds and an increment, like Timestamp({ t: 1700000000, i: 1 })');
      return new m.Timestamp({ t: t!, i: i! });
    }
    case 'MinKey':
      return new m.MinKey();
    case 'MaxKey':
      return new m.MaxKey();
    case 'BinData': {
      const sub = Number(text(a));
      const data = text(b);
      need(Number.isInteger(sub) && sub >= 0 && sub <= 255 && !!data && /^[A-Za-z0-9+/]*={0,2}$/.test(data), "a subtype and base64, like BinData(0, 'AQID')");
      return m.Binary.createFromBase64(data!, sub);
    }
  }
}

/** IPv6 addresses go in brackets in a connection string. */
function bracket(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** The server's message, with the code name when it says more than the text. */
function mongoError(err: unknown): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  return new Error(err.message);
}

/** A connection failure that says what to check. */
function connectError(err: unknown, c: ConnectionConfig): Error {
  const e = err as Error & { code?: unknown; codeName?: string };
  const message = errorMessage(err);
  if (Number(e.code) === 18 || e.codeName === 'AuthenticationFailed' || /Authentication failed/i.test(message)) {
    return new Error(`Authentication failed for ${c.user ?? 'this user'} in database ${c.authSource || 'admin'}. Check the password and the Auth database.`);
  }
  if (/self[- ]signed certificate|unable to verify|certificate/i.test(message)) {
    return new Error(`${message}. If this server uses a self-signed certificate, set Encryption to "SSL, allow self-signed".`);
  }
  if (/Cannot find module '(kerberos|@aws-sdk\/credential-providers|gcp-metadata|snappy|@mongodb-js\/zstd|mongodb-client-encryption|socks)'/.test(message)) {
    return new Error(`This needs a part of the MongoDB driver DB Deck doesn't include (${/'([^']+)'/.exec(message)?.[1]}): Kerberos, AWS / GCP sign-in, snappy / zstd compression, client-side encryption and SOCKS proxies aren't supported.`);
  }
  if (e.name === 'MongoServerSelectionError') return new Error(`Couldn’t reach the server: ${message}`);
  return new Error(message);
}
