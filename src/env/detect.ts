// Database connections described by a project's .env: Laravel's DB_* keys, and DATABASE_URL (Prisma,
// Rails, Django, Node). No `vscode` and no I/O (file checks are injected), so it can be tested in plain Node.
import * as path from 'path';
import type { DbKind } from '../drivers';
import { parseConnectionString } from '../shared/connectionString';
import { defaultServerName } from '../connectionForm/fields';
import type { ConnectionConfig, SslMode } from '../types';

/** Where in the .env a connection came from; part of its id, so keep the values stable. */
export type EnvSource = 'DB_*' | 'DB_URL' | 'DATABASE_URL' | MongoUrlKey | 'REDIS_URL' | 'REDIS_*';

/** Laravel settings that mean the app uses Redis (decision R3): only then are REDIS_HOST & co. a connection. */
const LARAVEL_REDIS_USERS = ['CACHE_STORE', 'CACHE_DRIVER', 'SESSION_DRIVER', 'QUEUE_CONNECTION', 'BROADCAST_CONNECTION', 'BROADCAST_DRIVER'];

/** Keys that hold a MongoDB connection string in Node, Python and PHP projects. */
const MONGO_URL_KEYS = ['MONGODB_URI', 'MONGODB_URL', 'MONGO_URI', 'MONGO_URL'] as const;
type MongoUrlKey = (typeof MONGO_URL_KEYS)[number];

export interface DetectedConnection {
  source: EnvSource;
  /** The keys it was read from, for the tooltip. */
  keys: string[];
  /** Everything but `id` (the service derives it from the file and the source). */
  config: Omit<ConnectionConfig, 'id'>;
  /** Kept in memory only, and only until the connection opens. */
  password?: string;
}

export interface DetectOptions {
  kinds: DbKind[];
  /** The folder the .env is in; relative SQLite paths resolve against it. */
  dir: string;
  exists: (file: string) => boolean;
}

/** Laravel's own fallbacks when a DB_* key is missing (config/database.php). */
const LARAVEL_HOST = '127.0.0.1';
const LARAVEL_USER = 'root';
const LARAVEL_DATABASE = 'laravel';

