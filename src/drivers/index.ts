import type { ConnectionConfig, DatabaseDriver, DbType, Driver, OraclePrivilege, SignIn, SqlDbType, SslMode, StreamOpener } from '../types';
import { commandAt, dangerousCommand, parseCommandLine, splitCommandRanges } from '../keyvalue/commandLine';
import { explainable, parseStatement, readingStatement, runText, shellStatementAt, splitShellRanges, type ShellStatement } from '../document/shellStatement';
import { splitSql, splitSqlRanges, statementAt } from '../query/splitSql';
import { readOnlyStatement } from '../tools/plan';
import { MongoDriver } from './mongodb';
import { RedisDriver } from './redis';
import { MysqlDriver } from './mysql';
import { OracleDriver } from './oracle';
import { PostgresDriver } from './postgres';
import { SqliteDriver } from './sqlite';
import { SqlServerDriver } from './sqlserver';

/**
 * To add a SQL database: write a Driver in this folder, add its type to SqlDbType, and add it to createSqlDriver,
 * DB_KINDS, DB_FAMILY and the tables below (architecture.md, "Adding a database"). MongoDB and Redis aren't SQL:
 * they have their own families and contracts.
 */

/** A database's family: which driver contract it has, and so which of DB Deck's features apply to it. */
export type DbFamily = 'sql' | 'document' | 'keyvalue';

export const DB_FAMILY: Record<DbType, DbFamily> = {
  sqlite: 'sql',
  postgres: 'sql',
  mysql: 'sql',
  sqlserver: 'sql',
  oracle: 'sql',
  mongodb: 'document',
  redis: 'keyvalue',
};

export function isSqlType(type: DbType): type is SqlDbType {
  return DB_FAMILY[type] === 'sql';
}

/** The language of a family's query editors (New Query); undefined while it has none. */
export const EDITOR_LANGUAGE: Record<DbFamily, string | undefined> = {
  sql: 'sql',
  // mongosh-style text: JavaScript colors, parsed by DB Deck and never run as JavaScript (shellStatement.ts).
  document: 'javascript',
  // One command per line, quoted as redis-cli quotes (keyvalue/commandLine.ts); DB Deck contributes the language.
  keyvalue: 'redis',
};

/** The editor's statement at `offset`, as it should run (Run Query, ▶ Run, Explain). */
export function editorStatementAt(type: DbType, text: string, offset: number): { text: string; start: number } | undefined {
  if (isSqlType(type)) {
    const r = statementAt(text, splitSqlRanges(text, type), offset);
    return r && { text: r.text, start: r.codeStart };
  }
  if (DB_FAMILY[type] === 'document') {
    const r = shellStatementAt(text, offset);
    // MongoDB statements carry the database of the `use` above them, so they run (and re-run from history) there.
    return r && { text: runText(text, r.start, r.end), start: r.start };
  }
  const r = commandAt(text, offset);
  return r && { text: r.text, start: r.start };
}

/** The selected text, as it should run. */
export function editorSelection(type: DbType, text: string, start: number, end: number): string {
  return DB_FAMILY[type] === 'document' ? runText(text, start, end) : text.slice(start, end);
}

/**
 * What a run would do that needs the user's yes first (decision R11: FLUSHDB, SHUTDOWN, …), one line per command;
 * empty for SQL and MongoDB, whose writes the user typed and ran as usual (core.md rule 4).
 */
export function dangerousStatements(type: DbType, text: string): string[] {
  if (DB_FAMILY[type] !== 'keyvalue') return [];
  const found: string[] = [];
  for (const r of splitCommandRanges(text)) {
    try {
      const why = dangerousCommand(parseCommandLine(r.text));
      if (why) found.push(why);
    } catch {
      // A quoting error stops the run anyway (the driver parses every line first).
    }
  }
  return found;
}

/** Where each statement of an editor's text starts (▶ Run CodeLens). */
export function editorStatementStarts(type: DbType, text: string): number[] {
  if (isSqlType(type)) return splitSqlRanges(text, type).map((r) => r.codeStart);
  if (DB_FAMILY[type] === 'document') return splitShellRanges(text).map((r) => r.start);
  return splitCommandRanges(text).map((r) => r.start);
}

