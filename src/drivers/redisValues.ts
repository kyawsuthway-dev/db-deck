// Redis replies as DB Deck shows them (phase 4, decision R5). Values are bytes: valid UTF-8 is shown as text,
// anything else as 0x… hex, and values over 1 MB are shortened (and said so). Pure: no library, no `vscode`.
import type { Cell } from '../types';

/** Longest value shown in full (bytes); longer ones are shortened. */
export const MAX_VALUE_BYTES = 1024 * 1024;

export interface ShownValue {
  text: string;
  /** Not UTF-8: `text` is 0x… hex. */
  binary: boolean;
  /** Longer than MAX_VALUE_BYTES: only its start is in `text`. */
  shortened: boolean;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Bytes as text when they're UTF-8, else hex; at most `max` bytes. */
export function bytesText(bytes: Uint8Array, max = MAX_VALUE_BYTES): ShownValue {
  const shortened = bytes.length > max;
  let part = shortened ? bytes.subarray(0, max) : bytes;
  for (let cut = 0; cut <= (shortened ? 3 : 0); cut++) {
    try {
      return { text: UTF8.decode(part), binary: false, shortened };
    } catch {
      // A shortened value may end inside a character: try a few bytes shorter.
      part = part.subarray(0, Math.max(0, part.length - 1));
    }
  }
  const raw = shortened ? bytes.subarray(0, max) : bytes;
  let hex = '0x';
  for (const b of raw) hex += b.toString(16).padStart(2, '0');
  return { text: hex, binary: true, shortened };
}

/** A key name as shown (text, or 0x… hex for binary names). */
export function keyText(bytes: Uint8Array): string {
  return bytesText(bytes, Number.MAX_SAFE_INTEGER).text;
}

/** Bytes from the library (a Buffer is a Uint8Array). */
export function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array;
}

/** One reply value as a grid cell. */
export function cellOf(v: unknown, notes: Set<string>): Cell {
  if (v === null || v === undefined) return null;
  if (isBytes(v)) {
    const shown = bytesText(v);
    if (shown.shortened) notes.add(`Values over ${MAX_VALUE_BYTES / 1024 / 1024} MB are shortened; Copy and Export get the shortened text too.`);
    return shown.text;
  }
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `(error) ${v.message}`;
  if (Array.isArray(v)) return nested(v, notes);
  return String(v);
}

/** A nested reply in one cell: `[ "a", 1, [ "b" ] ]`. */
function nested(items: unknown[], notes: Set<string>): string {
  if (!items.length) return '[]';
  return `[ ${items
    .map((x) => {
      if (Array.isArray(x)) return nested(x, notes);
      const c = cellOf(x, notes);
      if (c === null) return 'nil';
      return isBytes(x) && !c.startsWith('0x') ? JSON.stringify(c) : c;
    })
    .join(', ')} ]`;
}

export interface ReplyGrid {
  columns: string[];
  rows: Cell[][];
  messages?: string[];
}

/** Commands whose array reply is field / value pairs, with the two column names. */
function pairColumns(command: string[]): [string, string] | undefined {
  const [name, sub] = command;
  const has = (word: string) => command.slice(1).some((a) => a === word);
  if (name === 'HGETALL') return ['field', 'value'];
  if (name === 'CONFIG' && sub === 'GET') return ['name', 'value'];
  if (name === 'HRANDFIELD' && has('WITHVALUES')) return ['field', 'value'];
  if (/^Z/.test(name) && has('WITHSCORES')) return ['member', 'score'];
  if (name === 'ZPOPMIN' || name === 'ZPOPMAX') return ['member', 'score'];
  return undefined;
}

/**
 * A reply as a grid. `command`: the command name and its other words in upper case (for the pair commands); a
 * scalar is one cell, an array one row per element, pairs two columns, a stream's entries an id and their fields.
 */
export function replyGrid(reply: unknown, command: string[]): ReplyGrid {
  const notes = new Set<string>();
  const done = (g: ReplyGrid): ReplyGrid => (notes.size ? { ...g, messages: [...(g.messages ?? []), ...notes] } : g);
  if (!Array.isArray(reply)) return done({ columns: ['value'], rows: [[cellOf(reply, notes)]] });
  if (!reply.length) return { columns: [], rows: [], messages: ['(empty array)'] };
  const name = command[0];
  if ((name === 'XRANGE' || name === 'XREVRANGE') && reply.every(isStreamEntry)) return done(streamGrid(reply as StreamEntry[], notes));
  const pairs = pairColumns(command);
  if (pairs && reply.length % 2 === 0 && reply.every((x) => !Array.isArray(x))) {
    const rows: Cell[][] = [];
    for (let i = 0; i < reply.length; i += 2) rows.push([cellOf(reply[i], notes), cellOf(reply[i + 1], notes)]);
    return done({ columns: pairs, rows });
  }
  return done({ columns: ['#', 'value'], rows: reply.map((x, i) => [String(i + 1), cellOf(x, notes)]) });
}

/** A stream entry: [id, [field, value, …]]. */
export type StreamEntry = [Uint8Array, Uint8Array[]];

function isStreamEntry(v: unknown): v is StreamEntry {
  return Array.isArray(v) && v.length === 2 && isBytes(v[0]) && Array.isArray(v[1]);
}

/** Stream entries: an `id` column, then one column per field name in the order first seen. */
export function streamGrid(entries: StreamEntry[], notes = new Set<string>()): ReplyGrid {
  const fields: string[] = [];
  const parsed = entries.map(([id, kv]) => {
    const values = new Map<string, Cell>();
    for (let i = 0; i + 1 < kv.length; i += 2) {
      const field = keyText(kv[i]);
      if (!fields.includes(field)) fields.push(field);
      values.set(field, cellOf(kv[i + 1], notes));
    }
    return { id: keyText(id), values };
  });
  const columns = ['id', ...fields.map((f) => (f === 'id' ? 'id (field)' : f))];
  const rows = parsed.map((e) => [e.id, ...fields.map((f) => (e.values.has(f) ? e.values.get(f)! : null))]);
  return { columns, rows, ...(notes.size ? { messages: [...notes] } : {}) };
}
