// A Redis key view's pending grid edits → KeyChanges (phase 5, decisions K2–K4), and the commands that write them.
// Pure (no vscode, no I/O). The webview is untrusted: it only says which cells and what new text; originals and
// their exact bytes come from the extension's own copy of the key (`KeyContent.raw`).
import type { KeyChange, KeyContent } from '../types';

/** Most changes accepted in one save. */
export const MAX_KEY_CHANGES = 1_000;
/** Longest value accepted for one cell (characters), as for table edits. */
const MAX_VALUE_LENGTH = 10_000_000;

/** Types the key view edits, with what each column is. */
interface TypeShape {
  /** Column of the element's name (field / member), fixed on existing rows; undefined for strings and lists. */
  key?: number;
  /** Column whose existing cells can be edited. */
  value?: number;
  /** Add Row and Delete Rows apply (every type but string). */
  rows: boolean;
  /** What a row is called, for messages and the summary. */
  noun: string;
}

const SHAPES: Record<string, TypeShape> = {
  string: { value: 0, rows: false, noun: 'value' },
  hash: { key: 0, value: 1, rows: true, noun: 'field' },
  list: { value: 1, rows: true, noun: 'element' },
  set: { key: 0, rows: true, noun: 'member' },
  zset: { key: 0, value: 1, rows: true, noun: 'member' },
};

/** Thrown for a change set the extension won't apply; the message is shown to the user. */
export class InvalidKeyChanges extends Error {}

/** The key changed since it was read; nothing was written. */
export class KeyConflict extends Error {}

/** Whether DB Deck edits values of this type (streams and RedisJSON stay read-only, decision K5). */
export function editableType(type: string): boolean {
  return type in SHAPES;
}

/** Why a key of this type can't be edited in the grid, for the edit bar. */
export function readOnlyReason(type: string): string {
  if (type === 'stream') return 'Streams are read-only in DB Deck: use XADD / XDEL in the command editor.';
  if (type === 'ReJSON-RL') return 'RedisJSON values are read-only in DB Deck: use JSON.SET in the command editor.';
  if (type === 'none') return 'This key doesn’t exist any more.';
  return `DB Deck doesn’t edit ${type} values.`;
}

/** What the grid needs to edit a key of this type (`TableViewState.edit` and `keyView`). */
export function editLayout(content: KeyContent): { key: string[]; readOnly: string[]; rows: boolean; locked: string[]; newCells: Record<string, string>; note: string } {
  const shape = SHAPES[content.type];
  const columns = content.columns;
  const readOnly = columns.filter((_, i) => i !== shape.value && i !== shape.key);
  const newCells: Record<string, string> = {};
  if (shape.key !== undefined) newCells[columns[shape.key]] = 'required';
  if (shape.value !== undefined) newCells[columns[shape.value]] = content.type === 'zset' ? 'required' : 'empty';
  if (content.type === 'list') newCells.index = 'end';
  const note =
    content.type === 'string'
      ? 'Double-click the value to edit it (its TTL is kept). Saved only when you click Save.'
      : content.type === 'set'
        ? 'Add Row adds a member, Delete Rows removes them; a member can’t be renamed. Saved only when you click Save.'
        : content.type === 'list'
          ? 'Double-click a value to edit it; Add Row appends to the end. Saved only when you click Save.'
          : `Double-click a ${content.type === 'zset' ? 'score' : 'value'} to edit it; Add Row adds a ${shape.noun}. Saved only when you click Save.`;
  return { key: shape.key === undefined ? [] : [columns[shape.key]], readOnly, rows: shape.rows, locked: lockedCells(content), newCells, note };
}

/** Existing cells the grid can't edit (`row:col`): shown as hex (not UTF-8) or shortened, so not written back. */
export function lockedCells(content: KeyContent): string[] {
  const shape = SHAPES[content.type];
  if (shape?.value === undefined) return [];
  const locked: string[] = [];
  content.rows.forEach((_, row) => {
    const raw = content.raw?.[row]?.[shape.value!];
    if (!raw || !isUtf8(raw)) locked.push(`${row}:${shape.value}`);
  });
  return locked;
}