/** A connection to a SQL database: what SQL features (and `createSqlDriver`) take. */
export type SqlConnectionConfig = ConnectionConfig & { type: SqlDbType };

export function isSqlConnection(config: ConnectionConfig): config is SqlConnectionConfig {
  return isSqlType(config.type);
}

/**
 * Any database's driver, for ConnectionManager. `opener` is set when the connection goes through an SSH tunnel
 * (server databases only); `accessToken` gives a Microsoft Entra ID token for SQL Server's VS Code account sign-in.
 */
export function createDriver(
  config: ConnectionConfig,
  password: string | undefined,
  opener?: StreamOpener,
  accessToken?: () => Promise<string>,
): DatabaseDriver {
  if (isSqlConnection(config)) return createSqlDriver(config, password, opener, accessToken);
  if (config.type === 'mongodb') return new MongoDriver(config, password, opener);
  return new RedisDriver(config, password, opener);
}

/** A SQL database's driver. Unconnected, it also builds SQL (the Table Designer's and Compare Structure's previews). */
export function createSqlDriver(
  config: SqlConnectionConfig,
  password: string | undefined,
  opener?: StreamOpener,
  accessToken?: () => Promise<string>,
): Driver {
  switch (config.type) {
    case 'sqlite':
      if (!config.filePath) throw new Error('No SQLite file chosen for this connection.');
      return new SqliteDriver(config.filePath, config.readOnly);
    case 'postgres':
      return new PostgresDriver(config, password, opener);
    case 'mysql':
      return new MysqlDriver(config, password, opener);
    case 'sqlserver':
      return new SqlServerDriver(config, password, opener, accessToken);
    case 'oracle':
      return new OracleDriver(config, password, opener);
  }
}

/** SQL Server has no read-only session setting, so DB Deck checks statements itself (SqlServerDriver.query). */
const SQL_SERVER_READ_ONLY =
  'SQL Server has no read-only session, so DB Deck checks each statement and only runs reading ones (SELECT, WITH, DECLARE, SET, PRINT); table editing is off. A guard against mistakes, not a security boundary: for a real guarantee, connect as a user that can’t write.';

/** Oracle's read-only transaction ends at the first commit and still lets DDL through, so DB Deck checks statements. */
const ORACLE_READ_ONLY =
  'Oracle’s read-only transactions still allow schema changes, so DB Deck checks each statement and only runs reading ones (SELECT, WITH); PL/SQL blocks and CALL are refused, since a procedure can write. Table editing is off. A guard against mistakes, not a security boundary: for a real guarantee, connect as a user that can’t write.';

/** Database kinds the connection form offers. Several kinds can share one driver. */
export interface DbKind {
  label: string;
  type: DbType;
  defaultPort?: number;
  defaultUser?: string;
  defaultDatabase?: string;
  /** Logo files `media/logos/<logo>-*.svg` (see src/logos.ts); a missing logo gets a generic icon. */
  logo: string;
  /** Laravel's `DB_CONNECTION` values for this kind, for .env connections (src/env/detect.ts). */
  laravel?: string[];
  /** Docker images of this kind and where they take credentials, for compose connections (src/env/compose.ts). */
  docker?: DockerImage;
  /** The form's SSL setting for a new connection of this kind (default: off). */
  defaultSsl?: SslMode;
  /** The database must be set (Azure SQL Database: one database per connection), even if the type's is optional. */
  databaseRequired?: boolean;
  /** Has named instances (SQL Server): the form shows an Instance field. */
  instances?: boolean;
  /** Ways to sign in the form offers (default: only a user and password). */
  signIns?: SignIn[];
  /** What the read-only switch does, when it isn't the database's own read-only session (the form's default text). */
  readOnlyNote?: string;
  /** The connection string example the form shows. */
  urlExample?: string;
  /** Encryption settings the form offers (default: all three). Oracle's Thin mode can't skip certificate checks. */
  sslModes?: SslMode[];
  /** The Database field's label when it isn't "Database" (Oracle: Service name). */
  databaseLabel?: string;
  /** The Database field can hold a SID instead of a service name (Oracle): the form shows the choice. */
  sid?: boolean;
  /** "Connect as" choices for administrative sessions (Oracle SYSDBA…); none: no such field. */
  privileges?: OraclePrivilege[];
  /**
   * Through SSH the driver listens on a 127.0.0.1 port for its own sockets (its library can't take a stream), so the
   * form says so instead of "no local port opened".
   */
  sshLocalPort?: boolean;
  /** The server may run without sign-in (MongoDB, Redis), so the form doesn't require a user. */
  userOptional?: boolean;
  /** MongoDB's connection fields: SRV, Auth database, and the Options field (shared/mongoOptions.ts). */
  mongoFields?: boolean;
  /** The Database field is a number (Redis's database index). */
  databaseIndex?: boolean;
  /**
   * Not offered yet (connection form, .env and compose detection) while it's being built; shown only in the
   * Extension Development Host (F5). Used for SQL Server and Azure SQL during phase 14a, Oracle during phase 14b.
   */
  hidden?: boolean;
}

