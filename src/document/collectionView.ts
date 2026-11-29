// A MongoDB collection in the Results grid (phase 2, decisions M2a–M5): 100 documents a page, a Filter box in
// mongosh syntax, sort by a top-level field (then _id), Count, Cancel and the timeout, and Open Document. Read-only.
// QueryController owns it and hands it the panel's requests while a collection is on screen.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { CANCELLED, errorMessage } from '../drivers/common';
import type { Cell, DocumentDriver, FilterHints, RunOptions, SortKey, StatementResult } from '../types';
import type { ResultsPanel, ResultsRequest, TableViewState } from '../views/ResultsPanel';
import { documentGrid } from './grid';
import { shellText } from './values';

/** Documents per page (the same as table views). */
const PAGE_SIZE = 100;
/** Hidden columns per collection, in the same workspaceState entry as tables (keys don't collide: `mongo:` prefix). */
const HIDDEN_COLUMNS_KEY = 'dbDeck.hiddenColumns';
const MAX_FILTER_LENGTH = 10_000;
/** Open Document tabs whose text is kept. */
const MAX_OPEN_DOCUMENTS = 50;
/** The read-only document tabs (Open Document). */
export const DOCUMENT_SCHEME = 'dbdeck-document';

/** Query operators the Filter box suggests (instead of SQL's AND / OR / NOT). */
const MONGO_OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$regex', '$and', '$or', '$nor', '$not', '$elemMatch', '$size', '$all', '$expr', '$mod'];

interface CollectionView {
  connectionId: string;
  database: string;
  collection: string;
  isView: boolean;
  system: boolean;
  label: string;
  offset: number;
  sort?: SortKey;
  /** The Filter box's text, as typed. */
  filter?: string;
  hidden: string[];
  total?: string;
  /** The page on screen, for Open Document, copy and export. */
  docs: Record<string, unknown>[];
  plain: Cell[][];
  columns: string[];
}

/** What export and copy need of the collection on screen. */
export interface CollectionSource {
  connectionId: string;
  database: string;
  collection: string;
  label: string;
  filter?: string;
  sort?: SortKey;
  docs: Record<string, unknown>[];
  /** Cells for copy and CSV: strings bare (decision M2a). */
  plain: Cell[][];
  columns: string[];
}

type InTurn = <T>(
  info: { token: number; connectionId: string; label: string; sql: string },
  work: (options: RunOptions) => Promise<T>,
  showWaiting?: (waiting: boolean) => void,
) => Promise<T | undefined>;

