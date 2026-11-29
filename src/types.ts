import type { DocumentChange } from './document/changes';
import type { Duplex } from 'stream';
import type { DesignChange } from './design/diff';
import type { TableDesign } from './design/model';
import type { PlanNode } from './tools/plan';

/** The databases DB Deck speaks SQL to: everything SQL-specific (dialects, DDL, table views, the editor) takes this. */
export type SqlDbType = 'sqlite' | 'postgres' | 'mysql' | 'sqlserver' | 'oracle';

/** Every database a connection can be. MongoDB and Redis aren't SQL: they get their own driver contracts (`DbKind.family`). */
export type DbType = SqlDbType | 'mongodb' | 'redis';

/** off: plain TCP. require: TLS with certificate checks. no-verify: TLS, accept self-signed certificates. */
export type SslMode = 'off' | 'require' | 'no-verify';

export type SignIn = 'password' | 'entra-account' | 'entra-default';

/** Oracle's administrative privileges, for "Connect as" (oracledb's `privilege`). Absent: a normal session. */
export type OraclePrivilege = 'SYSDBA' | 'SYSOPER' | 'SYSBACKUP' | 'SYSDG' | 'SYSKM' | 'SYSRAC';

/** A saved connection. Stored in globalState, so it must never contain a password. */
export interface ConnectionConfig {
  id: string;
  name: string;
  type: DbType;
  /** SQLite only. */
  filePath?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  ssl?: SslMode;
  /** SQL Server: a named instance (`SQLEXPRESS`), found through SQL Browser (UDP 1434); the port is then not used. */
  instance?: string;
  /**
   * How to sign in (SQL Server): a login and password (the default), the Microsoft account signed in to VS Code,
   * or Azure's default credentials (Azure CLI, environment, managed identity). Microsoft Entra ID for the last two.
   */
  signIn?: SignIn;
  /** Oracle: connect with an administrative privilege (SYSDBA…); absent for a normal session. */
  privilege?: OraclePrivilege;
  /** Oracle: `database` is a SID rather than a service name (older or single-instance setups). */
  sid?: boolean;
  /** MongoDB: `host` is a DNS SRV name (`mongodb+srv://`), so there's no port. */
  srv?: boolean;
  /** MongoDB: the database the user signs in to (default `admin`). */
  authSource?: string;
  /** MongoDB: more connection-string options (`replicaSet=rs0&…`), from a fixed list (document/options.ts). */
  options?: string;
  /** Reach the database through an SSH host (servers only). Its password or key passphrase is in SecretStorage. */
  ssh?: SshConfig;
  /** One level of grouping in the Connections view. */
  folder?: string;
  /** The database session is read-only, and DB Deck doesn't offer edits (a guard against mistakes, not a security boundary). */
  readOnly?: boolean;
  /**
   * Where the connection lives, set by ConnectionManager when listing (never stored): undefined = all
   * workspaces (globalState), `workspace` = this workspace only (workspaceState), `env` = read from a .env file.
   */
  source?: 'workspace' | 'env';
}

/** Where a saved connection is stored; .env connections aren't saved. */
export type ConnectionScope = 'global' | 'workspace';

/** The SSH host in front of a database. `host`/`port` on the connection are then as seen from this host. */
export interface SshConfig {
  host: string;
  port: number;
  user: string;
  auth: 'password' | 'key';
  /** Private key file (auth `key`). Read when connecting, never stored. */
  keyPath?: string;
}


/** Opens a socket-like stream to host:port (through an SSH tunnel). Drivers use it instead of a TCP connection. */
export type StreamOpener = (host: string, port: number) => Promise<Duplex>;

export interface TableInfo {
  name: string;
  /** Set only when the table is outside the connection's default schema/database. */
  schema?: string;
  kind: 'table' | 'view';
  /** A materialized view (PostgreSQL, Oracle): dropped with DROP MATERIALIZED VIEW. Set from the tree's object. */
  materialized?: boolean;
}

/** Kinds of database objects the tree shows. */
export type ObjectKind = 'table' | 'view' | 'function' | 'procedure' | 'sequence' | 'package' | 'index' | 'trigger';