/**
 * The webview's pending edits as KeyChanges, checked against the key as read. Throws InvalidKeyChanges with a
 * message for the user.
 */
export function buildKeyChanges(input: unknown, content: KeyContent): KeyChange[] {
  const shape = SHAPES[content.type];
  if (!shape) throw new InvalidKeyChanges(readOnlyReason(content.type));
  const raw = content.raw;
  if (!raw || raw.length !== content.rows.length) throw new InvalidKeyChanges('This key was read without its exact values. Show it again to edit it.');
  const pending = input as { updates?: unknown; deletes?: unknown; inserts?: unknown } | undefined;
  const updates = arrayOf(pending?.updates);
  const deletes = arrayOf(pending?.deletes);
  const inserts = arrayOf(pending?.inserts);
  if (!shape.rows && (deletes.length || inserts.length)) throw new InvalidKeyChanges('A string has one value: edit it, or delete the key from the tree.');
  const rowCount = content.rows.length;
  const row = (r: unknown): number => {
    if (!Number.isSafeInteger(r) || (r as number) < 0 || (r as number) >= rowCount) throw new InvalidKeyChanges('The changes refer to a row that isn’t on screen.');
    return r as number;
  };
  const label = (r: number) => `Row ${r + 1}`;
  const original = (r: number, col: number, what: string): Uint8Array => {
    const bytes = raw[r]?.[col];
    if (!bytes) throw new InvalidKeyChanges(`${label(r)}: its ${what} is over 1 MB, so DB Deck can’t match it to change the row.`);
    return bytes;
  };
  const scoreOf = (r: number): string => String(content.rows[r][1] ?? '');

  const deleted = new Set(deletes.map(row));
  const changes: KeyChange[] = [];
  for (const r of [...deleted].sort((a, b) => a - b)) {
    switch (content.type) {
      case 'hash':
        changes.push({ kind: 'hdel', field: original(r, 0, 'field name'), original: original(r, 1, 'value') });
        break;
      case 'list':
        changes.push({ kind: 'ldel', index: r, original: original(r, 1, 'value') });
        break;
      case 'set':
        changes.push({ kind: 'srem', member: original(r, 0, 'member') });
        break;
      case 'zset':
        changes.push({ kind: 'zrem', member: original(r, 0, 'member'), original: scoreOf(r) });
        break;
    }
  }

  // The last edit of a cell counts; edits of a deleted row don't matter, and the original text is no change.
  const edited = new Map<number, string>();
  for (const u of updates as { row?: unknown; col?: unknown; value?: unknown }[]) {
    const r = row(u?.row);
    if (shape.value === undefined) throw new InvalidKeyChanges(`${label(r)}: a ${shape.noun} can’t be changed in place; delete it and add a new one.`);
    if (u?.col !== shape.value) throw new InvalidKeyChanges(`${label(r)}: only the ${content.columns[shape.value]} can be edited${shape.key !== undefined ? `; to rename a ${shape.noun}, delete it and add a new one` : ''}.`);
    if (deleted.has(r)) continue;
    edited.set(r, text(u?.value, label(r)));
  }
  for (const [r, value] of [...edited].sort((a, b) => a[0] - b[0])) {
    if (value === content.rows[r][shape.value!]) continue;
    const before = raw[r]?.[shape.value!];
    if (!before || !isUtf8(before)) throw new InvalidKeyChanges(`${label(r)}: the value is shown as hex or shortened, so DB Deck can’t write it back. Use the command editor.`);
    switch (content.type) {
      case 'string':
        changes.push({ kind: 'set', value: utf8(value), original: before });
        break;
      case 'hash':
        changes.push({ kind: 'hset', field: original(r, 0, 'field name'), value: utf8(value), original: before });
        break;
      case 'list':
        changes.push({ kind: 'lset', index: r, value: utf8(value), original: before });
        break;
      case 'zset':
        changes.push({ kind: 'zadd', member: original(r, 0, 'member'), score: score(value, label(r)), original: scoreOf(r) });
        break;
    }
  }

  // New rows: names must be new (not on screen, and not twice). A name deleted in this same save and added again
  // becomes an edit of it (hash, sorted set) or no change (set), so the check matches what's stored.
  const taken = new Set<string>();
  const removedAt = new Map<string, number>();
  if (shape.key !== undefined) {
    content.rows.forEach((_, r) => {
      const name = raw[r]?.[shape.key!];
      if (name && !deleted.has(r)) taken.add(hex(name));
    });
    changes.forEach((c, i) => {
      if (c.kind === 'hdel') removedAt.set(hex(c.field), i);
      if (c.kind === 'srem' || c.kind === 'zrem') removedAt.set(hex(c.member), i);
    });
  }
  const dropped = new Set<number>();
  inserts.forEach((cells, i) => {
    const where = `New row ${i + 1}`;
    const values = new Map<number, string>();
    for (const c of arrayOf(cells) as { col?: unknown; value?: unknown }[]) {
      if (c?.col !== shape.key && c?.col !== shape.value) throw new InvalidKeyChanges(`${where}: that column can’t be set.`);
      values.set(c.col as number, text(c?.value, where));
    }
    const name = shape.key === undefined ? undefined : values.get(shape.key);
    let again: KeyChange | undefined;
    if (shape.key !== undefined) {
      if (name === undefined) throw new InvalidKeyChanges(`${where} needs a ${shape.noun}.`);
      const id = hex(utf8(name));
      if (taken.has(id)) throw new InvalidKeyChanges(`${where}: the ${shape.noun} “${short(name)}” is already in the key. Edit that row instead.`);
      taken.add(id);
      const at = removedAt.get(id);
      if (at !== undefined) {
        dropped.add(at);
        again = changes[at];
      }
    }
    const value = shape.value === undefined ? undefined : values.get(shape.value);
    switch (content.type) {
      case 'hash':
        changes.push({ kind: 'hset', field: utf8(name!), value: utf8(value ?? ''), ...(again?.kind === 'hdel' ? { original: again.original } : {}) });
        break;
      case 'list':
        changes.push({ kind: 'rpush', value: utf8(value ?? '') });
        break;
      case 'set':
        // Removed and added again: the member stays as it is.
        if (!again) changes.push({ kind: 'sadd', member: utf8(name!) });
        break;
      case 'zset':
        if (value === undefined) throw new InvalidKeyChanges(`${where} needs a score.`);
        changes.push({ kind: 'zadd', member: utf8(name!), score: score(value, where), ...(again?.kind === 'zrem' ? { original: again.original } : {}) });
        break;
    }
  });
  if (dropped.size) {
    const kept = changes.filter((_, i) => !dropped.has(i));
    changes.length = 0;
    changes.push(...kept);
  }
  if (changes.length > MAX_KEY_CHANGES) throw new InvalidKeyChanges(`At most ${MAX_KEY_CHANGES.toLocaleString('en-US')} changes can be saved at once.`);
  return changes;
}

