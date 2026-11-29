// The Redis command editor's language (phase 4, decisions R7–R11): one command per line, quoted as redis-cli quotes
// (double quotes with \n \t \xHH … escapes, single quotes literal), `//` comment lines. Pure: no library, no
// `vscode`; command flags come from the caller (ioredis's table), so this file stays testable in plain Node.

export interface CommandRange {
  start: number;
  end: number;
  text: string;
}

export class CommandSyntaxError extends Error {}

/** Commands whose second word is a subcommand that decides what they do. */
const CONTAINERS = new Set([
  'ACL', 'CLIENT', 'CLUSTER', 'COMMAND', 'CONFIG', 'DEBUG', 'FUNCTION', 'LATENCY', 'MEMORY', 'MODULE', 'OBJECT',
  'PUBSUB', 'SCRIPT', 'SLOWLOG', 'XGROUP', 'XINFO',
]);

/** Each non-empty line that isn't a `//` comment, with where it is. */
export function splitCommandRanges(text: string): CommandRange[] {
  const ranges: CommandRange[] = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length;
    const body = line.trim();
    if (body && !body.startsWith('//')) ranges.push({ start: at + lead, end: at + lead + body.length, text: body });
    at += line.length + 1;
  }
  return ranges;
}

/** The command on the line of `offset`, or undefined on a blank or comment line. */
export function commandAt(text: string, offset: number): CommandRange | undefined {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const nl = text.indexOf('\n', offset);
  const lineEnd = nl === -1 ? text.length : nl;
  return splitCommandRanges(text).find((r) => r.start >= lineStart && r.end <= lineEnd);
}

const encoder = new TextEncoder();

/** One line's words as bytes, split and unquoted as redis-cli does (sdssplitargs). */
export function parseCommandLine(line: string): Uint8Array[] {
  const args: Uint8Array[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && /\s/.test(line[i])) i++;
    if (i >= n) break;
    const bytes: number[] = [];
    const text = (s: string) => bytes.push(...encoder.encode(s));
    const c = line[i];
    if (c === '"') {
      i++;
      for (;;) {
        if (i >= n) throw new CommandSyntaxError('A "quoted" word isn’t closed.');
        const ch = line[i];
        if (ch === '"') {
          i++;
          break;
        }
        if (ch === '\\' && i + 1 < n) {
          const e = line[i + 1];
          const hex = /^x([0-9a-fA-F]{2})/.exec(line.slice(i + 1));
          if (hex) {
            bytes.push(parseInt(hex[1], 16));
            i += 4;
            continue;
          }
          const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' };
          text(simple[e] ?? e);
          i += 2;
          continue;
        }
        // Whole code points, so emoji survive.
        const cp = line.codePointAt(i)!;
        text(String.fromCodePoint(cp));
        i += cp > 0xffff ? 2 : 1;
      }
      if (i < n && !/\s/.test(line[i])) throw new CommandSyntaxError('A closing quote must be followed by a space.');
    } else if (c === "'") {
      i++;
      for (;;) {
        if (i >= n) throw new CommandSyntaxError("A 'quoted' word isn’t closed.");
        const ch = line[i];
        if (ch === "'") {
          i++;
          break;
        }
        if (ch === '\\' && line[i + 1] === "'") {
          text("'");
          i += 2;
          continue;
        }
        const cp = line.codePointAt(i)!;
        text(String.fromCodePoint(cp));
        i += cp > 0xffff ? 2 : 1;
      }
      if (i < n && !/\s/.test(line[i])) throw new CommandSyntaxError('A closing quote must be followed by a space.');
    } else {
      const start = i;
      while (i < n && !/\s/.test(line[i])) i++;
      text(line.slice(start, i));
    }
    args.push(Uint8Array.from(bytes));
  }
  return args;
}

/** The command's name and (for containers like CONFIG) its subcommand, upper case. */
export function commandName(args: Uint8Array[]): { name: string; sub?: string } {
  const word = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b).toUpperCase() : undefined);
  const name = word(args[0]) ?? '';
  return CONTAINERS.has(name) ? { name, sub: word(args[1]) } : { name };
}

/** Command flags (`readonly`, `blocking`, …) by command name; undefined for a command the library doesn't know. */
export type FlagLookup = (name: string) => string[] | undefined;