/** A database object in the tree. Tables and views also fit `TableInfo`. */
export interface DbObject {
  kind: ObjectKind;
  name: string;
  /** Set only when the object is outside the connection's default schema/database (as `TableInfo`). */
  schema?: string;
  /** Indexes and triggers: the table they belong to (in the same schema). */
  table?: string;
  /** A database id that tells overloads apart (PostgreSQL function oid). */
  id?: string;
  /** Shown next to the name: a function's arguments, a trigger's timing, "materialized". */
  detail?: string;
}

/** A MongoDB database as the Connections tree lists it. */
export interface DocumentDatabase {
  name: string;
  /** `admin`, `local`, `config`: listed last. */
  system: boolean;
}

/** A collection or view in a MongoDB database. */
export interface CollectionInfo {
  name: string;
  kind: 'collection' | 'view';
  /** `system.*` collections, listed last. */
  system: boolean;
}

/** An index of a MongoDB collection, for the tree. */
export interface DocumentIndex {
  name: string;
  /** The key document in mongosh notation (`{ customer_id: 1, status: 1 }`). */
  keys: string;
  /** Unique, sparse, TTL, partial… as a short text. */
  detail?: string;
}

/** One page of a collection view. */
export interface DocumentQuery {
  /** The Filter box's text (mongosh syntax, parsed by `parseFilter`); empty or undefined: every document. */
  filter?: string;
  /** A top-level field; `_id` breaks ties, and is the order when there's no sort. */
  sort?: SortKey;
  skip: number;
  limit: number;
}

/** A MongoDB database's driver (`DbKind.family` 'document'). */
export interface DocumentDriver extends DatabaseDriver, ServerTools {
  /** Databases the user may see; system ones flagged. */
  listDatabases(): Promise<DocumentDatabase[]>;
  listCollections(database: string): Promise<CollectionInfo[]>;
  listIndexes(database: string, collection: string): Promise<DocumentIndex[]>;
  /**
   * One page of documents, values as the BSON library's classes (exact types; `document/values.ts` prints them).
   * Cancel and the timeout stop the query on the server (`killOp`) and throw "Cancelled." / the timeout message.
   */
  find(database: string, collection: string, query: DocumentQuery, options?: RunOptions): Promise<Record<string, unknown>[]>;
  /** Documents matching the filter (countDocuments), as text. */
  count(database: string, collection: string, filter?: string): Promise<string>;
  /** The database the connection names (its default), or '' when it has none. */
  defaultDatabase(): string;
  /**
   * Why a document read from the server can't be edited or deleted in DB Deck (its mongosh text wouldn't write it
   * back exactly, or JavaScript reordered its fields), or undefined when it can.
   */
  editProblem(doc: Record<string, unknown>): string | undefined;
  /**
   * A document typed in mongosh notation, as BSON ready to write, field order kept. With `original` (an edit), its
   * `_id` must be there and unchanged. Throws a readable error naming what's wrong.
   */
  documentFromText(text: string, original?: Record<string, unknown>): unknown;
  /** Whether two BSON values are the same bytes (an edit that changes nothing). */
  sameDocument(a: unknown, b: unknown): boolean;
  /** Whether the server can run several changes in one transaction (a replica set or sharded cluster). */
  supportsTransactions(): Promise<boolean>;
  /**
   * Writes the changes, each replace / delete only if the document is still exactly as read (else
   * `DocumentConflict`). In one transaction where the server has them; otherwise one by one, stopping at the
   * first conflict. Refused on read-only connections. Returns the `_id` of each inserted document, in order.
   */
  applyDocumentChanges(database: string, collection: string, changes: DocumentChange[]): Promise<unknown[]>;
  /** One document by its `_id` (BSON value as read), or undefined. */
  findById(database: string, collection: string, id: unknown): Promise<Record<string, unknown> | undefined>;
}

/** A Redis database (an index, `db0` …) as the tree lists it. */
export interface KeyDatabase {
  index: number;
  /** From INFO keyspace; undefined when it has none. */
  keys?: number;
  expires?: number;
  /** The connection's own database (its Database index). */
  own: boolean;
}

/** A key the tree lists: its exact name (bytes), how it's shown, its type and time to live. */
export interface KeyEntry {
  key: Uint8Array;
  /** Text, or 0x… hex for a binary name. */
  name: string;
  /** TYPE (`string`, `hash`, …, `ReJSON-RL`); `none` when it vanished meanwhile. */
  type: string;
  /** PTTL: milliseconds, -1 without expiry, -2 gone. */
  ttlMs: number;
}

