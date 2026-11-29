// A page of MongoDB documents as the Results grid's columns and cells (decisions M2a, M4). Pure: no library, no
// `vscode`.
import type { Cell } from '../types';
import { shellText, typeName } from './values';

export interface DocumentGrid {
  /** The page's top-level fields: `_id` first, then in the order they first appear. */
  columns: string[];
  /** What the grid shows: every value in mongosh notation; a field the document doesn't have is null (NULL). */
  rows: Cell[][];
  /** What copy and CSV export write: the same, except that strings are their bare text. */
  plain: Cell[][];
  /** Each column's type when every document that has it agrees, else "Mixed", for the detail pane. */
  types: Record<string, string>;
}

export function documentGrid(docs: Record<string, unknown>[]): DocumentGrid {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    for (const field of Object.keys(doc)) {
      if (seen.has(field)) continue;
      seen.add(field);
      if (field === '_id') columns.unshift(field);
      else columns.push(field);
    }
  }
  const types: Record<string, string> = {};
  for (const c of columns) {
    const names = new Set(docs.filter((d) => Object.prototype.hasOwnProperty.call(d, c)).map((d) => typeName(d[c])));
    types[c] = names.size === 1 ? [...names][0] : 'Mixed';
  }
  const has = (doc: Record<string, unknown>, field: string) => Object.prototype.hasOwnProperty.call(doc, field);
  return {
    columns,
    rows: docs.map((d) => columns.map((c) => (has(d, c) ? shellText(d[c]) : null))),
    plain: docs.map((d) => columns.map((c) => (!has(d, c) ? null : typeof d[c] === 'string' ? (d[c] as string) : shellText(d[c])))),
    types,
  };
}