/** `2 changed values, 1 new field, 3 deleted fields` */
export function describeKeyChanges(type: string, changes: KeyChange[]): string {
  const noun = SHAPES[type]?.noun ?? 'element';
  let edited = 0;
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    if (c.kind === 'hdel' || c.kind === 'ldel' || c.kind === 'srem' || c.kind === 'zrem') removed++;
    else if (c.kind === 'rpush' || c.kind === 'sadd' || ((c.kind === 'hset' || c.kind === 'zadd') && c.original === undefined)) added++;
    else edited++;
  }
  const n = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;
  return [edited && n(edited, `changed ${type === 'zset' ? 'score' : 'value'}`), added && n(added, `new ${noun}`), removed && n(removed, `deleted ${noun}`)].filter(Boolean).join(', ');
}

/**
 * The commands that write the changes, in order, as arguments (the driver sends exactly these between MULTI and
 * EXEC). A list delete sets the element to `marker` and removes the markers at the end: Redis has no delete by
 * index (decision K4), and LSET keeps the other indexes in place until then.
 */
export function keyCommands(key: Uint8Array, changes: KeyChange[], marker: Uint8Array): Uint8Array[][] {
  const word = (s: string) => utf8(s);
  const first: Uint8Array[][] = [];
  const then: Uint8Array[][] = [];
  let markers = false;
  for (const c of changes) {
    switch (c.kind) {
      case 'set':
        first.push([word('SET'), key, c.value, word('KEEPTTL')]);
        break;
      case 'hset':
        first.push([word('HSET'), key, c.field, c.value]);
        break;
      case 'hdel':
        first.push([word('HDEL'), key, c.field]);
        break;
      case 'lset':
        first.push([word('LSET'), key, word(String(c.index)), c.value]);
        break;
      case 'ldel':
        first.push([word('LSET'), key, word(String(c.index)), marker]);
        markers = true;
        break;
      case 'rpush':
        then.push([word('RPUSH'), key, c.value]);
        break;
      case 'sadd':
        then.push([word('SADD'), key, c.member]);
        break;
      case 'srem':
        first.push([word('SREM'), key, c.member]);
        break;
      case 'zadd':
        then.push([word('ZADD'), key, word(c.score), c.member]);
        break;
      case 'zrem':
        first.push([word('ZREM'), key, c.member]);
        break;
    }
  }
  // Deletes and edits first, so a deleted name can be added again in the same save; the markers last.
  const hashAdds = first.filter((a) => text8(a[0]) === 'HSET');
  const ordered = [...first.filter((a) => text8(a[0]) !== 'HSET'), ...hashAdds, ...then];
  if (markers) ordered.push([word('LREM'), key, word('0'), marker]);
  return ordered;
}