/** How an official database image is configured through `environment` in a compose file. */
export interface DockerImage {
  /** Image names without registry or tag, e.g. `postgres`, `pgvector/pgvector`. */
  images: string[];
  /**
   * Ways to log in, in order. One applies when its `userVar` is set or, for a fixed `user`, when its
   * `passwordVar` is set; if none applies, the last one is used with its fixed user.
   */
  logins: { userVar?: string; user?: string; passwordVar: string }[];
  /** Variables naming the database, first set wins. */
  databaseVars: string[];
  /** The database when none is set: the login user (PostgreSQL), or none (MySQL shows all databases). */
  defaultDatabase?: 'user';
  /** The SSL setting for the local container (default off): SQL Server's encrypts with a self-signed certificate. */
  ssl?: SslMode;
  /** The database when none is set, by image (Oracle images each have their own default service). */
  databaseByImage?: Record<string, string>;
}

const MYSQL_LOGINS = [
  { userVar: 'MYSQL_USER', passwordVar: 'MYSQL_PASSWORD' },
  { user: 'root', passwordVar: 'MYSQL_ROOT_PASSWORD' },
];

export const DB_KINDS: DbKind[] = [
  { label: 'SQLite', type: 'sqlite', logo: 'sqlite', laravel: ['sqlite'] },
  {
    label: 'PostgreSQL',
    type: 'postgres',
    defaultPort: 5432,
    defaultUser: 'postgres',
    defaultDatabase: 'postgres',
    logo: 'postgresql',
    urlExample: 'postgres://user@host:5432/database',
    laravel: ['pgsql'],
    docker: {
      images: ['postgres', 'postgis/postgis', 'pgvector/pgvector', 'timescale/timescaledb', 'timescale/timescaledb-ha'],
      logins: [{ userVar: 'POSTGRES_USER', user: 'postgres', passwordVar: 'POSTGRES_PASSWORD' }],
      databaseVars: ['POSTGRES_DB'],
      defaultDatabase: 'user',
    },
  },
  {
    label: 'MySQL',
    type: 'mysql',
    defaultPort: 3306,
    defaultUser: 'root',
    logo: 'mysql',
    urlExample: 'mysql://user@host:3306/database',
    laravel: ['mysql'],
    docker: { images: ['mysql', 'mysql/mysql-server', 'percona', 'percona/percona-server'], logins: MYSQL_LOGINS, databaseVars: ['MYSQL_DATABASE'] },
  },
  {
    label: 'MariaDB',
    type: 'mysql',
    defaultPort: 3306,
    defaultUser: 'root',
    logo: 'mariadb',
    urlExample: 'mariadb://user@host:3306/database',
    laravel: ['mariadb'],
    docker: {
      images: ['mariadb'],
      // The MariaDB image accepts both its own MARIADB_* names and the MYSQL_* ones.
      logins: [
        { userVar: 'MARIADB_USER', passwordVar: 'MARIADB_PASSWORD' },
        { userVar: 'MYSQL_USER', passwordVar: 'MYSQL_PASSWORD' },
        { user: 'root', passwordVar: 'MARIADB_ROOT_PASSWORD' },
        { user: 'root', passwordVar: 'MYSQL_ROOT_PASSWORD' },
      ],
      databaseVars: ['MARIADB_DATABASE', 'MYSQL_DATABASE'],
    },
  },
  {
    label: 'SQL Server',
    type: 'sqlserver',
    defaultPort: 1433,
    defaultUser: 'sa',
    logo: 'sqlserver',
    laravel: ['sqlsrv'],
    instances: true,
    readOnlyNote: SQL_SERVER_READ_ONLY,
    urlExample: 'Server=host,1433;Database=…;User ID=…  or  sqlserver://user@host:1433/database',
    // Encrypted and verified by default, as Microsoft's own drivers do; a local server offers Trust Server Certificate.
    defaultSsl: 'require',
    docker: {
      // mcr.microsoft.com/mssql/server: the registry part is dropped before matching (env/compose.ts).
      images: ['mssql/server'],
      logins: [{ user: 'sa', passwordVar: 'MSSQL_SA_PASSWORD' }, { user: 'sa', passwordVar: 'SA_PASSWORD' }],
      databaseVars: [],
      ssl: 'no-verify',
    },
  },
  {
    label: 'Azure SQL',
    type: 'sqlserver',
    defaultPort: 1433,
    logo: 'azuresql',
    defaultSsl: 'require',
    databaseRequired: true,
    signIns: ['password', 'entra-account', 'entra-default'],
    readOnlyNote: SQL_SERVER_READ_ONLY,
    urlExample: 'Server=tcp:name.database.windows.net,1433;Database=…  (from the Azure portal)',
  },
  {
    label: 'Oracle',
    type: 'oracle',
    defaultPort: 1521,
    defaultDatabase: 'FREEPDB1',
    logo: 'oracle',
    // yajra/laravel-oci8, the usual Oracle driver for Laravel.
    laravel: ['oracle'],
    databaseLabel: 'Service name',
    sid: true,
    privileges: ['SYSDBA', 'SYSOPER', 'SYSBACKUP', 'SYSDG', 'SYSKM', 'SYSRAC'],
    sslModes: ['off', 'require'],
    sshLocalPort: true,
    readOnlyNote: ORACLE_READ_ONLY,
    urlExample: 'host:1521/FREEPDB1  or  oracle://user@host:1521/service',
    docker: {
      // gvenzl/oracle-free and -xe (APP_USER, or SYSTEM with ORACLE_PASSWORD), container-registry.oracle.com/database/*.
      images: ['gvenzl/oracle-free', 'gvenzl/oracle-xe', 'database/free', 'database/express', 'database/enterprise'],
      logins: [
        { userVar: 'APP_USER', passwordVar: 'APP_USER_PASSWORD' },
        { user: 'system', passwordVar: 'ORACLE_PASSWORD' },
        { user: 'system', passwordVar: 'ORACLE_PWD' },
      ],
      databaseVars: ['ORACLE_DATABASE'],
      databaseByImage: {
        'gvenzl/oracle-free': 'FREEPDB1',
        'gvenzl/oracle-xe': 'XEPDB1',
        'database/free': 'FREEPDB1',
        'database/express': 'XEPDB1',
        'database/enterprise': 'ORCLPDB1',
      },
    },
  },
  // Not SQL (DB_FAMILY): their own driver contracts (DocumentDriver, KeyValueDriver).
  {
    label: 'MongoDB',
    type: 'mongodb',
    defaultPort: 27017,
    logo: 'mongodb',
    // mongodb/laravel-mongodb's driver name.
    laravel: ['mongodb'],
    docker: {
      // The official image: a root user in admin when both variables are set, else no sign-in.
      images: ['mongo', 'mongodb/mongodb-community-server', 'mongodb/mongodb-enterprise-server'],
      logins: [{ userVar: 'MONGO_INITDB_ROOT_USERNAME', passwordVar: 'MONGO_INITDB_ROOT_PASSWORD' }],
      databaseVars: ['MONGO_INITDB_DATABASE'],
    },
    urlExample: 'mongodb://user@host:27017/database  or  mongodb+srv://user@cluster.example.net',
    sshLocalPort: true,
    userOptional: true,
    mongoFields: true,
    // No read-only session in MongoDB: DB Deck refuses writes itself (editor statements, document edits).
    readOnlyNote: 'MongoDB has no read-only session, so DB Deck itself refuses anything that writes on this connection. A guard against mistakes, not a security boundary: for a real guarantee, sign in as a user with the read role.',
  },
  {
    label: 'Redis',
    type: 'redis',
    defaultPort: 6379,
    logo: 'redis',
    // Laravel's REDIS_* only when the app uses Redis (decision R3; env/detect.ts); compose images incl. Valkey (R2).
    docker: {
      images: ['redis', 'valkey/valkey', 'redis/redis-stack-server', 'redis/redis-stack', 'bitnami/redis', 'bitnami/valkey', 'eqalpha/keydb'],
      // The official images take a password only as a command-line flag; Bitnami's from these variables.
      logins: [{ passwordVar: 'REDIS_PASSWORD' }, { passwordVar: 'VALKEY_PASSWORD' }],
      databaseVars: [],
    },
    urlExample: 'redis://user@host:6379/0  or  rediss://… (TLS)',
    sshLocalPort: true,
    userOptional: true,
    databaseLabel: 'Database index',
    databaseIndex: true,
    sslModes: ['off', 'require', 'no-verify'],
    readOnlyNote: 'Redis has no read-only session, so DB Deck itself runs only commands that read on this connection. A guard against mistakes, not a security boundary: for a real guarantee, sign in as an ACL user limited to +@read.',
  },
];

