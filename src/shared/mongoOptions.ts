// The connection-string options a MongoDB connection may carry (decision M6): a fixed list, so no option can turn on
// something DB Deck doesn't support (sign-in methods whose add-ons are left out, see esbuild.mjs). Shared and pure:
// the connection form checks with it, the webview uses it when parsing a pasted URL, and the driver applies it.

type Check = (value: string) => string | undefined;

const BOOLEAN: Check = (v) => (v === 'true' || v === 'false' ? undefined : 'true or false');
const oneOf =
  (...allowed: string[]): Check =>
  (v) =>
    allowed.includes(v) ? undefined : `one of ${allowed.join(', ')}`;
const ANY: Check = (v) => (v.trim() ? undefined : 'a value');
const PATH: Check = (v) => (/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(v) ? undefined : 'an absolute file path');

/** Option → what its value must be. Everything else is refused. */
export const MONGO_OPTIONS: Record<string, Check> = {
  replicaSet: ANY,
  directConnection: BOOLEAN,
  authMechanism: oneOf('SCRAM-SHA-1', 'SCRAM-SHA-256', 'MONGODB-X509', 'PLAIN'),
  readPreference: oneOf('primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'),
  compressors: oneOf('zlib', 'none'),
  retryWrites: BOOLEAN,
  loadBalanced: BOOLEAN,
  tlsCAFile: PATH,
  tlsCertificateKeyFile: PATH,
};

/** Options already set by the form's own fields (or by DB Deck); refused in the Options field, with where to set them. */
const OWN_FIELDS: Record<string, string> = {
  authSource: 'the Auth database field',
  tls: 'the Encryption field',
  ssl: 'the Encryption field',
  tlsAllowInvalidCertificates: 'the Encryption field (allow self-signed)',
  tlsInsecure: 'the Encryption field (allow self-signed)',
  appName: 'DB Deck (it names its own connections)',
};

/**
 * Reads the Options field (`replicaSet=rs0&directConnection=true`). Returns the options, or the first problem as a
 * sentence the form shows.
 */
export function parseMongoOptions(text: string | undefined): { options: Record<string, string> } | { error: string } {
  const options: Record<string, string> = {};
  const trimmed = (text ?? '').trim().replace(/^\?/, '');
  if (!trimmed) return { options };
  for (const part of trimmed.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) return { error: `"${part}" isn't name=value.` };
    let name: string;
    let value: string;
    try {
      name = decodeURIComponent(part.slice(0, eq));
      value = decodeURIComponent(part.slice(eq + 1));
    } catch {
      return { error: `"${part}" has a broken % escape.` };
    }
    if (OWN_FIELDS[name]) return { error: `Set ${name} with ${OWN_FIELDS[name]}, not in Options.` };
    const check = MONGO_OPTIONS[name];
    if (!check) return { error: `DB Deck doesn't support the option ${name}. Supported: ${Object.keys(MONGO_OPTIONS).join(', ')}.` };
    const problem = check(value);
    if (problem) return { error: `${name} must be ${problem}.` };
    if (name in options) return { error: `${name} is given twice.` };
    options[name] = value;
  }
  return { options };
}

/** The options back as a query string, in a stable order (what the form stores). */
export function formatMongoOptions(options: Record<string, string>): string {
  return Object.keys(MONGO_OPTIONS)
    .filter((k) => options[k] !== undefined)
    .map((k) => `${k}=${encodeURIComponent(options[k])}`)
    .join('&');
}