/** A key's value as the Results grid shows it (first MAX_ROWS elements), with what the header says. */
export interface KeyContent {
  type: string;
  ttlMs: number;
  /** Elements (HLEN, LLEN, …) or bytes (STRLEN). */
  length?: number;
  /** MEMORY USAGE in bytes, when the login may ask. */
  memory?: number;
  columns: string[];
  rows: Cell[][];
  messages?: string[];
  /** Fewer rows than `length` are shown. */
  truncated: boolean;
  /**
   * The exact bytes behind each cell (same shape as `rows`), for edits (phase 5): undefined where the cell isn't a
   * stored value (a list's index) or was shortened (over 1 MB), so it can't be written back or matched.
   */
  raw?: (Uint8Array | undefined)[][];
}

/**
 * One change to a Redis key's value (phase 5, decisions K2–K4), with the bytes it was read as: the driver writes
 * only if every original still matches (WATCH, then MULTI / EXEC).
 */
export type KeyChange =
  | { kind: 'set'; value: Uint8Array; original: Uint8Array }
  /** `original` undefined: a new field, which must not exist yet. */
  | { kind: 'hset'; field: Uint8Array; value: Uint8Array; original?: Uint8Array }
  | { kind: 'hdel'; field: Uint8Array; original: Uint8Array }
  | { kind: 'lset'; index: number; value: Uint8Array; original: Uint8Array }
  | { kind: 'ldel'; index: number; original: Uint8Array }
  | { kind: 'rpush'; value: Uint8Array }
  | { kind: 'sadd'; member: Uint8Array }
  | { kind: 'srem'; member: Uint8Array }
  /** `score` as typed (checked by `keyvalue/changes.ts`); `original` undefined: a new member. */
  | { kind: 'zadd'; member: Uint8Array; score: string; original?: string }
  | { kind: 'zrem'; member: Uint8Array; original: string };

/** What a new key starts with (New Key…); the driver refuses a name that's taken. */
export type NewKey =
  | { type: 'string'; value: Uint8Array }
  | { type: 'hash'; field: Uint8Array; value: Uint8Array }
  | { type: 'list'; value: Uint8Array }
  | { type: 'set'; member: Uint8Array }
  | { type: 'zset'; member: Uint8Array; score: string };

/** A Redis server's driver (`DbKind.family` 'keyvalue'): reads, the command editor (`query`) and confirmed writes. */
export interface KeyValueDriver extends DatabaseDriver, ServerTools {
  /** The connection's database index (its Database field, else 0). */
  defaultDatabase(): number;
  /** Databases with keys and the connection's own; `all`: every one (CONFIG GET databases, else 16). */
  listDatabases(all: boolean): Promise<KeyDatabase[]>;
  /** One SCAN step (`cursor` '0' starts; the returned '0' means done), with each key's type and TTL. */
  scanKeys(database: number, pattern: string, cursor: string, count: number): Promise<{ cursor: string; keys: KeyEntry[] }>;
  /** A key's value by its type, read only (decisions R5–R6). */
  readKey(database: number, key: Uint8Array): Promise<KeyContent>;
  /**
   * Writes the changes to one key in one MULTI / EXEC, on a short-lived client, after WATCH and re-reading every
   * original (and the type). Throws `KeyConflict` and writes nothing when anything differs or changed meanwhile.
   * Only after the user's Apply; refused on read-only connections.
   */
  applyKeyChanges(database: number, key: Uint8Array, type: string, changes: KeyChange[]): Promise<void>;
  /** PEXPIRE, or PERSIST for `undefined`; throws when the key is gone. */
  setTtl(database: number, key: Uint8Array, ttlMs: number | undefined): Promise<void>;
  /** RENAMENX: never replaces another key; throws when the name is taken or the key is gone. */
  renameKey(database: number, key: Uint8Array, to: Uint8Array): Promise<void>;
  /** UNLINK (DEL where UNLINK is unknown); throws when the key is gone. */
  deleteKey(database: number, key: Uint8Array): Promise<void>;
  /** Creates a key only if the name is free (KeyConflict otherwise). */
  createKey(database: number, key: Uint8Array, value: NewKey): Promise<void>;
}

/** A schema (PostgreSQL) or database (MySQL) as the Connections tree lists it. */
export interface SchemaEntry {
  /** The real name. */
  name: string;
  /** The connection's default schema/database: its objects have no `schema` (as `DbObject`). */
  isDefault: boolean;
  /** A system schema (pg_catalog, information_schema, mysql…): browse and query only. */
  system: boolean;
}