let showHidden = false;

/** Lets the Extension Development Host (F5) offer kinds that are still being built (`DbKind.hidden`). */
export function offerHiddenKinds(on: boolean): void {
  showHidden = on;
}

/** The kinds the connection form and .env / compose detection offer. */
export function offeredKinds(): DbKind[] {
  return DB_KINDS.filter((k) => showHidden || !k.hidden);
}

export function typeLabel(type: DbType): string {
  return DB_KINDS.find((k) => k.type === type)?.label ?? type;
}

/** sql-formatter languages DB Deck uses (see query/formatSql.ts). */
export type FormatLanguage = 'postgresql' | 'mysql' | 'sqlite' | 'transactsql' | 'plsql';

/** How the SQL editor treats each database's SQL: the formatter language and keywords beyond the common ones. */
export interface SqlDialect {
  format: FormatLanguage;
  keywords: string[];
  /** How a SELECT asks for its first rows (Generate SQL): `LIMIT n`, SQL Server's `TOP (n)`, or `FETCH FIRST n ROWS ONLY`. */
  rowLimit: RowLimit;
}

export type RowLimit = 'limit' | 'top' | 'fetch';

export const SQL_DIALECTS: Record<SqlDbType, SqlDialect> = {
  postgres: {
    format: 'postgresql',
    keywords: ['ILIKE', 'RETURNING', 'ON CONFLICT', 'DO NOTHING', 'DO UPDATE', 'IS DISTINCT FROM', 'FETCH FIRST', 'SERIAL', 'JSONB'],
    rowLimit: 'limit',
  },
  mysql: {
    format: 'mysql',
    keywords: ['REPLACE INTO', 'ON DUPLICATE KEY UPDATE', 'AUTO_INCREMENT', 'ENGINE', 'DUAL', 'SHOW TABLES', 'DESCRIBE', 'REGEXP'],
    rowLimit: 'limit',
  },
  sqlite: {
    format: 'sqlite',
    keywords: ['INSERT OR REPLACE', 'INSERT OR IGNORE', 'AUTOINCREMENT', 'WITHOUT ROWID', 'PRAGMA', 'GLOB', 'VACUUM'],
    rowLimit: 'limit',
  },
  sqlserver: {
    format: 'transactsql',
    keywords: ['TOP', 'OFFSET', 'FETCH NEXT', 'ROWS ONLY', 'IDENTITY', 'NVARCHAR', 'DECLARE', 'PRINT', 'GO', 'EXEC', 'MERGE', 'OUTPUT', 'WITH (NOLOCK)', 'BEGIN TRY', 'BEGIN CATCH', 'RAISERROR', 'THROW'],
    rowLimit: 'top',
  },
  oracle: {
    format: 'plsql',
    keywords: ['DUAL', 'ROWNUM', 'ROWID', 'SYSDATE', 'SYSTIMESTAMP', 'NVL', 'DECODE', 'VARCHAR2', 'NUMBER', 'FETCH FIRST', 'ROWS ONLY', 'CONNECT BY', 'START WITH', 'MERGE', 'DECLARE', 'EXCEPTION', 'DBMS_OUTPUT.PUT_LINE', 'CREATE OR REPLACE'],
    rowLimit: 'fetch',
  },
};

