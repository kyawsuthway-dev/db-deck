// A Redis key's value in the Results panel (phase 4, decisions R5–R6): read-only, the first 10,000 elements, with
// a header line saying the type, size, TTL and memory. Copy, export and the detail pane work as for query results.
import type { ConnectionManager } from '../connectionManager';
import type { QueryController } from '../query/runQuery';
import type { KeyNode } from '../tree/keyTree';
import type { KeyContent, StatementResult } from '../types';
import { ttlText } from './keyGroups';

/** The command a key's view stands for, shown as the result's header (what you'd type to read it). */
const READ_COMMAND: Record<string, string> = {
  string: 'GET',
  hash: 'HSCAN',
  set: 'SSCAN',
  list: 'LRANGE',
  zset: 'ZRANGE',
  stream: 'XRANGE',
  'ReJSON-RL': 'JSON.GET',
};

export class KeyViews {
  constructor(
    private readonly manager: ConnectionManager,
    private readonly queries: QueryController,
  ) {}

  async show(node: KeyNode): Promise<void> {
    const { connectionId, database, entry } = node;
    const connection = this.manager.get(connectionId)?.name ?? '';
    const title = `${entry.name} · db${database} · ${connection}`;
    const text = `${READ_COMMAND[entry.type] ?? 'TYPE'} ${quoted(entry.name)}`;
    await this.queries.showReadResult(connectionId, title, text, async () => {
      const started = Date.now();
      const content = await (await this.manager.getKeyValueDriver(connectionId)).readKey(database, entry.key);
      const result: StatementResult = {
        sql: text,
        columns: content.columns,
        rows: content.rows,
        truncated: content.truncated,
        messages: [header(content), ...(content.messages ?? [])],
        durationMs: Date.now() - started,
      };
      return [result];
    });
  }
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

/** A key name as redis-cli would need it typed. */
function quoted(name: string): string {
  return /^[^\s"'\\]+$/.test(name) ? name : `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}