export interface IndexInfo {
  name: string;
  /** The indexed columns or expressions, as the database shows them. */
  columns: string;
  unique: boolean;
  primary: boolean;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  /** Has a default, identity or auto-increment, so an INSERT may leave it out. */
  hasDefault?: boolean;
  /** A generated (computed) column: it can't be given a value. */
  generated?: boolean;
  /**
   * SQL Server IDENTITY: importing values into it turns IDENTITY_INSERT on for the import (Import CSV says so);
   * left unmapped, the server numbers the rows.
   */
  identity?: boolean;
  /**
   * The grid may show the value shortened (Oracle LOBs, capped at 1 MB) or the database can't compare it with a
   * value (CLOB, XMLTYPE): never edited in the grid, so a cut-off value can't be written back.
   */
  shortened?: boolean;
}

/** Every value is turned into display text (or null) before it reaches the webview. */
export type Cell = string | null;

/**
 * How a user run (editor run or table page) can be stopped. Cancelling and the timeout are handled once, in
 * `runEach` (drivers/common.ts); a driver only says how to ask its database to stop the statement in flight.
 */
export interface RunOptions {
  /** Aborted when the user clicks Cancel. */
  signal?: AbortSignal;
  /** Per statement; 0 or undefined: no timeout (`dbDeck.query.timeoutSeconds`). */
  timeoutMs?: number;
  /** Asking the database to cancel failed; the statement keeps running. */
  onCancelFailed?: (err: unknown) => void;
}

export interface StatementResult {
  sql: string;
  columns: string[];
  rows: Cell[][];
  /** For statements that return no columns (INSERT, UPDATE, DDL...). */
  affectedRows?: number;
  /** True when the statement returned more rows than we keep. */
  truncated?: boolean;
  /** Messages the server sent with the result (SQL Server PRINT and informational messages). */
  messages?: string[];
  durationMs: number;
  error?: string;
}

export interface SortKey {
  column: string;
  direction: 'asc' | 'desc';
}

/** One page of a table view. An empty `orderBy` leaves the order to the database. */
export interface TablePage {
  limit: number;
  offset: number;
  orderBy: SortKey[];
}

/** An operator offered by the WHERE box's autocomplete. */
export interface FilterOperator {
  label: string;
  /** Text inserted in place of the partial word. */
  insert: string;
  /** Where the caret goes within `insert`; the end when absent. */
  caret?: number;
}

/** What the WHERE box's autocomplete offers for the open table. */
export interface FilterHints {
  /** `insert` is the name as it should be typed in this database (quoted only when needed). */
  columns: { name: string; type: string; insert: string }[];
  operators: FilterOperator[];
  /** Words suggested while typing, instead of SQL's AND / OR / NOT (MongoDB: its query operators). */
  keywords?: string[];
}

/** A column and a value. Changes use arrays of these, not objects, so any column name (even `__proto__`) is safe. */
export interface ColumnValue {
  column: string;
  value: Cell;
}

/** One pending change from the table view's grid. Values are text as typed, or null. */
export type RowChange =
  | {
      kind: 'update';
      /** The row's primary key, as loaded. */
      key: ColumnValue[];
      /**
       * `original` is what the grid showed; when `check` is set it must still match (conflict detection).
       * `asText`: compare the column's text, for types with no equality against text (json).
       */
      set: { column: string; value: Cell; original: Cell; check: boolean; asText?: boolean }[];
    }
  | { kind: 'insert'; values: ColumnValue[] }
  | { kind: 'delete'; key: ColumnValue[] };

/**
 * Pending edits as the webview reports them: positions in the shown page and new values only.
 * Original values and primary keys come from the extension's own copy of the page, never from here.
 */
export interface PendingChanges {
  /** `row` is the row's index in the page as loaded (not its display position). */
  updates: { row: number; col: number; value: Cell }[];
  deletes: number[];
  /** New rows; columns left out get their default. */
  inserts: { col: number; value: Cell }[][];
}

/** A change as SQL: `sql` + `params` are what runs; `display` has the values written in, for review only. */
export interface ChangeStatement {
  kind: RowChange['kind'];
  sql: string;
  params: Cell[];
  display: string;
}

/** A value in a dump: text as the database sends it, or binary as complete hex (never shortened). */
export type DumpCell = Cell | { hex: string };

