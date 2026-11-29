// The Connections tree's key folders (phase 4, decision R4): loaded key names grouped by a separator (`:` unless
// `dbDeck.redis.keySeparator` says otherwise), TTL text, and the key view's header line. Pure, so it's tested in
// plain Node.
import type { KeyContent } from '../types';

export interface KeyLevel {
  /** Folders directly under the prefix: their name and how many loaded keys they hold. */
  folders: { name: string; prefix: string; count: number }[];
  /** Indexes (into the names given) of the keys directly under the prefix. */
  keys: number[];
}

/** What's directly under `prefix` ('' = the database), folders first, both sorted. An empty separator: no folders. */
export function keyLevel(names: string[], prefix: string, separator: string): KeyLevel {
  const folders = new Map<string, number>();
  const keys: number[] = [];
  names.forEach((name, i) => {
    if (!name.startsWith(prefix)) return;
    const rest = name.slice(prefix.length);
    const at = separator ? rest.indexOf(separator) : -1;
    // `a::b` or `:a` would make an empty folder name: those stay keys at this level.
    if (at > 0) folders.set(rest.slice(0, at), (folders.get(rest.slice(0, at)) ?? 0) + 1);
    else keys.push(i);
  });
  return {
    folders: [...folders]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, prefix: prefix + name + separator, count })),
    keys: keys.sort((a, b) => names[a].localeCompare(names[b])),
  };
}

/** A key's time to live as the tree shows it: `TTL 3d 2h`, `TTL 45s`, or '' without one. */
export function ttlText(ttlMs: number): string {
  if (ttlMs < 0) return '';
  const s = Math.ceil(ttlMs / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = d ? [`${d}d`, h ? `${h}h` : ''] : h ? [`${h}h`, m ? `${m}m` : ''] : m ? [`${m}m`, s % 60 ? `${s % 60}s` : ''] : [`${s}s`];
  return `TTL ${parts.filter(Boolean).join(' ')}`;
}

/** `hash · 12,000 fields, first 10,000 shown · TTL 3d 2h · 1.2 MB` */
export function header(c: KeyContent): string {
  const unit: Record<string, string> = { string: 'byte', hash: 'field', set: 'member', zset: 'member', list: 'element', stream: 'entry' };
  const n = c.length;
  const plural = (word: string, k: number) => (k === 1 ? word : word === 'entry' ? 'entries' : `${word}s`);
  const size = n === undefined || !unit[c.type] ? '' : `${n.toLocaleString('en-US')} ${plural(unit[c.type], n)}${c.truncated ? `, first ${c.rows.length.toLocaleString('en-US')} shown` : ''}`;
  return [c.type === 'ReJSON-RL' ? 'JSON (RedisJSON)' : c.type, size, ttlText(c.ttlMs) || (c.ttlMs === -1 ? 'no TTL' : ''), c.memory !== undefined ? `${bytes(c.memory)} in memory` : '']
    .filter(Boolean)
    .join(' · ');
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