export function detectConnections(env: Map<string, string>, opts: DetectOptions): DetectedConnection[] {
  const found: DetectedConnection[] = [];
  /** Keys a Laravel connection already read, so they aren't listed again on their own. */
  const used = new Set<string>();
  const get = (key: string) => {
    const v = env.get(key);
    return v === undefined || v === '' ? undefined : v;
  };

  // Laravel: DB_CONNECTION picks the driver; DB_URL, when set, overrides the separate keys.
  const driver = get('DB_CONNECTION')?.toLowerCase();
  const laravelKind = driver ? opts.kinds.find((k) => k.laravel?.includes(driver)) : undefined;
  const dbUrl = get('DB_URL');
  if (laravelKind) {
    const fromUrl = dbUrl ? fromConnectionString(dbUrl, 'DB_URL', opts) : undefined;
    // mongodb/laravel-mongodb: the DSN in MONGODB_URI (older: DB_DSN), the database in MONGODB_DATABASE (DB_DATABASE).
    const mongoKey = laravelKind.mongoFields ? (['MONGODB_URI', 'DB_DSN'] as const).find((k) => get(k)) : undefined;
    const fromDsn = mongoKey ? fromConnectionString(get(mongoKey)!, 'DB_*', opts) : undefined;
    if (fromUrl && fromUrl.config.type === laravelKind.type) {
      found.push({ ...fromUrl, source: 'DB_*', keys: ['DB_CONNECTION', 'DB_URL'] });
    } else if (fromDsn && fromDsn.config.type === laravelKind.type) {
      used.add(mongoKey!);
      const databaseKey = (['MONGODB_DATABASE', 'DB_DATABASE'] as const).find((k) => get(k));
      const database = databaseKey ? get(databaseKey)! : fromDsn.config.database;
      found.push({
        ...fromDsn,
        source: 'DB_*',
        keys: ['DB_CONNECTION', mongoKey!, ...(databaseKey ? [databaseKey] : [])],
        config: { ...fromDsn.config, ...(database ? { database } : {}), name: defaultServerName(fromDsn.config.user || undefined, fromDsn.config.host, database) },
      });
    } else if (laravelKind.type === 'sqlite') {
      const file = get('DB_DATABASE') ?? path.join('database', 'database.sqlite');
      const filePath = resolveFile(file, [opts.dir], opts);
      found.push({
        source: 'DB_*',
        keys: ['DB_CONNECTION', 'DB_DATABASE'],
        config: { name: path.basename(filePath), type: 'sqlite', filePath },
      });
    } else {
      const host = get('DB_HOST') ?? LARAVEL_HOST;
      const port = portOf(get('DB_PORT')) ?? laravelKind.defaultPort;
      const user = get('DB_USERNAME') ?? LARAVEL_USER;
      // yajra/laravel-oci8 (Oracle): DB_SERVICE_NAME when set, otherwise DB_DATABASE is a SID.
      const service = laravelKind.sid ? get('DB_SERVICE_NAME') : undefined;
      const sid = !!laravelKind.sid && !service && !!get('DB_DATABASE');
      const database = service ?? get('DB_DATABASE') ?? laravelKind.defaultDatabase ?? LARAVEL_DATABASE;
      found.push({
        source: 'DB_*',
        keys: ['DB_CONNECTION', 'DB_HOST', 'DB_PORT', 'DB_DATABASE', 'DB_SERVICE_NAME', 'DB_USERNAME', 'DB_PASSWORD'].filter((k) => env.has(k)),
        config: {
          name: defaultServerName(user, host, database),
          type: laravelKind.type,
          host,
          port: port ?? 0,
          user,
          database,
          ssl: sslFrom(get('DB_SSLMODE')) ?? encryptFrom(get('DB_ENCRYPT'), get('DB_TRUST_SERVER_CERTIFICATE')) ?? laravelKind.defaultSsl ?? 'off',
          ...(sid ? { sid: true } : {}),
        },
        password: get('DB_PASSWORD'),
      });
    }
  } else if (dbUrl) {
    const fromUrl = fromConnectionString(dbUrl, 'DB_URL', opts);
    if (fromUrl) found.push(fromUrl);
  }

  const databaseUrl = get('DATABASE_URL');
  if (databaseUrl) {
    const fromUrl = fromConnectionString(databaseUrl, 'DATABASE_URL', opts);
    if (fromUrl) found.push(fromUrl);
  }

  // MongoDB's usual keys; only a mongodb:// or mongodb+srv:// value counts.
  for (const key of MONGO_URL_KEYS) {
    const value = get(key);
    if (used.has(key) || !value || !/^mongodb(\+srv)?:\/\//i.test(value)) continue;
    const fromUrl = fromConnectionString(value, key, opts);
    if (fromUrl) found.push(fromUrl);
  }

  // Redis: REDIS_URL (Laravel, Node, Rails), else Laravel's REDIS_* when the app uses Redis (Laravel's default .env
  // lists REDIS_HOST even when nothing does).
  const redisKind = opts.kinds.find((k) => k.type === 'redis');
  const redisUrl = get('REDIS_URL');
  if (redisKind && redisUrl && /^(redis|rediss|valkey|valkeys):\/\//i.test(redisUrl)) {
    const fromUrl = fromConnectionString(redisUrl, 'REDIS_URL', opts);
    if (fromUrl) found.push(fromUrl);
  } else if (redisKind && get('REDIS_HOST') && LARAVEL_REDIS_USERS.some((k) => get(k)?.toLowerCase() === 'redis')) {
    // Laravel's env() reads "null" as no value.
    const value = (k: string) => (/^\(?null\)?$/i.test(get(k) ?? '') ? undefined : get(k));
    const host = value('REDIS_HOST') ?? LARAVEL_HOST;
    const user = value('REDIS_USERNAME') ?? '';
    const database = value('REDIS_DB');
    found.push({
      source: 'REDIS_*',
      keys: ['REDIS_HOST', 'REDIS_PORT', 'REDIS_USERNAME', 'REDIS_PASSWORD', 'REDIS_DB'].filter((k) => env.has(k)),
      config: {
        name: defaultServerName(user, host, database),
        type: 'redis',
        host,
        port: portOf(value('REDIS_PORT')) ?? redisKind.defaultPort ?? 6379,
        user,
        ...(database && /^\d+$/.test(database) ? { database } : {}),
        ssl: value('REDIS_SCHEME')?.toLowerCase() === 'tls' ? 'require' : 'off',
      },
      password: value('REDIS_PASSWORD'),
    });
  }

  // The same database described twice (DB_* and DATABASE_URL) is shown once.
  return found.filter((c, i) => found.findIndex((o) => sameTarget(o.config, c.config)) === i);
}

function fromConnectionString(url: string, source: EnvSource, opts: DetectOptions): DetectedConnection | undefined {
  const parsed = parseConnectionString(url);
  if (typeof parsed === 'string') return undefined;
  const kind = opts.kinds.find((k) => k.label === parsed.kind);
  if (!kind) return undefined;
  const keys = [source];
  if (parsed.filePath !== undefined) {
    // Prisma resolves file: paths against its schema folder (usually prisma/), others against the project.
    const filePath = resolveFile(parsed.filePath, [path.join(opts.dir, 'prisma'), opts.dir], opts);
    return { source, keys, config: { name: path.basename(filePath), type: kind.type, filePath } };
  }
  const host = parsed.host || 'localhost';
  const port = portOf(parsed.port) ?? kind.defaultPort ?? 0;
  const user = parsed.user ?? kind.defaultUser ?? '';
  // MongoDB: the user signs in to authSource; without one, to the URL's database, as the driver does.
  const authSource = kind.mongoFields && user ? (parsed.authSource ?? parsed.database ?? 'admin') : undefined;
  return {
    source,
    keys,
    config: {
      name: defaultServerName(user, host, parsed.database),
      type: kind.type,
      host,
      port,
      user,
      ...(parsed.database ? { database: parsed.database } : {}),
      ssl: parsed.ssl ?? kind.defaultSsl ?? 'off',
      ...(parsed.instance ? { instance: parsed.instance } : {}),
      ...(parsed.signIn && parsed.signIn !== 'password' ? { signIn: parsed.signIn } : {}),
      ...(parsed.srv ? { srv: true } : {}),
      ...(authSource ? { authSource } : {}),
      ...(parsed.options ? { options: parsed.options } : {}),
    },
    password: parsed.password,
  };
}

/** An absolute path as is; a relative one against the first folder where it exists (else the last folder). */
function resolveFile(file: string, dirs: string[], opts: DetectOptions): string {
  if (path.isAbsolute(file)) return path.normalize(file);
  for (const dir of dirs) {
    const candidate = path.resolve(dir, file);
    if (opts.exists(candidate)) return candidate;
  }
  return path.resolve(dirs[dirs.length - 1], file);
}

function portOf(text: string | undefined): number | undefined {
  if (!text || !/^\d{1,5}$/.test(text.trim())) return undefined;
  const n = Number(text);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/** Laravel's DB_SSLMODE (libpq values). `prefer`/`allow` have no DB Deck equivalent: off. */
/**
 * Laravel's sqlsrv settings (config/database.php reads DB_ENCRYPT, default yes, and DB_TRUST_SERVER_CERTIFICATE,
 * default false). Undefined when .env sets neither, so the kind's default applies.
 */
function encryptFrom(encrypt: string | undefined, trust: string | undefined): SslMode | undefined {
  if (encrypt === undefined && trust === undefined) return undefined;
  if (/^(no|false|0|optional)$/i.test(encrypt ?? '')) return 'off';
  if (/^(true|yes|1)$/i.test(trust ?? '')) return 'no-verify';
  return 'require';
}

function sslFrom(mode: string | undefined): SslMode | undefined {
  switch (mode?.toLowerCase()) {
    case 'require':
      return 'no-verify';
    case 'verify-ca':
    case 'verify-full':
      return 'require';
    case undefined:
      return undefined;
    default:
      return 'off';
  }
}

function sameTarget(a: Omit<ConnectionConfig, 'id'>, b: Omit<ConnectionConfig, 'id'>): boolean {
  return (
    a.type === b.type &&
    a.filePath === b.filePath &&
    a.host === b.host &&
    a.port === b.port &&
    a.user === b.user &&
    (a.database ?? '') === (b.database ?? '')
  );
}
