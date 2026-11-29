import type * as mongodbType from 'mongodb';
import { randomUUID } from 'crypto';
import { parseMongoOptions } from '../shared/mongoOptions';
import { DocumentConflict, reorderedField, type DocumentChange } from '../document/changes';
import { documentGrid } from '../document/grid';
import { explainable, parseStatement, readingStatement, splitShellRanges, type ShellStatement } from '../document/shellStatement';
import { parseMongoPlan } from '../tools/plan';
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
  ExplainResult,
  RunOptions,
  ServerItem,
  ServerProcess,
  StatementResult,
  StreamOpener,
} from '../types';
import { CANCELLED, cancelledAfter, errorMessage, formatDuration, MAX_ROWS, runEach, type RawResult } from './common';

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

  /**
   * The query editor's text (decisions P7–P9): every statement is parsed first, so a syntax error or a write on a
   * read-only connection runs nothing. Then each runs in turn through `runEach` (Cancel and the timeout: killOp of
   * the statement's `comment`), `use` switching the database for the ones after it.
   */
  async query(text: string, options?: RunOptions): Promise<StatementResult[]> {
    const statements: { text: string; st: ShellStatement }[] = [];
    for (const r of splitShellRanges(text)) {
      let st: ShellStatement;
      try {
        st = parseStatement(r.text);
      } catch (err) {
        return [{ sql: r.text, columns: [], rows: [], durationMs: 0, error: errorMessage(err) }];
      }
      if (this.config.readOnly && !readingStatement(st)) {
        return [{ sql: r.text, columns: [], rows: [], durationMs: 0, error: 'This connection is read-only, so DB Deck runs only statements that read (find, aggregate without $out / $merge, counts, reading commands).' }];
      }
      statements.push({ text: r.text, st });
    }
    if (!statements.length) return [];
    const client = await this.getClient();
    let database = this.config.database ?? '';
    let tag = '';
    let next = 0;
    const results = await runEach(
      statements.map((x) => x.text),
      async () => {
        const { st } = statements[next++];
        tag = `DB Deck ${randomUUID()}`;
        if (st.kind === 'use') {
          database = st.database;
          return { columns: [], rows: [], messages: [`Using database ${st.database}.`] };
        }
        try {
          return await this.runStatement(client, st, database, tag);
        } catch (err) {
          // A cancelled statement's error stays as it is, so runEach can tell it apart.
          throw interrupted(err) ? err : mongoError(err);
        }
      },
      {
        ...options,
        cancel: () => this.killByComment(client, tag),
        isCancelError: interrupted,
      },
    );
    // A `use` among other statements is only how they found their database: its own result would be noise.
    const shown = results.filter((r, i) => !(statements[i]?.st.kind === 'use' && !r.error && statements.length > 1));
    return shown.length ? shown : results;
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

  /** One parsed statement (not `use`) on `database`, its result as grid cells in mongosh notation. */
  private async runStatement(client: MongoClient, st: ShellStatement, database: string, tag: string): Promise<RawResult> {
    const { mongodb } = mongodbLib();
    const bson = (v: ShellValue | undefined, ordered = false): unknown => (v === undefined ? undefined : toValue(v, mongodb, ordered));
    const needDb = () => {
      if (!database) throw new Error('No database chosen: start with use <database> (this connection names none).');
      return database;
    };
    switch (st.kind) {
      case 'use':
        return { columns: [], rows: [] };
      case 'show':
        if (st.what === 'databases') {
          const dbs = await this.listDatabases();
          return { columns: ['name'], rows: dbs.map((d) => [d.name]) };
        }
        return { columns: ['name', 'type'], rows: (await this.listCollections(needDb())).map((c) => [c.name, c.kind]) };
      case 'command': {
        const command = { ...(bson(st.command) as Record<string, unknown>) };
        command.comment ??= tag;
        return documents([await client.db(st.admin ? 'admin' : needDb()).command(command)]);
      }
      case 'method':
        break;
    }
    const coll = client.db(needDb()).collection(st.collection);
    const a = st.args;
    const options = (i: number) => ({ ...((bson(a[i]) as Record<string, unknown> | undefined) ?? {}), comment: tag });
    const filter = (i: number) => (bson(a[i]) ?? {}) as mongodbType.Filter<mongodbType.Document>;
    const one = (doc: object) => documents([doc]);
    // Counts the driver computes are JavaScript numbers, which mongosh notation would print as doubles (1.0).
    const int = (n: unknown) => new mongodb.Int32(Number(n));
    // A typed whole number is a JavaScript number here but stored as Int32 (BSON's rule): show it as stored.
    const stored = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? new mongodb.Int32(v) : v);
    switch (st.method) {
      case 'find': {
        if (st.chain.some((x) => x.name === 'count')) return scalar('count', await coll.countDocuments(filter(0), { comment: tag }));
        // One more than shown, so runEach can say there are more.
        return documents(await findCursor(coll, st, mongodb, tag, MAX_ROWS + 1).toArray(), 'No documents matched.');
      }
      case 'findOne': {
        const doc = await coll.findOne(filter(0), { ...options(2), ...(a[1] && a[1].t !== 'null' ? { projection: bson(a[1]) as mongodbType.Document } : {}) });
        return documents(doc ? [doc] : [], 'No document matched.');
      }
      case 'aggregate': {
        const cursor = coll.aggregate((bson(a[0]) as mongodbType.Document[] | undefined) ?? [], options(1));
        const docs: mongodbType.Document[] = [];
        for await (const doc of cursor) {
          docs.push(doc);
          if (docs.length > MAX_ROWS) break;
        }
        await cursor.close();
        return documents(docs, 'The pipeline returned no documents.');
      }
      case 'countDocuments':
        return scalar('count', await coll.countDocuments(filter(0), options(1)));
      case 'estimatedDocumentCount':
        return scalar('count', await coll.estimatedDocumentCount(options(0)));
      case 'distinct': {
        const values = await coll.distinct(String(bson(a[0])), filter(1), options(2));
        return { columns: ['value'], rows: values.slice(0, MAX_ROWS + 1).map((v) => [shellText(v)]) };
      }
      case 'insertOne': {
        const doc = withId(bson(a[0], true) as Map<string, unknown>, mongodb);
        await coll.insertOne(doc as unknown as mongodbType.Document, options(1));
        return one({ acknowledged: true, insertedId: stored(doc.get('_id')) });
      }
      case 'insertMany': {
        const docs = (bson(a[0], true) as Map<string, unknown>[]).map((d) => withId(d, mongodb));
        await coll.insertMany(docs as unknown as mongodbType.Document[], options(1));
        return one({ acknowledged: true, insertedIds: Object.fromEntries(docs.map((d, i) => [String(i), stored(d.get('_id'))])) });
      }
      case 'updateOne':
      case 'updateMany': {
        const update = bson(a[1]) as mongodbType.UpdateFilter<mongodbType.Document> | mongodbType.Document[];
        const r = st.method === 'updateOne' ? await coll.updateOne(filter(0), update, options(2)) : await coll.updateMany(filter(0), update, options(2));
        return one(writeResult(r, int));
      }
      case 'replaceOne':
        return one(writeResult(await coll.replaceOne(filter(0), bson(a[1], true) as mongodbType.Document, options(2)), int));
      case 'deleteOne':
      case 'deleteMany': {
        const r = st.method === 'deleteOne' ? await coll.deleteOne(filter(0), options(1)) : await coll.deleteMany(filter(0), options(1));
        return one({ acknowledged: r.acknowledged, deletedCount: int(r.deletedCount) });
      }
      case 'findOneAndUpdate': {
        const doc = await coll.findOneAndUpdate(filter(0), bson(a[1]) as mongodbType.Document, options(2));
        return documents(doc ? [doc] : [], 'No document matched.');
      }
      case 'findOneAndReplace': {
        const doc = await coll.findOneAndReplace(filter(0), bson(a[1], true) as mongodbType.Document, options(2));
        return documents(doc ? [doc] : [], 'No document matched.');
      }
      case 'findOneAndDelete': {
        const doc = await coll.findOneAndDelete(filter(0), options(1));
        return documents(doc ? [doc] : [], 'No document matched.');
      }
      case 'createIndex':
        return scalar('name', await coll.createIndex(bson(a[0]) as mongodbType.IndexSpecification, (bson(a[1]) as mongodbType.CreateIndexesOptions | undefined) ?? {}));
      case 'dropIndex':
        return one(await coll.dropIndex(bson(a[0]) as string));
      case 'drop':
        return scalar('dropped', await coll.drop());
    }
  }

  /**
   * Explain (queryPlanner: never runs it) or Explain Analyze (executionStats: runs the reading statement) of one
   * find / findOne / aggregate / countDocuments / distinct, on the database of the `use` before it.
   */
  async explain(statement: string, analyze: boolean): Promise<ExplainResult> {
    const { mongodb } = mongodbLib();
    let database = this.config.database ?? '';
    let st: ShellStatement | undefined;
    for (const r of splitShellRanges(statement)) {
      const parsed = parseStatement(r.text);
      if (parsed.kind === 'use') database = parsed.database;
      else st = parsed;
    }
    if (!st || !explainable(st) || st.kind !== 'method') throw new Error('MongoDB Explain works on find, findOne, aggregate, countDocuments and distinct.');
    if (analyze && !readingStatement(st)) throw new Error('Explain Analyze runs the statement, so it only explains statements that read.');
    if (!database) throw new Error('No database chosen: start with use <database> (this connection names none).');
    const verbosity = analyze ? 'executionStats' : 'queryPlanner';
    const client = await this.getClient();
    const db = client.db(database);
    const coll = db.collection(st.collection);
    const bson = (v: ShellValue | undefined) => (v === undefined ? undefined : toValue(v, mongodb, false));
    const tag = `DB Deck ${randomUUID()}`;
    let doc: mongodbType.Document;
    try {
      switch (st.method) {
        case 'find':
          doc = await findCursor(coll, st, mongodb, tag, 0).explain(verbosity);
          break;
        case 'findOne':
          doc = await findCursor(coll, st, mongodb, tag, 1).explain(verbosity);
          break;
        case 'aggregate':
          doc = await coll.aggregate((bson(st.args[0]) as mongodbType.Document[] | undefined) ?? [], { ...((bson(st.args[1]) as object | undefined) ?? {}), comment: tag }).explain(verbosity);
          break;
        case 'countDocuments':
          doc = await db.command({ explain: { count: st.collection, query: bson(st.args[0]) ?? {} }, verbosity });
          break;
        default:
          doc = await db.command({ explain: { distinct: st.collection, key: String(bson(st.args[0])), query: bson(st.args[1]) ?? {} }, verbosity });
      }
    } catch (err) {
      throw mongoError(err);
    }
    return {
      plan: parseMongoPlan(doc, (v) => shellText(v)),
      raw: shellText(doc, 2),
      note: analyze ? 'Explain Analyze ran the statement (executionStats); it only reads.' : undefined,
    };
  }

  /** Version, uptime, connections, operations, memory and replication; values the login can't read are "n/a". */
  async serverStatus(): Promise<ServerItem[]> {
    const admin = (await this.getClient()).db('admin');
    const ask = (command: mongodbType.Document) => admin.command(command).then((r) => r, (err: unknown) => err as Error);
    const [build, status, hello] = await Promise.all([ask({ buildInfo: 1 }), ask({ serverStatus: 1 }), ask({ hello: 1 })]);
    const items: ServerItem[] = [];
    const missing = (err: Error, role: string) => (unauthorized(err) ? { value: 'n/a', detail: `Needs the ${role} role` } : { value: 'n/a', detail: errorMessage(err) });
    items.push(build instanceof Error ? { label: 'Version', ...missing(build, 'clusterMonitor') } : { label: 'Version', value: `MongoDB ${String(build.version)}` });
    if (status instanceof Error) {
      for (const label of ['Uptime', 'Connections', 'Operations', 'Memory']) items.push({ label, ...missing(status, 'clusterMonitor') });
    } else {
      const s = status as Record<string, Record<string, unknown> | unknown>;
      const part = (k: string) => (s[k] && typeof s[k] === 'object' ? (s[k] as Record<string, unknown>) : {});
      const conn = part('connections');
      const ops = part('opcounters');
      const mem = part('mem');
      items.push(
        { label: 'Uptime', value: formatDuration(Number(s.uptime)) },
        { label: 'Host', value: String(s.host ?? '') },
        { label: 'Connections', value: `${Number(conn.current)} open`, detail: `${Number(conn.available)} available` },
        {
          label: 'Operations',
          value: `${['query', 'insert', 'update', 'delete'].reduce((sum, k) => sum + Number(ops[k] ?? 0), 0).toLocaleString('en-US')}`,
          detail: ['query', 'insert', 'update', 'delete', 'getmore', 'command'].map((k) => `${k} ${Number(ops[k] ?? 0).toLocaleString('en-US')}`).join(', '),
        },
        { label: 'Memory', value: `${Number(mem.resident)} MB resident`, detail: `${Number(mem.virtual)} MB virtual` },
        { label: 'Storage engine', value: String(part('storageEngine').name ?? '') },
      );
    }
    if (!(hello instanceof Error)) {
      const h = hello as Record<string, unknown>;
      items.push({
        label: 'Replication',
        value: typeof h.setName === 'string' ? `Replica set ${h.setName}` : h.msg === 'isdbgrid' ? 'Sharded cluster (mongos)' : 'Standalone',
        detail: typeof h.setName === 'string' ? (h.isWritablePrimary ? 'This member is the primary' : 'This member is a secondary') : undefined,
      });
    }
    return items;
  }

  /** The server's parameters (getParameter '*'), sorted by name. */
  async serverSettings(): Promise<ServerItem[]> {
    const admin = (await this.getClient()).db('admin');
    let result: mongodbType.Document;
    try {
      result = await admin.command({ getParameter: '*' });
    } catch (err) {
      if (unauthorized(err)) throw new Error('Reading the server’s parameters needs the clusterMonitor role (getParameter).');
      throw mongoError(err);
    }
    return Object.entries(result)
      .filter(([k]) => k !== 'ok' && !k.startsWith('$') && k !== 'operationTime')
      .map(([label, v]) => ({ label, value: typeof v === 'string' ? v : shellText(v) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Operations running on the server ($currentOp): everyone's with the inprog privilege, otherwise the login's own. */
  async listProcesses(): Promise<ServerProcess[]> {
    const admin = (await this.getClient()).db('admin');
    const read = (allUsers: boolean) => admin.aggregate([{ $currentOp: { allUsers, idleConnections: false } }]).toArray();
    let ops: mongodbType.Document[];
    try {
      ops = await read(true);
    } catch (err) {
      if (!unauthorized(err)) throw mongoError(err);
      ops = await read(false);
    }
    return ops
      .filter((op) => !(op.command?.aggregate !== undefined && Array.isArray(op.command?.pipeline) && op.command.pipeline[0]?.$currentOp))
      .map((op) => {
        const app = String(op.appName ?? op.clientMetadata?.application?.name ?? '');
        const command = op.command ? { ...op.command } : undefined;
        if (command) delete command.lsid;
        const micro = op.microsecs_running !== undefined ? Number(op.microsecs_running) / 1e6 : undefined;
        return {
          id: String(op.opid),
          user: String(op.effectiveUsers?.[0]?.user ?? ''),
          database: typeof op.ns === 'string' ? op.ns.split('.')[0] : '',
          client: [app, op.client].filter(Boolean).join(' · '),
          state: [op.op, op.active ? 'active' : 'idle'].filter(Boolean).join(', '),
          seconds: op.secs_running !== undefined ? Number(op.secs_running) : micro !== undefined ? Math.floor(micro) : undefined,
          query: command ? shellText(command) : '',
          own: app === 'DB Deck',
        };
      });
  }

  /** Kill Op (killOp). MongoDB stops operations; there's no session to end here. */
  async endProcess(id: string, how: 'cancel' | 'terminate'): Promise<void> {
    if (how !== 'cancel') throw new Error('MongoDB stops operations (Kill Op); it has no sessions to end here.');
    if (!/^(\d+|[\w.-]+:\d+)$/.test(id)) throw new Error('That isn’t an operation id.');
    try {
      await (await this.getClient()).db('admin').command({ killOp: 1, op: /^\d+$/.test(id) ? Number(id) : id });
    } catch (err) {
      throw mongoError(err);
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

/** A statement's argument as BSON; documents that are stored keep the typed field order (`ordered`). */
function toValue(v: ShellValue, m: Mongo, ordered: boolean): unknown {
  try {
    return toBson(v, m, ordered);
  } catch (err) {
    if (err instanceof FilterValueError) throw new Error(err.message);
    throw err;
  }
}

/** A find statement's cursor with its chain; `cap` (0: none) limits what's fetched below the typed limit. */
function findCursor(coll: mongodbType.Collection, st: ShellStatement & { kind: 'method' }, m: Mongo, tag: string, cap: number): mongodbType.FindCursor {
  const value = (v: ShellValue | undefined) => (v === undefined ? undefined : toValue(v, m, false));
  const [filterArg, projection, options] = st.args;
  const cursor = coll.find((value(filterArg) ?? {}) as mongodbType.Filter<mongodbType.Document>, {
    ...((value(options) as object | undefined) ?? {}),
    ...(projection && projection.t !== 'null' ? { projection: value(projection) as mongodbType.Document } : {}),
    comment: tag,
  });
  let limit = 0;
  for (const c of st.chain) {
    if (c.name === 'sort') cursor.sort(sortPairs(c.args[0]));
    else if (c.name === 'limit') limit = Number((c.args[0] as { raw: string }).raw);
    else if (c.name === 'skip') cursor.skip(Number((c.args[0] as { raw: string }).raw));
    else if (c.name === 'project' || c.name === 'projection') cursor.project(value(c.args[0]) as mongodbType.Document);
  }
  const n = limit > 0 && cap > 0 ? Math.min(limit, cap) : limit || cap;
  if (n > 0) cursor.limit(n);
  return cursor;
}

/** The server refused for lack of a role (Unauthorized, 13). */
function unauthorized(err: unknown): boolean {
  const e = err as { code?: unknown; codeName?: unknown } | undefined;
  return e?.codeName === 'Unauthorized' || Number(e?.code) === 13;
}

/** A sort document as pairs: typed order kept, numeric field names included. */
function sortPairs(v: ShellValue | undefined): [string, mongodbType.SortDirection][] {
  if (v?.t !== 'object') return [];
  return v.entries.map(([k, x]) => {
    const n = x.t === 'number' ? Number(x.raw) : NaN;
    if (n === 1 || n === -1) return [k, n];
    if (x.t === 'object' && x.entries.length === 1 && x.entries[0][0] === '$meta' && x.entries[0][1].t === 'string') return [k, { $meta: x.entries[0][1].v } as mongodbType.SortDirection];
    throw new Error(`Sort by ${k}: use 1 (ascending) or -1 (descending).`);
  });
}

/** A document's own _id first when it has none, so the id shown is the one stored. */
function withId(doc: Map<string, unknown>, m: Mongo): Map<string, unknown> {
  return doc.has('_id') ? doc : new Map<string, unknown>([['_id', new m.ObjectId()], ...doc]);
}

/** Documents as grid cells (mongosh notation), or a message when there are none. */
function documents(docs: object[], none = 'No documents.'): RawResult {
  if (!docs.length) return { columns: [], rows: [], messages: [none] };
  const grid = documentGrid(docs as Record<string, unknown>[]);
  return { columns: grid.columns, rows: grid.rows };
}

function scalar(column: string, value: unknown): RawResult {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : shellText(value);
  return { columns: [column], rows: [[text]] };
}

/** An update / replace result as mongosh prints it. */
function writeResult(r: mongodbType.UpdateResult, int: (n: unknown) => unknown): Record<string, unknown> {
  return {
    acknowledged: r.acknowledged,
    ...(r.upsertedId !== null && r.upsertedId !== undefined ? { insertedId: r.upsertedId } : {}),
    matchedCount: int(r.matchedCount),
    modifiedCount: int(r.modifiedCount),
    upsertedCount: int(r.upsertedCount),
  };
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