/**
 * Whether a connection has a database setting: none (SQLite, a file), required (PostgreSQL connects to one),
 * or optional (MySQL: empty shows all databases). Used by Switch Database….
 */
export const DATABASE_SCOPE: Record<DbType, 'none' | 'required' | 'optional'> = {
  sqlite: 'none',
  postgres: 'required',
  mysql: 'optional',
  // Empty: the login's default database.
  sqlserver: 'optional',
  // The service name (or SID) the connection goes to.
  oracle: 'required',
  // Optional: the database Mongo signs in and opens first (the rest are listed too).
  mongodb: 'optional',
  // Redis numbers its databases (0–15 by default); the connection opens one.
  // The database index (0 when empty).
  redis: 'optional',
};

/**
 * What the Connections tree shows under a connection: `objects` the object folders directly (SQLite),
 * `schemas` the schema list (MySQL: each database is a schema), `database` the connection's database, then a
 * Schemas folder with the schema list (PostgreSQL).
 */
export const TREE_LAYOUT: Record<SqlDbType, 'objects' | 'schemas' | 'database'> = {
  sqlite: 'objects',
  postgres: 'database',
  mysql: 'schemas',
  sqlserver: 'database',
  oracle: 'database',
};

/** Whether the database is reached over the network, so it can go through an SSH tunnel (SQLite is a local file). */
export const USES_NETWORK: Record<DbType, boolean> = {
  sqlite: false,
  postgres: true,
  mysql: true,
  sqlserver: true,
  oracle: true,
  mongodb: true,
  redis: true,
};