/** One table in a dump. Built by the driver, which knows which columns can be inserted and how. */
export interface DumpTable {
  table: TableInfo;
  /** CREATE statements for the table, ending in a newline (no foreign keys when `afterData` adds them). */
  create: string;
  /** The columns the dump reads and inserts, in order (generated columns are left out). */
  columns: string[];
  /** The primary key, to read pages in a stable order; empty when there is none. */
  orderBy: SortKey[];
  /** INSERT statements for these rows (values in `columns` order), ending in a newline. */
  insert(rows: DumpCell[][]): string;
}

/**
 * A dump in a restorable order, for one database. DB Deck writes: `start`; with structure `structure` and
 * each table's `create`; with data each table's rows; with structure `afterData`; with data `sequenceValues`;
 * with structure `views`; then `end`. Each part is SQL text ending in a newline, or ''.
 */
export interface DumpPlan {
  /** Session settings for the whole script (written for every dump). */
  start: string;
  /** Schemas and sequences the tables need. */
  structure: string;
  tables: DumpTable[];
  /** Foreign keys and indexes added once the data is in. */
  afterData: string;
  /** Sequences set past the restored rows. */
  sequenceValues: string;
  views: string;
  /** Restores what `start` changed. */
  end: string;
}

/** Options for running a script file (`Driver.runScript`). */
export interface ScriptOptions {
  /** Wrap everything in one transaction, rolled back on any error or on cancel. */
  transaction: boolean;
  /** Called after each statement with how many have run. */
  onProgress?: (done: number) => void;
  /** Checked between statements; true stops (and rolls back). */
  cancelled?: () => boolean;
}

export interface ScriptResult {
  statements: number;
  /** Rows reported by INSERT/UPDATE/DELETE statements. */
  affectedRows: number;
}

/** A CSV row for `Driver.importRows`: values in the import's column order (text or NULL), and its file line. */
export interface ImportRow {
  line: number;
  values: Cell[];
}

export interface ImportOptions {
  /** DELETE every row of the table first, in the same transaction (never TRUNCATE: MySQL would commit it). */
  deleteFirst: boolean;
  /** Called after each batch with the rows inserted so far. */
  onProgress?: (rows: number) => void;
  /** Checked between batches; true stops and rolls back. */
  cancelled?: () => boolean;
}

export interface ImportResult {
  inserted: number;
  /** Rows removed by `deleteFirst`. */
  deleted: number;
}

/** A query plan for the Explain panel. */
export interface ExplainResult {
  plan: PlanNode;
  /** The database's own output, for the Raw tab. */
  raw: string;
  /** Something the panel should say (e.g. a fallback format was used). */
  note?: string;
}

/** A line of the Server panel's Status or Settings tab. */
export interface ServerItem {
  label: string;
  value: string;
  detail?: string;
}

/** A schema's base tables, keys and foreign keys, for the ER diagram (`Driver.schemaDiagram`). */
export interface SchemaDiagram {
  tables: DiagramTable[];
  foreignKeys: DiagramForeignKey[];
}

export interface DiagramTable {
  name: string;
  columns: { name: string; type: string; nullable: boolean; primaryKey: boolean }[];
  /** Column lists of unique indexes and constraints (without the primary key), for one-to-one lines. */
  uniques: string[][];
}

export interface DiagramForeignKey {
  name: string;
  table: string;
  columns: string[];
  /** Set only when the referenced table is in another schema than the diagram's. */
  refSchema?: string;
  refTable: string;
  refColumns: string[];
}

/** A session in the Server panel's Processes tab. */
export interface ServerProcess {
  id: string;
  user: string;
  database: string;
  client: string;
  state: string;
  /** How long the current query (or state) has lasted; undefined when unknown. */
  seconds?: number;
  query: string;
  /** One of DB Deck's own connections. */
  own: boolean;
}

/** What every database's driver does, whatever its family: `ConnectionManager` opens and closes these. */
export interface DatabaseDriver {
  /** Opens the connection. Throws with a readable message when it can't. */
  connect(): Promise<void>;
  close(): Promise<void>;
  /**
   * Runs a query editor's text (SQL, or MongoDB's mongosh subset): one result per statement, stopping at the first
   * error; Cancel and the timeout through `runEach`.
   */
  query(text: string, options?: RunOptions): Promise<StatementResult[]>;
}

