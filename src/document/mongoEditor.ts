// Language features for MongoDB query editors (phase 3b, decisions P7–P9): a ▶ Run CodeLens per statement and
// suggestions for collections, methods, `$` operators and field names. Only in JavaScript editors DB Deck linked to
// a MongoDB connection, so other JavaScript files never see them. Suggestions never open a connection.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { DB_FAMILY } from '../drivers';
import type { QueryController } from '../query/runQuery';
import type { CollectionViews } from './collectionView';
import {
  COLLECTION_METHODS,
  CURSOR_METHODS,
  DB_FUNCTIONS,
  databaseAt,
  explainable,
  parseStatement,
  SHELL_OPERATORS,
  shellCompletion,
  shellStatementAt,
  splitShellRanges,
} from './shellStatement';

const JAVASCRIPT: vscode.DocumentSelector = { language: 'javascript' };
const MAX_LENSES = 1000;
/** Collection names are asked for again after this long. */
const COLLECTIONS_TTL_MS = 30_000;

export class MongoEditor implements vscode.Disposable {
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  private readonly collections = new Map<string, { at: number; names: string[] }>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly manager: ConnectionManager,
    private readonly queries: QueryController,
    private readonly views: CollectionViews,
  ) {
    this.disposables.push(
      this.lensesChanged,
      vscode.languages.registerCodeLensProvider(JAVASCRIPT, { onDidChangeCodeLenses: this.lensesChanged.event, provideCodeLenses: (doc) => this.lenses(doc) }),
      vscode.languages.registerCompletionItemProvider(JAVASCRIPT, { provideCompletionItems: (doc, pos) => this.complete(doc, pos) }, '.', '$'),
      queries.onDidChangeConnection(() => this.lensesChanged.fire()),
      manager.onDidChange(() => {
        this.collections.clear();
        this.lensesChanged.fire();
      }),
    );
  }

  /** Forgets cached collection names (Refresh). */
  clear(): void {
    this.collections.clear();
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  /** The MongoDB connection a document is linked to, if it is. */
  private connectionOf(doc: vscode.TextDocument): string | undefined {
    const id = this.queries.connectionFor(doc);
    const type = id && this.manager.get(id)?.type;
    return type && DB_FAMILY[type] === 'document' ? id : undefined;
  }

  private lenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.connectionOf(doc)) return [];
    return splitShellRanges(doc.getText())
      .slice(0, MAX_LENSES)
      .flatMap((r) => {
        const at = doc.positionAt(r.start);
        const range = new vscode.Range(at, at);
        const args = [doc.uri.toString(), r.start];
        const lenses = [new vscode.CodeLens(range, { title: '$(play) Run', tooltip: 'Run this statement', command: 'dbDeck.runStatement', arguments: args })];
        if (canExplain(r.text)) {
          lenses.push(new vscode.CodeLens(range, { title: 'Explain', tooltip: 'Show how MongoDB would run this statement (nothing runs)', command: 'dbDeck.explainStatement', arguments: args }));
        }
        return lenses;
      });
  }

  private async complete(doc: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[] | undefined> {
    const connectionId = this.connectionOf(doc);
    if (!connectionId) return undefined;
    const text = doc.getText();
    const offset = doc.offsetAt(position);
    const statement = shellStatementAt(text, offset);
    const before = text.slice(statement && statement.start <= offset ? statement.start : Math.max(0, offset - 1000), offset);
    const where = shellCompletion(before);
    if (!where) return undefined;
    const database = databaseAt(text, statement?.start ?? offset) ?? this.manager.get(connectionId)?.database ?? '';
    const items: vscode.CompletionItem[] = [];
    const add = (label: string, kind: vscode.CompletionItemKind, detail?: string, insert?: string) => {
      const item = new vscode.CompletionItem({ label, description: detail }, kind);
      if (insert) item.insertText = insert;
      items.push(item);
    };
    switch (where.kind) {
      case 'db':
        for (const name of await this.collectionNames(connectionId, database)) {
          // Names that aren't identifiers go through getCollection('…').
          add(name, vscode.CompletionItemKind.Struct, 'collection', /^[A-Za-z_$][\w$]*$/.test(name) ? name : `getCollection(${JSON.stringify(name).replace(/^"|"$/g, "'")})`);
        }
        for (const f of DB_FUNCTIONS) add(f, vscode.CompletionItemKind.Function, 'db');
        break;
      case 'method':
        for (const m of COLLECTION_METHODS) add(m, vscode.CompletionItemKind.Method, 'collection method');
        break;
      case 'cursor':
        for (const m of CURSOR_METHODS) add(m, vscode.CompletionItemKind.Method, 'cursor');
        break;
      case 'operator':
        for (const op of SHELL_OPERATORS) {
          const item = new vscode.CompletionItem(op, vscode.CompletionItemKind.Operator);
          // The `$` typed is part of the word VS Code replaces.
          item.range = new vscode.Range(position.translate(0, -(/\$\w*$/.exec(before)![0].length)), position);
          items.push(item);
        }
        break;
      case 'field':
        for (const f of this.views.fieldsOf(connectionId, database, where.collection)) {
          add(f.name, vscode.CompletionItemKind.Field, f.type, /^[A-Za-z_$][\w$]*$/.test(f.name) ? f.name : `'${f.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
        }
        break;
    }
    return items;
  }

  /** Collections of a database, only while connected (suggestions never open a connection). */
  private async collectionNames(connectionId: string, database: string): Promise<string[]> {
    if (!database || !this.manager.isConnected(connectionId)) return [];
    const key = `${connectionId}\u0000${database}`;
    const cached = this.collections.get(key);
    if (cached && Date.now() - cached.at < COLLECTIONS_TTL_MS) return cached.names;
    try {
      const names = (await (await this.manager.getDocumentDriver(connectionId)).listCollections(database)).map((c) => c.name);
      this.collections.set(key, { at: Date.now(), names });
      return names;
    } catch {
      return [];
    }
  }
}

function canExplain(text: string): boolean {
  try {
    return explainable(parseStatement(text));
  } catch {
    return false;
  }
}