/**
 * Whether the database can roll back schema changes (CREATE / ALTER / DROP) in a transaction. MySQL commits
 * at each of them, including the statements before it, so Run SQL File warns that a failing script there
 * keeps everything up to its last schema change.
 */
export const TRANSACTIONAL_DDL: Record<SqlDbType, boolean> = {
  sqlite: true,
  postgres: true,
  mysql: false,
  sqlserver: true,
  // Every CREATE / ALTER / DROP commits, with what ran before it.
  oracle: false,
};

/** What the Table Designer offers for a database, so the form never branches on the type. */
export interface TableFeatures {
  /** Suggestions for the type field (any type can be typed). */
  types: string[];
  /** Table and column comments. */
  comments: boolean;
  /** How auto-increment is written, for the designer's hint; undefined when the database has none to offer. */
  autoIncrement: string;
  /** Only an INTEGER single-column primary key can auto-increment (SQLite's rowid). */
  autoIncrementNeedsIntegerKey: boolean;
  /** Foreign key ON DELETE / ON UPDATE choices. */
  referentialActions: string[];
  /** ON UPDATE choices when they differ from ON DELETE's (Oracle has no ON UPDATE action: only NO ACTION). */
  updateActions?: string[];
  /**
   * Reordering columns of an existing table: `alter` (MySQL MODIFY … AFTER), `rebuild` (SQLite), or `none`
   * (PostgreSQL appends new columns and can't move existing ones).
   */
  reorder: 'alter' | 'rebuild' | 'none';
  /** Database-specific notes for the Truncate / Drop forms. */
  truncateNote: string;
  dropNote: string;
  /**
   * NULLs never clash in a UNIQUE key (PostgreSQL, MySQL, SQLite). SQL Server treats NULL as a value there: a
   * nullable unique column holds one NULL at most, which Generate Mock Data has to respect.
   */
  uniqueNullsDistinct: boolean;
}