/** The save as redis-cli lines, for Review Commands (reading only). */
export function reviewKeyCommands(key: Uint8Array, changes: KeyChange[]): string[] {
  const marker = utf8('<deleted>');
  return ['WATCH ' + cliArg(key), 'MULTI', ...keyCommands(key, changes, marker).map((args) => args.map(cliArg).join(' ')), 'EXEC'];
}

/** One argument as redis-cli takes it: bare when safe, else quoted with escapes; long values shortened (review only). */
export function cliArg(bytes: Uint8Array): string {
  const MAX = 200;
  const shown = bytes.length > MAX ? bytes.subarray(0, MAX) : bytes;
  const more = bytes.length > MAX ? `…(${bytes.length.toLocaleString('en-US')} bytes)` : '';
  if (isUtf8(shown)) {
    const s = new TextDecoder().decode(shown);
    if (/^[^\s"'\\\u0000-\u001f\u007f]+$/.test(s)) return s + more;
    return `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t').replace(/[\u0000-\u001f\u007f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)}"${more}`;
  }
  let out = '';
  for (const b of shown) out += b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`;
  return `"${out}"${more}`;
}

/** A score as Redis takes it: a number, `inf`, `+inf` or `-inf` (no NaN). */
function score(value: string, where: string): string {
  const s = value.trim();
  if (!/^[+-]?(inf|(\d+\.?\d*|\.\d+)(e[+-]?\d+)?)$/i.test(s)) throw new InvalidKeyChanges(`${where}: “${short(value)}” isn’t a score (a number, inf or -inf).`);
  return s;
}

function text(value: unknown, where: string): string {
  if (value === null) throw new InvalidKeyChanges(`${where}: Redis has no NULL. Type a value (it may be empty).`);
  if (typeof value !== 'string') throw new InvalidKeyChanges(`${where}: not a value.`);
  if (value.length > MAX_VALUE_LENGTH) throw new InvalidKeyChanges(`${where}: the value is too long to save from the grid.`);
  return value;
}

function arrayOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function short(s: string): string {
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

export function isUtf8(bytes: Uint8Array): boolean {
  try {
    UTF8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function text8(b: Uint8Array): string {
  return new TextDecoder().decode(b);
}

function hex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