/**
 * Explain and the Server panel, for every family that has them (decision P12): the panels take these through
 * `ConnectionManager.getTools`, so they never check a database's family.
 */
export interface ServerTools {
  /**
   * The plan of one statement. Plain: estimates only, never runs it (SQL: on the long-lived connection, so session
   * settings apply). `analyze`: runs it (SQL: on a short-lived connection inside a read-only transaction that is
   * rolled back); callers check `analyzeProblem` first. Throws a readable error where the database can't.
   */
  explain(statement: string, analyze: boolean): Promise<ExplainResult>;
  /** Version, uptime, sizes, connections… (read-only). */
  serverStatus(): Promise<ServerItem[]>;
  /** The server's settings (read-only). */
  serverSettings(): Promise<ServerItem[]>;
  /** Sessions (MongoDB: operations) on the server (read-only); empty where there are none (SQLite). */
  listProcesses(): Promise<ServerProcess[]>;
  /** Cancels a session's running query (MongoDB: kills the operation), or ends the session (Redis: kills the client). Only after the user confirmed. */
  endProcess(id: string, how: 'cancel' | 'terminate'): Promise<void>;
  /** The slow log, newest first (read-only); only where `SERVER_TOOLS.slowLog` (Redis). */
  slowLog?(): Promise<SlowLogEntry[]>;
}

/** One slow log entry (Redis SLOWLOG GET). */
export interface SlowLogEntry {
  id: string;
  /** When it ran, as ISO text in UTC. */
  time: string;
  /** How long it ran, in microseconds. */
  micros: number;
  /** The command and its arguments as redis-cli would write them (long ones shortened). */
  command: string;
  client: string;
}

