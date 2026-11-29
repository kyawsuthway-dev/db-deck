// Saved query names and where their files live. Pure: no vscode, no I/O.

const MAX_NAME_LENGTH = 100;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** Why a saved query name can't be used, or undefined when it can. The file is `<name>.sql` (or `.js` for MongoDB). */
export function nameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'Enter a name.';
  if (trimmed !== name) return 'The name can’t start or end with spaces.';
  if (name.length > MAX_NAME_LENGTH) return `Use at most ${MAX_NAME_LENGTH} characters.`;
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return 'The name can’t contain \\ / : * ? " < > | or control characters.';
  if (name.startsWith('.')) return 'The name can’t start with a dot.';
  if (name.endsWith('.')) return 'The name can’t end with a dot.';
  if (RESERVED.test(name)) return 'That name is reserved on Windows.';
  return undefined;
}

/** A saved query's file extension: its editor's language (SQL, MongoDB's mongosh-style JavaScript, Redis commands). */
export type QueryExtension = 'sql' | 'js' | 'redis';

/** The file extension for an editor language, and the family whose queries use it. */
export const QUERY_EXTENSIONS: Record<QueryExtension, { language: string; family: 'sql' | 'document' | 'keyvalue' }> = {
  sql: { language: 'sql', family: 'sql' },
  js: { language: 'javascript', family: 'document' },
  redis: { language: 'redis', family: 'keyvalue' },
};

export const fileNameOf = (name: string, extension: QueryExtension = 'sql') => `${name}.${extension}`;

/** The extension of a saved query file name, or undefined for other files. */
export function extensionOf(fileName: string): QueryExtension | undefined {
  const m = /\.(sql|js|redis)$/i.exec(fileName);
  return m && fileName.length > m[0].length ? (m[1].toLowerCase() as QueryExtension) : undefined;
}

/** The query name of a `.sql`, `.js` or `.redis` file name, or undefined for other files. */
export function queryNameOf(fileName: string): string | undefined {
  const extension = extensionOf(fileName);
  return extension && fileName.slice(0, -(extension.length + 1));
}

/**
 * The connection a saved query belongs to, from its path: `<root>/<connectionId>/<name>.sql` (or `.js`, `.redis`).
 * Paths are URI paths (forward slashes). Undefined for anything else.
 */
export function connectionOfPath(rootPath: string, path: string): string | undefined {
  const prefix = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
  if (!path.startsWith(prefix)) return undefined;
  const parts = path.slice(prefix.length).split('/');
  if (parts.length !== 2 || !parts[0] || !queryNameOf(parts[1])) return undefined;
  return parts[0];
}

/** Two names are the same file on case-insensitive file systems (Windows, macOS). */
export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
