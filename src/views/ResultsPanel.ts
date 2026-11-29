import * as vscode from 'vscode';
import type { FilterHints, PendingChanges, SortKey, StatementResult } from '../types';

/** Paging and sort state of a table view; absent for query results. */
export interface TableViewState {
  offset: number;
  pageSize: number;
  hasMore: boolean;
  /** The column the user sorted by; undefined means the default order. */
  sort?: SortKey;
  /** True when the default order is the primary key, so pages are stable. */
  orderedByKey: boolean;
  /** The applied filter condition (the WHERE box); undefined when unfiltered. */
  where?: string;
  /** Column names and operators the WHERE box suggests. */
  hints: FilterHints;
  /**
   * Editable: the primary key and the columns that can't be edited. Otherwise why the table is read-only.
   * `documents`: a MongoDB collection, where the grid only deletes (documents are edited in their own tab).
   */
  edit: { key: string[]; readOnly: string[]; documents?: true } | { reason: string };
  /** Column names the user hid (remembered per table). */
  hidden: string[];
  /** Column types by name, for the detail pane. */
  types: Record<string, string>;
  /** Rows matching the filter, after the user clicked Count (as text, so huge counts stay exact). */
  total?: string;
  /** A MongoDB collection: the box is a Filter (mongosh syntax, not SQL) and rows are documents (Open Document). */
  document?: { placeholder: string };
  /**
   * A Redis key's value: one page in Redis's order (no filter, paging, sort or Count). `edit.key` (field / member) is
   * fixed on existing rows and typed in new ones; there is no NULL. `rows`: Add Row and Delete Rows apply (not for
   * strings). `locked`: existing cells (`row:col`) shown as hex or shortened, which can't be written back.
   * `newCells`: what an untouched cell of a new row means, by column (`required`, `empty`, `end`).
   */
  keyView?: { rows: boolean; locked: string[]; newCells: Record<string, string>; note: string };
}

/** Grid actions from VS Code's context menu, carried out by the webview on its selection. */
export type EditCommand = 'setNull' | 'deleteRows' | 'addRow';

/** Messages sent to the webview (src/webview/results.ts). */
export type ResultsMessage =
  /** `waiting`: another DB Deck run on the same connection goes first. */
  | { type: 'loading'; title: string; sql: string; waiting?: boolean }
  | { type: 'results'; title: string; results: StatementResult[]; table?: TableViewState };

/** How copied cells are put on the clipboard. */
export type CopyFormat = 'tsv' | 'tsvHeaders' | 'csv' | 'json';

/** One-off commands to the webview. Unlike ResultsMessage, they're never replayed on reload. */
export type ResultsCommand =
  | { type: 'copyRequest'; format: CopyFormat }
  | { type: 'edit'; command: EditCommand }
  /** Forget pending edits (after a save, or when the user agreed to discard them). */
  | { type: 'clearPending' }
  /**
   * Ask the user to confirm a save, inside the grid. `statements` are for reading only (Review SQL).
   * Apply sends `token` back; the extension runs only the change set it prepared under that token.
   */
  | {
      type: 'confirmSave';
      token: string;
      title: string;
      detail: string;
      statements: string[];
      /** The Review button's label and the note above the statements (MongoDB commands instead of SQL). */
      review?: { label: string; note: string };
    }
  /** The save finished or failed: close the confirmation. */
  | { type: 'closeConfirm' }
  /** Hide the column whose header was right-clicked (VS Code's context menu). */
  | { type: 'hideColumn' }
  /** The table view's state changed without new rows (a count arrived); the grid keeps its selection. */
  | { type: 'tableState'; table: TableViewState }
  /** Open Document from the grid's context menu: the webview answers with the selected row (`openDocument`). */
  | { type: 'documentRequest' };

/** Messages the webview sends back. Treat them as untrusted input. */
export type ResultsRequest =
  | { type: 'ready' }
  | { type: 'page'; offset: number }
  | { type: 'sort'; sort?: SortKey }
  | { type: 'filter'; where: string }
  /** `order`: the row order shown, when query results were sorted in the webview. `columns`: visible columns. */
  | { type: 'export'; index: number; order?: number[]; columns?: number[] }
  /** `rows` and `columns`: original indexes, in display order. */
  | { type: 'copy'; index: number; rows: number[]; columns: number[]; format: CopyFormat }
  /** The table view's hidden columns changed, to remember for this table. */
  | { type: 'hideColumns'; names: string[] }
  /** Count the rows matching the table view's filter. */
  | { type: 'count' }
  /** Put one value on the clipboard exactly as shown in the detail pane (it may be a pending edit). */
  | { type: 'copyValue'; text: string }
  /** How many pending edits the grid holds, so opening something else can ask first. */
  | { type: 'pending'; count: number }
  | { type: 'save'; changes: PendingChanges }
  /** The user clicked Apply or Cancel in the save confirmation (`confirmSave`). */
  | { type: 'applySave'; token: string }
  | { type: 'cancelSave'; token: string }
  /** Cancel the run on screen (Running… or the table view's busy state). The extension cancels only that run. */
  | { type: 'cancel' }
  /** The document of this row (original index) of a MongoDB collection view, for Open Document. */
  | { type: 'openDocument'; row: number }
  /** Insert Document… from a collection view's edit bar. */
  | { type: 'insertDocument' };

const REQUEST_TYPES = new Set(['page', 'sort', 'filter', 'export', 'copy', 'pending', 'save', 'applySave', 'cancelSave', 'hideColumns', 'count', 'copyValue', 'cancel', 'openDocument', 'insertDocument']);