export const TABLE_FEATURES: Record<SqlDbType, TableFeatures> = {
  postgres: {
    types: ['integer', 'bigint', 'smallint', 'numeric(10,2)', 'real', 'double precision', 'text', 'varchar(255)', 'char(1)', 'boolean', 'date', 'time', 'timestamp', 'timestamptz', 'interval', 'uuid', 'json', 'jsonb', 'bytea', 'inet', 'integer[]', 'text[]'],
    comments: true,
    autoIncrement: 'GENERATED BY DEFAULT AS IDENTITY',
    autoIncrementNeedsIntegerKey: false,
    referentialActions: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'],
    reorder: 'none',
    truncateNote: 'PostgreSQL refuses TRUNCATE while other tables reference this one through foreign keys (DB Deck never adds CASCADE). It runs in a transaction.',
    dropNote: 'PostgreSQL refuses to drop it while views or foreign keys depend on it (DB Deck never adds CASCADE). It runs in a transaction.',
    uniqueNullsDistinct: true,
  },
  mysql: {
    types: ['int', 'bigint', 'smallint', 'tinyint', 'decimal(10,2)', 'float', 'double', 'varchar(255)', 'char(1)', 'text', 'mediumtext', 'longtext', 'boolean', 'date', 'time', 'datetime', 'timestamp', 'year', 'json', 'blob', 'varbinary(255)', "enum('a','b')"],
    comments: true,
    autoIncrement: 'AUTO_INCREMENT (the column must be a key)',
    autoIncrementNeedsIntegerKey: false,
    referentialActions: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'],
    reorder: 'alter',
    truncateNote: 'MySQL commits TRUNCATE immediately, so it can’t be rolled back, and refuses it while other tables reference this one through foreign keys.',
    dropNote: 'MySQL commits DROP TABLE immediately, so it can’t be rolled back.',
    uniqueNullsDistinct: true,
  },
  sqlite: {
    types: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATE', 'DATETIME', 'VARCHAR(255)'],
    comments: false,
    autoIncrement: 'INTEGER PRIMARY KEY AUTOINCREMENT',
    autoIncrementNeedsIntegerKey: true,
    referentialActions: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'],
    reorder: 'rebuild',
    truncateNote: 'SQLite has no TRUNCATE: DB Deck runs DELETE FROM, which also fires ON DELETE CASCADE in tables that reference this one. It runs in a transaction.',
    dropNote: 'Indexes and triggers on the table are dropped with it. It runs in a transaction.',
    uniqueNullsDistinct: true,
  },
  // Table design for SQL Server comes in phase 14a-2; these are the designer's suggestions and notes.
  sqlserver: {
    types: ['int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal(10,2)', 'money', 'float', 'real', 'nvarchar(255)', 'nvarchar(max)', 'varchar(255)', 'nchar(1)', 'date', 'time', 'datetime2', 'datetimeoffset', 'uniqueidentifier', 'varbinary(max)', 'xml'],
    comments: false,
    autoIncrement: 'IDENTITY(1, 1)',
    autoIncrementNeedsIntegerKey: false,
    referentialActions: ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'],
    reorder: 'none',
    truncateNote: 'SQL Server refuses TRUNCATE while other tables reference this one through foreign keys (DB Deck never adds CASCADE). It runs in a transaction.',
    dropNote: 'SQL Server refuses to drop a table other tables reference through foreign keys. Indexes and triggers on it are dropped with it. It runs in a transaction.',
    uniqueNullsDistinct: false,
  },
  // Table design for Oracle comes in phase 14b-2; these are the designer's suggestions and notes.
  oracle: {
    types: ['NUMBER', 'NUMBER(10)', 'NUMBER(10,2)', 'INTEGER', 'BINARY_DOUBLE', 'VARCHAR2(255)', 'VARCHAR2(255 CHAR)', 'NVARCHAR2(255)', 'CHAR(1)', 'CLOB', 'DATE', 'TIMESTAMP', 'TIMESTAMP WITH TIME ZONE', 'INTERVAL DAY TO SECOND', 'RAW(16)', 'BLOB', 'BOOLEAN', 'JSON'],
    comments: true,
    autoIncrement: 'GENERATED BY DEFAULT AS IDENTITY',
    autoIncrementNeedsIntegerKey: false,
    referentialActions: ['NO ACTION', 'CASCADE', 'SET NULL'],
    updateActions: ['NO ACTION'],
    reorder: 'none',
    truncateNote: 'Oracle commits TRUNCATE immediately, so it can’t be rolled back, and refuses it while enabled foreign keys reference this table (DB Deck never adds CASCADE).',
    dropNote: 'Oracle commits DROP TABLE immediately. The table goes to the recycle bin where that’s on (FLASHBACK TABLE … TO BEFORE DROP brings it back). DB Deck never adds CASCADE CONSTRAINTS.',
    uniqueNullsDistinct: true,
  },
};