/** A SQL database's driver (`DbKind.family` 'sql'). */
export interface Driver extends DatabaseDriver, ServerTools {
  listTables(): Promise<TableInfo[]>;
  listColumns(table: TableInfo): Promise<ColumnInfo[]>;
  /** Tables, views, functions, procedures and sequences of the user schemas (no system ones), for Find Object. Read-only. */
  listObjects(): Promise<DbObject[]>;
  /**
   * Every schema the tree shows, system ones included: the default first, then user ones, then system ones,
   * each by name. Empty when there's only the default, unnamed one (SQLite). Read-only.
   */
  listTreeSchemas(): Promise<SchemaEntry[]>;
  /** The objects of one schema by its real name (system schemas too); `schema` as in `DbObject`. Read-only. */
  listSchemaObjects(schema: string): Promise<DbObject[]>;
  /** Whether a `TableInfo` / `DbObject` schema (undefined: the default one) is a system schema. No query. */
  isSystemSchema(schema: string | undefined): boolean;
  /** The object folders the tree shows under a schema, in order (MariaDB adds sequences). */
  objectKinds(): Promise<ObjectKind[]>;
  listIndexes(table: TableInfo): Promise<IndexInfo[]>;
  /** Triggers on a table or view (`kind: 'trigger'`, `table` set). */
  listTriggers(table: TableInfo): Promise<DbObject[]>;
  /** The object's definition as SQL text, for reading (Show DDL). Never run by DB Deck. */
  objectDdl(object: DbObject): Promise<string>;
  /**
   * The database the connection is in, for the tree's database node: the setting, or what the server chose when
   * it's empty (a SQL Server login's default database). Empty for SQLite. Known after `connect()`.
   */
  databaseName(): string;
  /** Other databases on the server, for Switch Database; empty when that doesn't apply (SQLite). */
  listDatabases(): Promise<string[]>;
  /** The name of the schema/database that objects without `schema` belong to (PostgreSQL `public`). */
  defaultSchemaLabel(): string | undefined;
  /** Runs one or more `;`-separated statements in order, stopping at the first error. */
  query(sql: string, options?: RunOptions): Promise<StatementResult[]>;
  /** SQL text that selects one page of a table, for opening in an editor. Read-only. */
  previewSql(table: TableInfo, page: TablePage): string;
  /**
   * Runs one page of a table view as a single statement. `where` is a SQL condition the user typed
   * (the filter box); it's checked to be one statement and can't comment out the page limits.
   */
  selectPage(table: TableInfo, page: TablePage, where?: string, options?: RunOptions): Promise<StatementResult>;
  /** `SELECT COUNT(*)` with the same filter rules as selectPage (Count button). Read-only; the count as text. */
  countRows(table: TableInfo, where?: string): Promise<string>;
  /** A column name as it should be typed in a condition: bare when that's safe, quoted otherwise. */
  filterIdentifier(name: string): string;
  /** Operators the WHERE box suggests for this database. */
  filterOperators(): FilterOperator[];
  /** `INSERT` statements (one per row, each ending in `;\n`) that recreate these rows in `table`. For export. */
  insertSql(table: TableInfo, columns: string[], rows: Cell[][]): string;
  /** Parameterized statements for pending table edits. Builds SQL only; nothing runs. */
  changeStatements(table: TableInfo, changes: RowChange[]): ChangeStatement[];
  /**
   * Runs the statements in one transaction on a separate, short-lived connection (SQLite: a separate
   * in-memory copy), so a transaction left open in the query editor is never touched. Each statement must
   * affect exactly one row, or everything rolls back and `ChangeConflict` is thrown.
   */
  applyChanges(statements: ChangeStatement[]): Promise<void>;
  /** How to dump these tables and views, in an order that restores cleanly. Read-only. */
  dumpPlan(tables: TableInfo[], views: TableInfo[]): Promise<DumpPlan>;
  /** One page of a table for a dump: only `columns`, with full values (binary as complete hex). Read-only. */
  dumpRows(table: TableInfo, columns: string[], page: TablePage): Promise<DumpCell[][]>;
  /**
   * Runs a script's statements in order on a separate, short-lived connection (SQLite: a separate copy,
   * written to the file once at the end), so the editor's session is never touched. Stops at the first
   * error with `ScriptError`; with `transaction`, everything is rolled back (except what the database
   * commits on its own, like MySQL DDL). Cancelling throws `ScriptCancelled`.
   */
  runScript(statements: string[], options: ScriptOptions): Promise<ScriptResult>;
  /**
   * Inserts rows into `columns` of a table in one transaction on a separate, short-lived connection (SQLite:
   * a separate copy, written once). Values are parameters, never SQL text. Any failing row rolls everything
   * back with `ImportError` (its file line); cancelling throws `ImportCancelled`.
   */
  importRows(table: TableInfo, columns: string[], rows: AsyncIterable<ImportRow>, options: ImportOptions): Promise<ImportResult>;
  /** CREATE TABLE, then its indexes and comments, for a design (checked with checkDesign). Builds SQL only. */
  createTableSql(design: TableDesign): string[];
  /** Builds SQL only. `newName` is a plain name (same schema). */
  renameTableSql(table: TableInfo, newName: string): string;
  /** Empties a table: TRUNCATE, or DELETE FROM where there is no TRUNCATE (SQLite). Builds SQL only. */
  truncateTableSql(table: TableInfo): string;
  /** DROP TABLE or DROP VIEW, never with CASCADE. Builds SQL only. */
  dropSql(object: TableInfo): string;
  /** An existing table as a design (columns, keys, indexes, foreign keys, checks, comments). Read-only. */
  readDesign(table: TableInfo): Promise<TableDesign>;
  /**
   * SQL for the changes from `before` (as read) to `after`. Builds SQL only; `rebuild` says a SQLite table is
   * recreated. Throws a readable error for a change the database can't make.
   */
  alterTableSql(before: TableDesign, after: TableDesign, changes: DesignChange[]): { statements: string[]; rebuild: boolean };
  /** Tables whose foreign keys reference this one (labels like `schema.name`), for the Truncate / Drop forms. Read-only. */
  referencingTables(table: TableInfo): Promise<string[]>;
  /**
   * Base tables of one schema (undefined: the default one, as in `TableInfo.schema`) with columns, primary and
   * unique keys and foreign keys, in a few catalog queries. Read-only.
   */
  schemaDiagram(schema?: string): Promise<SchemaDiagram>;
  /**
   * Schemas a structure compare can pick (empty ones too), by name; the default one is `defaultSchemaLabel()`.
   * Empty when there's only the default, unnamed one (SQLite). Read-only.
   */
  listSchemas(): Promise<string[]>;
  /**
   * Allowed values per column from the column's own type, for Generate Mock Data: PostgreSQL enum labels,
   * MySQL `enum(…)` / `set(…)` members. Columns without such a list are left out. Read-only.
   */
  columnChoices(table: TableInfo): Promise<Record<string, string[]>>;
  close(): Promise<void>;
}