/** One reusable "Results" editor tab showing the latest run. */
export class ResultsPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private last?: ResultsMessage;
  private runId = 0;
  private readonly requests = new vscode.EventEmitter<Exclude<ResultsRequest, { type: 'ready' }>>();
  private readonly closed = new vscode.EventEmitter<void>();
  /** The save confirmation on screen, shown again when the webview reloads (it reloads whenever it's hidden). */
  private shownConfirm?: Extract<ResultsCommand, { type: 'confirmSave' }>;

  /** Page and sort requests from the table view's controls. */
  readonly onDidRequest = this.requests.event;
  /** The user closed the Results tab (a confirmation on it is gone). */
  readonly onDidClose = this.closed.event;

  constructor(private readonly extensionUri: vscode.Uri) {}

  /** Shows a loading state. Returns a token; results for an older token are ignored. */
  showLoading(title: string, sql: string, column: vscode.ViewColumn): number {
    this.post({ type: 'loading', title, sql }, column);
    return ++this.runId;
  }

  /** Says whether the run on screen is waiting for another one on its connection, if it's still the one on screen. */
  updateLoading(token: number, title: string, sql: string, waiting: boolean): void {
    if (token === this.runId && this.last?.type === 'loading') this.post({ type: 'loading', title, sql, waiting: waiting || undefined });
  }

  /** The token of the latest run (the one whose results the panel will show). */
  currentToken(): number {
    return this.runId;
  }

  /** Starts a run that keeps the current grid on screen (the webview shows its own busy state). */
  startRun(): number {
    return ++this.runId;
  }

  showResults(token: number, title: string, results: StatementResult[], table?: TableViewState): void {
    if (token === this.runId) this.post({ type: 'results', title, results, table });
  }

  /** The results on screen (for export and copy), or undefined while loading or before any run. */
  lastResults(): Extract<ResultsMessage, { type: 'results' }> | undefined {
    return this.last?.type === 'results' ? this.last : undefined;
  }

  /** Asks the webview to send its selected cells back as a `copy` request (from the context menu). */
  requestCopy(format: CopyFormat): void {
    this.command({ type: 'copyRequest', format });
  }

  /** A context-menu edit action (Set to NULL, Delete Rows, Add Row) for the webview's selection. */
  requestEdit(command: EditCommand): void {
    this.command({ type: 'edit', command });
  }

  clearPending(): void {
    this.shownConfirm = undefined;
    this.command({ type: 'clearPending' });
  }

  confirmSave(token: string, title: string, detail: string, statements: string[], review?: { label: string; note: string }): void {
    this.shownConfirm = { type: 'confirmSave', token, title, detail, statements, review };
    this.command(this.shownConfirm);
  }

  closeConfirm(): void {
    this.shownConfirm = undefined;
    this.command({ type: 'closeConfirm' });
  }

  /** Open Document from the grid's context menu: the webview knows which row is selected. */
  requestDocument(): void {
    this.command({ type: 'documentRequest' });
  }

  /** Hide Column from the header's context menu: the webview knows which header was right-clicked. */
  requestHideColumn(): void {
    this.command({ type: 'hideColumn' });
  }

  /**
   * Updates the shown table view's state (a count arrived) without re-sending rows, so the grid keeps its
   * selection. The stored message is updated too, so a reload shows the same.
   */
  updateTable(shown: object, table: TableViewState): void {
    // Only if the same results are still on screen (a page that arrived meanwhile has its own state).
    if (this.last !== shown || this.last.type !== 'results' || !this.last.table) return;
    this.last = { ...this.last, table };
    this.command({ type: 'tableState', table });
  }

  private command(command: ResultsCommand): void {
    if (this.panel) void this.panel.webview.postMessage(command);
  }

  dispose(): void {
    this.panel?.dispose();
    this.requests.dispose();
    this.closed.dispose();
  }

  private post(message: ResultsMessage, column?: vscode.ViewColumn): void {
    this.last = message;
    // New results replace the grid the confirmation belonged to (the webview drops it too).
    this.shownConfirm = undefined;
    const panel = this.ensurePanel(column ?? vscode.ViewColumn.Beside);
    panel.title = message.title;
    void panel.webview.postMessage(message);
  }

  private ensurePanel(column: vscode.ViewColumn): vscode.WebviewPanel {
    if (this.panel) {
      if (!this.panel.visible) this.panel.reveal(undefined, true);
      return this.panel;
    }
    const distUri = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(
      'dbDeck.results',
      'Results',
      { viewColumn: column, preserveFocus: true },
      { enableScripts: true, localResourceRoots: [distUri] },
    );
    const webview = panel.webview;
    const script = webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'results.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'results.css'));
    // No inline code is allowed; all values are inserted with textContent in results.ts.
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <script src="${script}" defer></script>
</head>
<body><main id="root"></main></body>
</html>`;
    webview.onDidReceiveMessage((msg: Partial<ResultsRequest> | undefined) => {
      // The webview asks for data once its script loads, including after being hidden and shown again.
      if (msg?.type === 'ready') {
        if (this.last) void webview.postMessage(this.last);
        if (this.shownConfirm) void webview.postMessage(this.shownConfirm);
      } else if (typeof msg?.type === 'string' && REQUEST_TYPES.has(msg.type)) {
        if (msg.type === 'applySave' || msg.type === 'cancelSave') this.shownConfirm = undefined;
        this.requests.fire(msg as Exclude<ResultsRequest, { type: 'ready' }>);
      }
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.shownConfirm = undefined;
      this.closed.fire();
    });
    this.panel = panel;
    return panel;
  }
}
