// A MongoDB collection in the Results grid (phase 2, decisions M2a–M5): 100 documents a page, a Filter box in
// mongosh syntax, sort by a top-level field (then _id), Count, Cancel and the timeout, and Open Document. Edits
// (phase 3a, P2–P6): document tabs (Open Document, Insert Document…) and the grid's Delete Rows, all written only
// after Apply in the grid's confirmation, each document matched exactly as it was read.
// QueryController owns it and hands it the panel's requests while a collection is on screen.
import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { CANCELLED, errorMessage } from '../drivers/common';
import type { Cell, DocumentDriver, FilterHints, RunOptions, SortKey, StatementResult } from '../types';
import type { ResultsPanel, ResultsRequest, TableViewState } from '../views/ResultsPanel';
import { describeDocumentChanges, DocumentConflict, InvalidDocumentChanges, pendingDeletes, reviewCommands, type DocumentChange } from './changes';
import { DocumentTabs, type DocumentTab, type SavedDocument } from './documentTabs';
import { documentGrid } from './grid';
import { shellText } from './values';

/** Documents per page (the same as table views). */
const PAGE_SIZE = 100;
/** Hidden columns per collection, in the same workspaceState entry as tables (keys don't collide: `mongo:` prefix). */
const HIDDEN_COLUMNS_KEY = 'dbDeck.hiddenColumns';
const MAX_FILTER_LENGTH = 10_000;
const REVIEW = {
  label: 'Commands',
  note: 'For review only. DB Deck runs these only if each document is still exactly as it was read. Running this text yourself skips that check.',
};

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

/** Changes waiting for Apply in the grid's confirmation; one at a time. */
interface PreparedSave {
  token: string;
  view: CollectionView;
  /** The page it was prepared on: if other results replace it, the save is void. */
  shown: object;
  changes: DocumentChange[];
  summary: string;
  /** A document tab's save waits for the outcome; the grid's deletes don't. */
  settle?: (outcome: unknown[] | Error) => void;
}

type InTurn = <T>(
  info: { token: number; connectionId: string; label: string; sql: string },
  work: (options: RunOptions) => Promise<T>,
  showWaiting?: (waiting: boolean) => void,
) => Promise<T | undefined>;