export class CollectionViews implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private view?: CollectionView;
  private readonly documents = new Map<string, string>();
  private opened = 0;
  private readonly registration: vscode.Disposable;
  /** Column types of the page on screen, for the detail pane. */
  private types: Record<string, string> = {};

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: ConnectionManager,
    private readonly panel: ResultsPanel,
    /** QueryController's turns: one run at a time per connection, with Cancel and the timeout. */
    private readonly inTurn: InTurn,
    /** Asks to discard pending table edits and clears the table view, before a collection takes the panel. */
    private readonly takePanel: () => Promise<boolean>,
  ) {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(DOCUMENT_SCHEME, this);
  }

  get active(): boolean {
    return !!this.view;
  }

  /** Another view (a query, a table) took the panel. */
  close(): void {
    this.view = undefined;
  }

  async open(connectionId: string, database: string, collection: string, isView: boolean, system: boolean): Promise<void> {
    if (!(await this.takePanel())) return;
    const name = this.manager.get(connectionId)?.name ?? '';
    this.view = {
      connectionId,
      database,
      collection,
      isView,
      system,
      label: `${database}.${collection} · ${name}`,
      offset: 0,
      hidden: hiddenFrom(this.context.workspaceState.get<Record<string, unknown>>(HIDDEN_COLUMNS_KEY, {})[hiddenKey(connectionId, database, collection)]),
      docs: [],
      plain: [],
      columns: [],
    };
    await this.showPage(this.view, true);
  }

  source(): CollectionSource | undefined {
    const v = this.view;
    return v && { connectionId: v.connectionId, database: v.database, collection: v.collection, label: v.label, filter: v.filter, sort: v.sort, docs: v.docs, plain: v.plain, columns: v.columns };
  }

  /** Requests from the panel while a collection is on screen; anything not for a collection is ignored. */
  handle(request: Exclude<ResultsRequest, { type: 'ready' }>): void {
    const view = this.view;
    if (!view) return;
    switch (request.type) {
      case 'page':
        if (!Number.isSafeInteger(request.offset) || request.offset < 0) return;
        view.offset = request.offset;
        break;
      case 'filter':
        if (typeof request.where !== 'string' || request.where.length > MAX_FILTER_LENGTH) return;
        // Parsed by DB Deck (shellSyntax.ts), never run as JavaScript (decision M3).
        view.filter = request.where.trim() || undefined;
        view.offset = 0;
        view.total = undefined;
        break;
      case 'sort': {
        const sort = request.sort;
        if (sort && (!view.columns.includes(sort.column) || (sort.direction !== 'asc' && sort.direction !== 'desc'))) return;
        view.sort = sort && { column: sort.column, direction: sort.direction };
        view.offset = 0;
        break;
      }
      case 'count':
        void this.count(view);
        return;
      case 'hideColumns':
        void this.rememberHidden(view, request.names);
        return;
      case 'openDocument':
        void this.openDocument(view, request.row);
        return;
      default:
        return;
    }
    void this.showPage(view, false);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.documents.get(uri.toString()) ?? '// This document is no longer open in DB Deck.';
  }

  dispose(): void {
    this.registration.dispose();
  }

  private async showPage(view: CollectionView, firstLoad: boolean): Promise<void> {
    const text = queryText(view);
    let driver: DocumentDriver;
    try {
      driver = await this.manager.getDocumentDriver(view.connectionId);
    } catch (err) {
      if (firstLoad) void vscode.window.showErrorMessage(`DB Deck: ${errorMessage(err)}`);
      else this.panel.showResults(this.panel.startRun(), view.label, [failed(text, err)], this.state(view, false));
      return;
    }
    const token = firstLoad ? this.panel.showLoading(view.label, text, vscode.ViewColumn.Active) : this.panel.startRun();
    const started = Date.now();
    let result: StatementResult;
    let hasMore = false;
    try {
      const docs = await this.inTurn(
        { token, connectionId: view.connectionId, label: view.label, sql: text },
        (options) => driver.find(view.database, view.collection, { filter: view.filter, sort: view.sort, skip: view.offset, limit: PAGE_SIZE + 1 }, options),
        firstLoad ? (waiting) => this.panel.updateLoading(token, view.label, text, waiting) : undefined,
      );
      if (!docs) {
        result = failed(text, new Error(CANCELLED));
      } else {
        hasMore = docs.length > PAGE_SIZE;
        const page = docs.slice(0, PAGE_SIZE);
        const grid = documentGrid(page);
        // A page of a collection that's no longer on screen doesn't replace the current one's state.
        if (this.view === view) {
          view.docs = page;
          view.plain = grid.plain;
          view.columns = grid.columns;
          this.types = grid.types;
        }
        result = { sql: text, columns: grid.columns, rows: grid.rows, durationMs: Date.now() - started };
      }
    } catch (err) {
      result = failed(text, err);
    }
    this.panel.showResults(token, view.label, [result], this.state(view, hasMore));
  }

  private state(view: CollectionView, hasMore: boolean): TableViewState {
    const hints: FilterHints = {
      columns: view.columns.map((c) => ({ name: c, type: this.types[c] ?? '', insert: /^[A-Za-z_$][\w$]*$/.test(c) ? c : shellText(c) })),
      operators: [],
      keywords: MONGO_OPERATORS,
    };
    return {
      offset: view.offset,
      pageSize: PAGE_SIZE,
      hasMore,
      sort: view.sort,
      // Pages are ordered by _id (decision M4), so they're stable like a table's primary-key order.
      orderedByKey: true,
      where: view.filter,
      hints,
      edit: { reason: view.isView ? 'Views can’t be edited.' : 'Editing MongoDB documents isn’t available yet.' },
      hidden: view.hidden.filter((h) => view.columns.includes(h)),
      types: this.types,
      total: view.total,
      document: { placeholder: "{ status: 'paid', total: { $gt: 100 } }" },
    };
  }

  private async count(view: CollectionView): Promise<void> {
    const shown = this.panel.lastResults();
    if (!shown?.table) return;
    try {
      const driver = await this.manager.getDocumentDriver(view.connectionId);
      view.total = await driver.count(view.database, view.collection, view.filter);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn’t count the documents: ${errorMessage(err)}`);
    }
    // Sent even after an error, so the webview leaves its "Counting…" state.
    if (this.view === view) this.panel.updateTable(shown, this.state(view, shown.table.hasMore));
  }

  private async rememberHidden(view: CollectionView, names: unknown): Promise<void> {
    if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && view.columns.includes(n))) return;
    view.hidden = [...new Set(names as string[])];
    const all = this.context.workspaceState.get<Record<string, string[]>>(HIDDEN_COLUMNS_KEY, {});
    const key = hiddenKey(view.connectionId, view.database, view.collection);
    const next = { ...all };
    if (view.hidden.length) next[key] = view.hidden;
    else delete next[key];
    await this.context.workspaceState.update(HIDDEN_COLUMNS_KEY, next);
  }

  /** The whole document, read-only, in mongosh notation (decision M5); phase 3 makes it editable. */
  private async openDocument(view: CollectionView, row: unknown): Promise<void> {
    if (!Number.isSafeInteger(row) || (row as number) < 0 || (row as number) >= view.docs.length) return;
    const doc = view.docs[row as number];
    const id = doc._id === undefined ? `document ${(row as number) + 1}` : shellText(doc._id).replace(/[^\w.-]+/g, '_');
    const uri = vscode.Uri.from({ scheme: DOCUMENT_SCHEME, path: `/${view.database}.${view.collection}/${id}.js`, query: String(++this.opened) });
    this.documents.set(uri.toString(), `// ${view.database}.${view.collection} — read-only (DB Deck)\n${shellText(doc, 2)}\n`);
    // Keep the newest tabs' text only; an older tab reopened says it's gone (provideTextDocumentContent).
    while (this.documents.size > MAX_OPEN_DOCUMENTS) this.documents.delete(this.documents.keys().next().value!);
    const editor = await vscode.window.showTextDocument(uri, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    await vscode.languages.setTextDocumentLanguage(editor.document, 'javascript');
  }
}

/** The query as mongosh would write it, for the loading view and the result header. */
function queryText(view: CollectionView): string {
  const sort = view.sort ? `{ ${shellKey(view.sort.column)}: ${view.sort.direction === 'desc' ? -1 : 1}${view.sort.column === '_id' ? '' : ', _id: 1'} }` : '{ _id: 1 }';
  return `db.getCollection(${shellText(view.collection)}).find(${view.filter ?? '{}'}).sort(${sort}).skip(${view.offset}).limit(${PAGE_SIZE})`;
}

function shellKey(k: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(k) ? k : shellText(k);
}

function failed(sql: string, err: unknown): StatementResult {
  return { sql, columns: [], rows: [], durationMs: 0, error: errorMessage(err) };
}

/** Remembered hidden columns, if they're what DB Deck stored (workspaceState can hold anything). */
function hiddenFrom(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string') : [];
}

function hiddenKey(connectionId: string, database: string, collection: string): string {
  return `mongo:${connectionId}\u0000${database}\u0000${collection}`;
}