/**
 * Which Server panel and Explain features a database has (none: `tools` false). `cancelQuery`: another session's
 * running statement can be cancelled while the session stays open (SQL Server can only end the session, with KILL);
 * `endSession`: a session can be ended; `noun` / `cancelLabel`: what the panel calls a process and its cancel.
 */
export interface ServerToolFlags {
  tools: boolean;
  processes: boolean;
  explainAnalyze: boolean;
  cancelQuery: boolean;
  endSession: boolean;
  noun: string;
  cancelLabel: string;
  /** The End Session button's label ("Kill Client" for Redis). */
  endLabel: string;
  /** The panel has a Slow Log tab (`ServerTools.slowLog`). */
  slowLog: boolean;
}

const SQL_TOOLS = { tools: true, processes: true, endSession: true, noun: 'session', cancelLabel: 'Cancel Query', endLabel: 'End Session', slowLog: false };

export const SERVER_TOOLS: Record<DbType, ServerToolFlags> = {
  postgres: { ...SQL_TOOLS, explainAnalyze: true, cancelQuery: true },
  // MariaDB has neither EXPLAIN ANALYZE nor FORMAT=TREE; the driver detects it and says so.
  mysql: { ...SQL_TOOLS, explainAnalyze: true, cancelQuery: true },
  sqlite: { ...SQL_TOOLS, processes: false, endSession: false, explainAnalyze: false, cancelQuery: false },
  // No Explain Analyze: SQL Server has no read-only transaction to run a statement in safely.
  sqlserver: { ...SQL_TOOLS, explainAnalyze: false, cancelQuery: false },
  // No Explain Analyze: a read-only transaction doesn't stop DDL. ALTER SYSTEM CANCEL SQL (18c and later) cancels a statement.
  oracle: { ...SQL_TOOLS, explainAnalyze: false, cancelQuery: true },
  // Operations, not sessions: Kill Op stops one ($currentOp / killOp). Explain Analyze is executionStats, reads only.
  mongodb: { tools: true, processes: true, explainAnalyze: true, cancelQuery: true, endSession: false, noun: 'operation', cancelLabel: 'Kill Op', endLabel: 'End Session', slowLog: false },
  // Clients, not sessions: Kill Client disconnects one (CLIENT KILL ID); Redis can't stop a running command. No Explain.
  redis: { tools: true, processes: true, explainAnalyze: false, cancelQuery: false, endSession: true, noun: 'client', cancelLabel: 'Cancel Query', endLabel: 'Kill Client', slowLog: true },
};

/** The one statement Explain works on in an editor's text (SQL, or MongoDB with its `use` line), or why there isn't one. */
export function explainStatement(type: DbType, text: string): { statement: string } | { problem: string } {
  const one = 'Explain works on one statement at a time: select just one, or put the cursor in it.';
  if (isSqlType(type)) {
    const statements = splitSql(text, type).filter((s) => s.trim().replace(/;$/, '').trim());
    if (statements.length !== 1) return { problem: statements.length ? one : 'There is no statement to explain.' };
    return { statement: statements[0] };
  }
  if (DB_FAMILY[type] === 'document') {
    const ranges = splitShellRanges(text);
    const others = ranges.filter((r) => !/^use\s+\S+\s*$/.test(r.text));
    if (others.length !== 1) return { problem: others.length ? one : 'There is no statement to explain.' };
    let st: ShellStatement;
    try {
      st = parseStatement(others[0].text);
    } catch (err) {
      return { problem: err instanceof Error ? err.message : String(err) };
    }
    if (!explainable(st)) return { problem: 'MongoDB Explain works on find, findOne, aggregate, countDocuments and distinct.' };
    return { statement: text.trim() };
  }
  return { problem: `${typeLabel(type)} has no Explain.` };
}

/** Why Explain Analyze can't run this statement (it runs it), or undefined when it can. */
export function analyzeProblem(type: DbType, statement: string): string | undefined {
  if (!SERVER_TOOLS[type].explainAnalyze) return `${typeLabel(type)} has no EXPLAIN ANALYZE.`;
  if (isSqlType(type)) {
    const check = readOnlyStatement(statement, type);
    return check.ok ? undefined : check.reason;
  }
  const last = splitShellRanges(statement).pop();
  try {
    return last && readingStatement(parseStatement(last.text)) ? undefined : 'Explain Analyze runs the statement, so it only explains statements that read.';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