export class CollectionViews implements vscode.Disposable {
  private view?: CollectionView;
  private readonly tabs: DocumentTabs;
  private prepared?: PreparedSave;
  private saving = false;
  private readonly panelClosed: vscode.Disposable;
  /** Field names and types of the last page read per collection, for the query editor's suggestions. */
  private readonly fields = new Map<string, { name: string; type: string }[]>();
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
    /** Pending edits the grid holds (its Delete Rows). */
    private readonly pendingCount: () => number,
  ) {
    this.tabs = new DocumentTabs((tab, text) => this.saveTab(tab, text));
    this.panelClosed = panel.onDidClose(() => this.dropPrepared('the Results panel was closed'));
  }

  get active(): boolean {
    return !!this.view;
  }

  /** Another view (a query, a table) took the panel. */
  close(): void {
    this.view = undefined;
    this.dropPrepared('the Results panel shows something else now');
  }

  async open(connectionId: string, database: string, collection: string, isView: boolean, system: boolean, column = vscode.ViewColumn.Active): Promise<void> {
    if (!(await this.takePanel())) return;
    this.dropPrepared('another collection was opened');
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
    await this.showPage(this.view, true, column);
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
      case 'save':
        void this.prepareDeletes(view, request.changes);
        return;
      case 'applySave':
        void this.apply(request.token);
        return;
      case 'cancelSave':
        if (request.token === this.prepared?.token) this.dropPrepared('you cancelled in the Results panel');
        return;
      case 'insertDocument':
        void this.insertDocument();
        return;
      default:
        break;
    }
    // Anything that loads another page voids a confirmation on screen.
    if (request.type === 'page' || request.type === 'filter' || request.type === 'sort') this.dropPrepared('the Results panel loaded another page');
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

  /** Fields of the last page DB Deck read of a collection (never queried for this). */
  fieldsOf(connectionId: string, database: string, collection: string): { name: string; type: string }[] {
    return this.fields.get(hiddenKey(connectionId, database, collection)) ?? [];
  }

  /** Insert Document…: from a collection in the tree, or the collection on screen. */
  async insertDocument(target?: { connectionId: string; database: string; collection: string; isView: boolean; system: boolean }): Promise<void> {
    const t = target ?? this.view;
    if (!t) return;
    const reason = this.editReason(t);
    if (reason) {
      void vscode.window.showErrorMessage(`Can’t insert into ${t.database}.${t.collection}: ${reason}`);
      return;
    }
    const text = `// Insert into ${t.database}.${t.collection}. Save (Ctrl+S) asks for confirmation in the Results panel; _id is made for you if you leave it out.\n{\n  \n}\n`;
    await this.tabs.open({ connectionId: t.connectionId, database: t.database, collection: t.collection, mode: 'insert', text }, 'new document');
  }

  dispose(): void {
    this.dropPrepared('DB Deck is closing');
    this.panelClosed.dispose();
    this.tabs.dispose();
  }

  /** Why documents of this collection can't be changed, or undefined when they can (decision P6). */
  private editReason(t: { connectionId: string; isView: boolean; system: boolean }): string | undefined {
    if (this.manager.get(t.connectionId)?.readOnly) return 'This connection is read-only.';
    if (t.isView) return 'Views can’t be edited.';
    if (t.system) return 'System collections can’t be edited in DB Deck.';
    return undefined;
  }

  private async showPage(view: CollectionView, firstLoad: boolean, column = vscode.ViewColumn.Active): Promise<void> {
    const text = queryText(view);
    let driver: DocumentDriver;
    try {
      driver = await this.manager.getDocumentDriver(view.connectionId);
    } catch (err) {
      if (firstLoad) void vscode.window.showErrorMessage(`DB Deck: ${errorMessage(err)}`);
      else this.panel.showResults(this.panel.startRun(), view.label, [failed(text, err)], this.state(view, false));
      return;
    }
    const token = firstLoad ? this.panel.showLoading(view.label, text, column) : this.panel.startRun();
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
        const key = hiddenKey(view.connectionId, view.database, view.collection);
        this.fields.delete(key);
        this.fields.set(key, grid.columns.map((name) => ({ name, type: grid.types[name] ?? '' })));
        // The newest 50 collections only.
        if (this.fields.size > 50) this.fields.delete(this.fields.keys().next().value!);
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
      edit: ((reason) => (reason ? { reason } : { key: ['_id'], readOnly: [], documents: true as const }))(this.editReason(view)),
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

  /** The whole document in mongosh notation (M5), in a tab that saves through the confirmation when it's editable. */
  private async openDocument(view: CollectionView, row: unknown): Promise<void> {
    if (!Number.isSafeInteger(row) || (row as number) < 0 || (row as number) >= view.docs.length) return;
    const doc = view.docs[row as number];
    let reason = this.editReason(view);
    if (!reason) {
      try {
        reason = (await this.manager.getDocumentDriver(view.connectionId)).editProblem(doc);
      } catch (err) {
        reason = errorMessage(err);
      }
    }
    const name = doc._id === undefined ? `document ${(row as number) + 1}` : shellText(doc._id);
    await this.tabs.open(
      {
        connectionId: view.connectionId,
        database: view.database,
        collection: view.collection,
        mode: reason ? 'read' : 'edit',
        original: doc,
        text: documentText(view.database, view.collection, doc, reason),
      },
      name,
    );
  }

  /**
   * A document tab's Save: parse, bring its collection into the panel, confirm there, write. Throws when nothing was
   * saved (VS Code shows the message and the tab keeps the text).
   */
  private async saveTab(tab: DocumentTab, text: string): Promise<SavedDocument | undefined> {
    const where = `${tab.database}.${tab.collection}`;
    const reason = this.editReason({ connectionId: tab.connectionId, isView: false, system: false });
    if (reason) throw new Error(`Not saved: ${reason}`);
    const driver = await this.manager.getDocumentDriver(tab.connectionId);
    let doc: unknown;
    try {
      doc = driver.documentFromText(text, tab.mode === 'edit' ? tab.original : undefined);
    } catch (err) {
      throw new Error(`Not saved: ${errorMessage(err)}`);
    }
    if (tab.mode === 'edit' && driver.sameDocument(doc, tab.original)) return undefined;
    const display = withoutComments(text);
    const change: DocumentChange =
      tab.mode === 'edit' ? { kind: 'replace', original: tab.original!, replacement: doc, display } : { kind: 'insert', document: doc, display };

    // Beside the document tab, if the Results panel has to be opened again.
    if (!this.showing(tab)) await this.open(tab.connectionId, tab.database, tab.collection, false, false, vscode.ViewColumn.Beside);
    const view = this.view;
    const shown = this.panel.lastResults();
    if (!view || !this.showing(tab) || !shown?.table || shown.results[0]?.error) {
      throw new Error(`Not saved: ${where} couldn’t be shown in the Results panel to confirm the change.`);
    }
    if (this.pendingCount() > 0) throw new Error('Not saved: save or discard the deletes waiting in the Results panel first.');

    const ids = await new Promise<unknown[]>((resolve, reject) => {
      void this.confirm(view, shown, [change], (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))).catch(reject);
    });
    const id = change.kind === 'replace' ? change.original._id : ids[0];
    const stored = await driver.findById(tab.database, tab.collection, id).catch(() => undefined);
    return stored && { original: stored, text: documentText(tab.database, tab.collection, stored, undefined) };
  }

  /** Save in the grid: its pending Delete Rows. */
  private async prepareDeletes(view: CollectionView, input: unknown): Promise<void> {
    if (this.saving) return;
    const shown = this.panel.lastResults();
    if (!shown?.table || shown.results[0]?.error || this.view !== view) return;
    const reason = this.editReason(view);
    if (reason) {
      void vscode.window.showErrorMessage(reason);
      return;
    }
    let rows: number[];
    try {
      rows = pendingDeletes(input, view.docs.length);
    } catch (err) {
      void vscode.window.showErrorMessage(err instanceof InvalidDocumentChanges ? err.message : errorMessage(err));
      return;
    }
    if (!rows.length) {
      void vscode.window.showInformationMessage('There are no changes to save.');
      return;
    }
    let driver: DocumentDriver;
    try {
      driver = await this.manager.getDocumentDriver(view.connectionId);
    } catch (err) {
      void vscode.window.showErrorMessage(`DB Deck: ${errorMessage(err)}`);
      return;
    }
    for (const row of rows) {
      const problem = driver.editProblem(view.docs[row]);
      if (problem) {
        void vscode.window.showErrorMessage(`Row ${view.offset + row + 1} can’t be deleted in DB Deck. ${problem}`);
        return;
      }
    }
    await this.confirm(view, shown, rows.map((row) => ({ kind: 'delete', original: view.docs[row] })));
  }

  /** Shows the grid's confirmation for these changes; `settle` hears the outcome (a document tab waits for it). */
  private async confirm(view: CollectionView, shown: object, changes: DocumentChange[], settle?: PreparedSave['settle']): Promise<void> {
    this.dropPrepared('another save was started');
    const driver = await this.manager.getDocumentDriver(view.connectionId);
    const transaction = changes.length > 1 && (await driver.supportsTransactions());
    if (this.panel.lastResults() !== shown || this.view !== view) {
      settle?.(new Error('Not saved: the Results panel moved on before the confirmation could be shown.'));
      return;
    }
    const summary = describeDocumentChanges(changes);
    const token = randomUUID();
    this.prepared = { token, view, shown, changes, summary, settle };
    const detail =
      changes.length === 1
        ? 'If the document was changed or deleted since it was read, nothing is saved.'
        : transaction
          ? 'All changes run in one transaction. If any document was changed or deleted since it was read, nothing is saved.'
          : 'This server has no transactions: changes run one by one and stop at the first document that was changed or deleted since it was read; the ones before it stay saved.';
    this.panel.confirmSave(token, `Apply ${summary} to ${view.database}.${view.collection}?`, detail, reviewCommands(view.collection, changes), REVIEW);
  }

  private async apply(token: unknown): Promise<void> {
    const prepared = this.prepared;
    if (this.saving || !prepared || typeof token !== 'string' || token !== prepared.token) return;
    // One Apply per confirmation.
    this.prepared = undefined;
    const { view } = prepared;
    const where = `${view.database}.${view.collection}`;
    if (this.panel.lastResults() !== prepared.shown || this.view !== view) {
      this.panel.closeConfirm();
      prepared.settle?.(new Error('Not saved: the Results panel moved on.'));
      return;
    }
    // The connection may have been made read-only since the confirmation was shown.
    const reason = this.editReason(view);
    if (reason) {
      this.panel.closeConfirm();
      prepared.settle?.(new Error(`Not saved: ${reason}`));
      if (!prepared.settle) void vscode.window.showErrorMessage(reason);
      return;
    }
    this.saving = true;
    try {
      const ids = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Saving changes to ${where}…` }, async () =>
        (await this.manager.getDocumentDriver(view.connectionId)).applyDocumentChanges(view.database, view.collection, prepared.changes),
      );
      if (!prepared.settle) this.panel.clearPending();
      view.total = undefined;
      prepared.settle?.(ids);
      void this.showPage(view, false);
      void vscode.window.showInformationMessage(`Saved ${prepared.summary} to ${where}.`);
    } catch (err) {
      this.panel.closeConfirm();
      if (prepared.settle) {
        prepared.settle(new Error(`Not saved: ${errorMessage(err)}`));
      } else if (err instanceof DocumentConflict) {
        // Pending deletes stay, so the user can decide: reload (losing them) or keep them and discard later.
        const reload = await vscode.window.showErrorMessage(err.message, 'Discard Changes and Reload');
        if (reload && this.view === view) {
          this.panel.clearPending();
          void this.showPage(view, false);
        }
      } else {
        void vscode.window.showErrorMessage(`Save failed: ${errorMessage(err)}`);
      }
    } finally {
      this.saving = false;
    }
  }

  /** Forgets the confirmation on screen; a document tab waiting for it hears why nothing was saved. */
  private dropPrepared(why: string): void {
    const prepared = this.prepared;
    if (!prepared) return;
    this.prepared = undefined;
    prepared.settle?.(new Error(`Not saved: ${why}.`));
  }

  /** Whether the tab's collection is the one on screen. */
  private showing(tab: DocumentTab): boolean {
    const v = this.view;
    return !!v && v.connectionId === tab.connectionId && v.database === tab.database && v.collection === tab.collection;
  }
}

/** A document tab's text: a comment saying what Save does (or why it can't), then the document (M2a notation). */
function documentText(database: string, collection: string, doc: Record<string, unknown>, readOnlyReason: string | undefined): string {
  const head = readOnlyReason
    ? `// ${database}.${collection}: read-only in DB Deck. ${readOnlyReason}`
    : `// ${database}.${collection}. Save (Ctrl+S) asks for confirmation in the Results panel before anything is written.`;
  return `${head}\n${shellText(doc, 2)}\n`;
}

/** The typed document without its leading comment lines, for Review. */
function withoutComments(text: string): string {
  return text.replace(/^(\s*\/\/[^\n]*\n)+/, '').trim();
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
