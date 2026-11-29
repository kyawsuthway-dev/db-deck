// Document edits (MongoDB phase 3a): validating the grid's pending deletes and describing changes for the
// confirmation. Pure (no library, no `vscode`), so it's tested in plain Node. The webview is untrusted: it only
// says which rows; the documents come from the extension's own copy of the page.
import { shellText } from './values';

/** Most changes accepted in one save (as for table edits). */
export const MAX_DOCUMENT_CHANGES = 1_000;

/** A change to one collection, with BSON values the driver made (`DocumentDriver.documentFromText`). */
export type DocumentChange =
  | { kind: 'replace'; original: Record<string, unknown>; replacement: unknown; display: string }
  | { kind: 'delete'; original: Record<string, unknown> }
  | { kind: 'insert'; document: unknown; display: string };

/** Thrown for a change set the extension won't apply; the message is shown to the user. */
export class InvalidDocumentChanges extends Error {}

/**
 * Thrown by `applyDocumentChanges` when a document isn't exactly as it was read (changed or deleted since). With a
 * transaction nothing was saved; without one (a standalone server) `saved` changes before it were.
 */
export class DocumentConflict extends Error {
  constructor(
    readonly index: number,
    readonly saved: number,
    readonly transaction: boolean,
  ) {
    super(
      `Document ${index + 1} was changed or deleted since it was read. ` +
        (transaction || !saved ? 'Nothing was saved.' : `The ${saved} change${saved === 1 ? '' : 's'} before it ${saved === 1 ? 'was' : 'were'} saved; nothing after it.`),
    );
    this.name = 'DocumentConflict';
  }
}

/** The rows of the grid's pending deletes (Save in a collection view); cell edits and new rows aren't accepted. */
export function pendingDeletes(input: unknown, pageLength: number): number[] {
  const pending = input as { updates?: unknown; deletes?: unknown; inserts?: unknown } | undefined;
  const list = (v: unknown) => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new InvalidDocumentChanges('The pending changes are malformed.');
    return v as unknown[];
  };
  if (list(pending?.updates).length || list(pending?.inserts).length) {
    throw new InvalidDocumentChanges('Documents are edited in their own tab (Open Document), not in the grid.');
  }
  const rows = new Set<number>();
  for (const row of list(pending?.deletes)) {
    if (!Number.isSafeInteger(row) || (row as number) < 0 || (row as number) >= pageLength) {
      throw new InvalidDocumentChanges('A pending change refers to a document that isn’t on this page.');
    }
    rows.add(row as number);
  }
  if (rows.size > MAX_DOCUMENT_CHANGES) {
    throw new InvalidDocumentChanges(`That's ${rows.size.toLocaleString()} documents; delete at most ${MAX_DOCUMENT_CHANGES.toLocaleString()} at a time.`);
  }
  return [...rows].sort((a, b) => a - b);
}

/**
 * A field name JavaScript would move to the front of an object (`'0'`, `'12'`). A document read with such a name
 * no longer has its stored field order, so the exact-match check could never find it: it can't be edited or deleted.
 */
export function reorderedField(v: unknown): string | undefined {
  if (Array.isArray(v)) {
    for (const x of v) {
      const found = reorderedField(x);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof v !== 'object' || v === null || v instanceof Date || typeof (v as { _bsontype?: unknown })._bsontype === 'string') return undefined;
  for (const [k, x] of Object.entries(v)) {
    if (/^(0|[1-9]\d*)$/.test(k)) return k;
    const found = reorderedField(x);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** "1 replace, 2 deletes" */
export function describeDocumentChanges(changes: DocumentChange[]): string {
  const part = (kind: DocumentChange['kind'], one: string, many: string) => {
    const n = changes.filter((c) => c.kind === kind).length;
    return n ? `${n} ${n === 1 ? one : many}` : '';
  };
  return [part('replace', 'replaced document', 'replaced documents'), part('insert', 'new document', 'new documents'), part('delete', 'deleted document', 'deleted documents')]
    .filter(Boolean)
    .join(', ');
}

/** The commands as mongosh would write them, for Review only (DB Deck runs them with the exact-match check). */
export function reviewCommands(collection: string, changes: DocumentChange[]): string[] {
  const coll = `db.getCollection(${shellText(collection)})`;
  return changes.map((c) => {
    switch (c.kind) {
      case 'replace':
        return `${coll}.replaceOne({ _id: ${shellText(c.original._id)} }, ${c.display})`;
      case 'delete':
        return `${coll}.deleteOne({ _id: ${shellText(c.original._id)} })`;
      case 'insert':
        return `${coll}.insertOne(${c.display})`;
    }
  });
}
