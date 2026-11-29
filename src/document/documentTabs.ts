// The document tabs of Open Document and Insert Document… (MongoDB phase 3a, decisions P2–P3): a file system for
// `dbdeck-document:` URIs, so Save (Ctrl+S, or Save when closing) reaches DB Deck. Saving writes nothing by itself:
// `writeFile` waits for the user's Apply in the Results panel's confirmation, and fails with the reason when they
// cancel or the document changed, so the tab stays dirty with their text.
import * as vscode from 'vscode';

/** The read-only and editable document tabs. */
export const DOCUMENT_SCHEME = 'dbdeck-document';
/** Tabs whose text is kept while they aren't open; an open tab is never dropped. */
const MAX_KEPT = 50;
const GONE = '// This document is no longer open in DB Deck.\n';

export interface DocumentTab {
  connectionId: string;
  database: string;
  collection: string;
  /** `edit` replaces `original`, `insert` adds a new document (then becomes `edit`), `read` can't be saved. */
  mode: 'edit' | 'insert' | 'read';
  original?: Record<string, unknown>;
  text: string;
  mtime: number;
}

/** After a save: the document as now stored, shown in the tab (an insert's tab then edits it). */
export interface SavedDocument {
  original: Record<string, unknown>;
  text: string;
}

/** Writes a tab's text after confirmation; throws (with the message VS Code shows) when nothing was saved. */
export type SaveDocument = (tab: DocumentTab, text: string) => Promise<SavedDocument | undefined>;

export class DocumentTabs implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly tabs = new Map<string, DocumentTab>();
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private readonly registration: vscode.Disposable;
  private opened = 0;

  readonly onDidChangeFile = this.changed.event;

  constructor(private readonly save: SaveDocument) {
    this.registration = vscode.workspace.registerFileSystemProvider(DOCUMENT_SCHEME, this, { isCaseSensitive: true });
  }

  /** Opens a tab beside the Results panel; `name` becomes the file name (the document's _id, or "new document"). */
  async open(tab: Omit<DocumentTab, 'mtime'>, name: string): Promise<void> {
    const uri = vscode.Uri.from({
      scheme: DOCUMENT_SCHEME,
      path: `/${tab.database}.${tab.collection}/${name.replace(/[^\w.-]+/g, '_')}.js`,
      query: String(++this.opened),
    });
    this.tabs.set(uri.toString(), { ...tab, mtime: Date.now() });
    this.forgetClosed();
    // A tab with unsaved text is pinned by VS Code itself, so the preview never replaces work.
    await vscode.window.showTextDocument(uri, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const tab = this.tabs.get(uri.toString());
    return {
      type: vscode.FileType.File,
      ctime: tab?.mtime ?? 0,
      mtime: tab?.mtime ?? 0,
      size: Buffer.byteLength(tab?.text ?? GONE),
      permissions: !tab || tab.mode === 'read' ? vscode.FilePermission.Readonly : undefined,
    };
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return Buffer.from(this.tabs.get(uri.toString())?.text ?? GONE);
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const tab = this.tabs.get(uri.toString());
    if (!tab || tab.mode === 'read') throw vscode.FileSystemError.NoPermissions('This document is read-only in DB Deck.');
    const text = Buffer.from(content).toString('utf8');
    const saved = await this.save(tab, text);
    tab.text = text;
    tab.mtime = Date.now();
    if (!saved) return;
    // Show the document as stored (an insert gains its _id) once VS Code has taken this save as done.
    setTimeout(() => {
      tab.mode = 'edit';
      tab.original = saved.original;
      tab.text = saved.text;
      tab.mtime = Math.max(Date.now(), tab.mtime + 1);
      this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    }, 0);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions('Document tabs can’t hold folders.');
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions('Delete documents from the Results grid (Delete Rows, then Save).');
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions('Document tabs can’t be renamed.');
  }

  dispose(): void {
    this.registration.dispose();
    this.changed.dispose();
  }

  /** Drops the oldest tabs' text beyond MAX_KEPT, never one still open. */
  private forgetClosed(): void {
    if (this.tabs.size <= MAX_KEPT) return;
    const open = new Set(vscode.workspace.textDocuments.map((d) => d.uri.toString()));
    for (const key of this.tabs.keys()) {
      if (this.tabs.size <= MAX_KEPT) return;
      if (!open.has(key)) this.tabs.delete(key);
    }
  }
}