/** Why the editor won't send this command at all (decision R8), or undefined. */
export function refusedCommand(args: Uint8Array[], flags: FlagLookup): string | undefined {
  const { name } = commandName(args);
  if (name === 'SELECT') return 'SELECT would change the database the tree also uses: set the Database index in the connection instead.';
  if (['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC'].includes(name)) return `${name} keeps the connection busy listening, which the editor doesn't support.`;
  if (['QUIT', 'RESET', 'HELLO', 'AUTH'].includes(name)) return `${name} would change the shared connection's state; DB Deck manages sign-in and the connection itself.`;
  const f = flags(name) ?? [];
  if (f.includes('blocking')) {
    // XREAD / XREADGROUP block only with BLOCK.
    const upper = args.slice(1).map((a) => new TextDecoder().decode(a).toUpperCase());
    if ((name === 'XREAD' || name === 'XREADGROUP') && !upper.includes('BLOCK')) return undefined;
    return `${name} can wait indefinitely for data, holding the connection; the editor runs only commands that answer right away.`;
  }
  return undefined;
}

/** Commands without the `readonly` flag that only read anyway (INFO, CONFIG GET, RedisJSON reads …). */
const READING = new Set([
  'PING', 'ECHO', 'INFO', 'TIME', 'LASTSAVE', 'ROLE', 'COMMAND', 'CONFIG GET', 'CLIENT LIST', 'CLIENT INFO', 'CLIENT GETNAME',
  'CLIENT ID', 'MEMORY USAGE', 'MEMORY STATS', 'MEMORY DOCTOR', 'SLOWLOG GET', 'SLOWLOG LEN', 'LATENCY LATEST', 'LATENCY HISTORY',
  'LATENCY DOCTOR', 'MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH', 'MODULE LIST', 'XINFO STREAM', 'XINFO GROUPS',
  'XINFO CONSUMERS', 'JSON.GET', 'JSON.MGET', 'JSON.TYPE', 'JSON.STRLEN', 'JSON.OBJKEYS', 'JSON.OBJLEN', 'JSON.ARRLEN', 'JSON.RESP',
  'JSON.ARRINDEX',
]);

/** Whether a read-only connection may run it (decision R10): flagged `readonly`, or on the reading list. */
export function readingCommand(args: Uint8Array[], flags: FlagLookup): boolean {
  const { name, sub } = commandName(args);
  if (READING.has(sub ? `${name} ${sub}` : name) || READING.has(name)) return true;
  if (sub) return false;
  return (flags(name) ?? []).includes('readonly');
}

/** What a dangerous command does, for the confirmation before it's sent (decision R11); undefined when it isn't. */
export function dangerousCommand(args: Uint8Array[]): string | undefined {
  const { name, sub } = commandName(args);
  switch (sub ? `${name} ${sub}` : name) {
    case 'FLUSHDB':
      return 'FLUSHDB deletes every key in this database.';
    case 'FLUSHALL':
      return 'FLUSHALL deletes every key in every database of the server.';
    case 'SHUTDOWN':
      return 'SHUTDOWN stops the Redis server.';
    case 'SWAPDB':
      return 'SWAPDB swaps the contents of two databases for every client.';
    case 'KEYS':
      return 'KEYS reads every key name in one go and blocks the server meanwhile (the tree uses SCAN).';
    case 'FAILOVER':
      return 'FAILOVER hands the primary role to a replica.';
    case 'REPLICAOF':
    case 'SLAVEOF':
      return `${name} makes this server a replica of another one (or a primary again), replacing its data.`;
    case 'CONFIG SET':
      return 'CONFIG SET changes the server’s configuration for every client.';
    case 'CONFIG REWRITE':
      return 'CONFIG REWRITE writes the running configuration over the server’s configuration file.';
    case 'CONFIG RESETSTAT':
      return 'CONFIG RESETSTAT resets the server’s statistics.';
    case 'SCRIPT FLUSH':
      return 'SCRIPT FLUSH removes every cached Lua script.';
    case 'FUNCTION FLUSH':
      return 'FUNCTION FLUSH removes every function library.';
    case 'FUNCTION DELETE':
      return 'FUNCTION DELETE removes a function library.';
    case 'ACL SETUSER':
      return 'ACL SETUSER creates or changes a user’s permissions.';
    case 'ACL DELUSER':
      return 'ACL DELUSER deletes users.';
    case 'MODULE LOAD':
    case 'MODULE LOADEX':
    case 'MODULE UNLOAD':
      return `MODULE ${sub} changes the server's code.`;
    default:
      return name === 'DEBUG' ? 'DEBUG can block or crash the server.' : undefined;
  }
}
