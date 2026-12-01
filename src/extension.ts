import * as vscode from 'vscode';
import { ConnectionManager } from './connectionManager';
import type { TableInfo } from './types';
import { EnvConnections } from './env/envConnections';
import { askFolderName, pickFolder } from './connectionFolders';
import { TableEditor } from './edit/applyEdits';
import { ResultsExporter } from './export/exportResults';
import { QueryHistory } from './history/queryHistory';
import { PAGE_SIZE, QueryController } from './query/runQuery';
import { DB_FAMILY, EDITOR_LANGUAGE, offerHiddenKinds } from './drivers';
import { errorMessage } from './drivers/common';
import { SqlEditor } from './query/sqlEditor';
import { MongoEditor } from './document/mongoEditor';
import { SavedQueries } from './saved/savedQueries';
import { ConnectionFolderNode, ConnectionNode, ConnectionsTree, DatabaseNode, EnvGroupNode, FolderNode, SchemaNode, ObjectNode, TableNode, tableLabel, type TreeNode } from './tree/ConnectionsTree';
import { CollectionNode, MongoDatabaseNode } from './tree/documentTree';
import { AllDatabasesNode, ancestorDatabase, KeyNode, LoadMoreKeysNode, RedisDatabaseNode } from './tree/keyTree';
import { KeyActions, type KeyRef } from './keyvalue/keyActions';
import { ObjectCommands } from './tree/objectCommands';
import { HistoryNode, HistoryTree } from './tree/HistoryTree';
import { SavedQueriesTree, SavedQueryNode } from './tree/SavedQueriesTree';
import { ConnectionForms } from './views/ConnectionForm';
import { DangerForms } from './views/DangerForm';
import { CompareForms } from './views/CompareForm';
import { DiagramPanels } from './views/DiagramPanel';
import { Explainer } from './views/ExplainPanel';
import { ServerPanels } from './views/ServerPanel';
import { DumpForms } from './views/DumpForm';
import { ImportForms } from './views/ImportForm';
import { MockForms } from './views/MockForm';
import { RunScriptForms } from './views/RunScriptForm';
import { TableDesignForms } from './views/TableDesignForm';
import { ResultsPanel } from './views/ResultsPanel';
import { migrateStore } from './storage';

export async function activate(context: vscode.ExtensionContext) {
  // Stored data is brought up to date before any service reads it. A failure leaves it as it was (the next activation
  // tries again); DB Deck still starts.
  for (const [store, kind] of [[context.globalState, 'global'], [context.workspaceState, 'workspace']] as const) {
    await migrateStore(store, kind).catch((err: unknown) => {
      void vscode.window.showWarningMessage(`DB Deck couldn’t update its stored data (${errorMessage(err)}). It tries again the next time it starts; until then, editors may need to be linked to their connection again.`);
    });
  }
  // Database kinds still being built (DbKind.hidden) are offered only in the Extension Development Host.
  offerHiddenKinds(context.extensionMode === vscode.ExtensionMode.Development);
  const envConnections = new EnvConnections(context);
  const manager = new ConnectionManager(context, envConnections);
  const tree = new ConnectionsTree(manager, context.extensionUri);
  const panel = new ResultsPanel(context.extensionUri);
  const queries = new QueryController(context, manager, panel);
  // Key actions read the database's keys again afterwards: that part of the tree, or all of it.
  const keyActions = new KeyActions(manager, queries.keys, (connectionId, database, node) => {
    tree.keys.reset(connectionId, database);
    tree.refresh(node);
  });
  const exporter = new ResultsExporter(manager, panel, queries);
  const editor = new TableEditor(manager, panel, queries);
  const sqlEditor = new SqlEditor(manager, queries);
  const mongoEditor = new MongoEditor(manager, queries, queries.collections);
  const history = new QueryHistory(context, manager, queries);
  const historyTree = new HistoryTree(history);
  const saved = new SavedQueries(context, manager, queries);
  const savedTree = new SavedQueriesTree(saved);
  const connectionsView = vscode.window.createTreeView('dbDeck.connections', { treeDataProvider: tree, showCollapseAll: true });
  const objects = new ObjectCommands(manager, queries, tree, connectionsView);
  const forms = new ConnectionForms(context.extensionUri, manager, tree);
  const dumps = new DumpForms(context.extensionUri, manager);
  const imports = new ImportForms(context.extensionUri, manager);
  const mocks = new MockForms(context.extensionUri, manager);
  // After DDL (a script, a new / renamed / dropped table): reload the tree and the editor's suggestions.
  const schemaChanged = (id: string) => {
    sqlEditor.clearSchema(id);
    tree.refresh();
  };
  const scripts = new RunScriptForms(context.extensionUri, manager, queries, schemaChanged);
  const designs = new TableDesignForms(context.extensionUri, manager, async (id, table) => {
    schemaChanged(id);
    await objects.reveal(id, { kind: 'table', name: table.name, schema: table.schema });
  });
  const dangers = new DangerForms(context.extensionUri, manager, schemaChanged);
  const explainer = new Explainer(context.extensionUri, manager, queries);
  const servers = new ServerPanels(context.extensionUri, manager);
  const compares = new CompareForms(context.extensionUri, manager, queries, schemaChanged);
  const diagrams = new DiagramPanels(context, manager, {
    openRows: (id, table) => queries.previewTable(id, table, `${tableLabel(table)} · ${manager.get(id)?.name ?? ''}`),
    design: (id, table) => designs.openDesign(id, table),
    showDdl: (id, table) => objects.showDdlFor(id, { kind: 'table', name: table.name, schema: table.schema }),
  });

  const command = (id: string, handler: (...args: any[]) => unknown) =>
    vscode.commands.registerCommand(`dbDeck.${id}`, handler);

  // A save emptied a key, so Redis removed it: read that database's keys again.
  const keyRemoved = queries.keys.onDidRemoveKey(({ connectionId, database }) => {
    tree.keys.reset(connectionId, database);
    tree.refresh();
  });

  context.subscriptions.push(
    keyRemoved,
    envConnections,
    manager,
    panel,
    forms,
    dumps,
    imports,
    mocks,
    designs,
    dangers,
    explainer,
    servers,
    diagrams,
    compares,
    scripts,
    queries,
    exporter,
    editor,
    sqlEditor,
    mongoEditor,
    history,
    historyTree,
    saved,
    savedTree,
    connectionsView,
    vscode.window.createTreeView('dbDeck.savedQueries', { treeDataProvider: savedTree, showCollapseAll: true }),
    vscode.window.createTreeView('dbDeck.history', { treeDataProvider: historyTree, showCollapseAll: true }),
    // Removed or added connections change how both views label their entries.
    manager.onDidChange(() => {
      savedTree.refresh();
      historyTree.refresh();
    }),

    command('addConnection', () => forms.openAdd()),

    command('editConnection', async (node?: ConnectionNode) => {
      const config = node?.config ?? (await pickConnection(manager, 'Connection to edit'));
      if (config && config.source !== 'env') forms.openEdit(config);
    }),

    command('moveToFolder', async (node?: ConnectionNode) => {
      const config = node?.config ?? (await pickConnection(manager, 'Connection to move'));
      if (!config || config.source === 'env') return;
      const picked = await pickFolder(`Move "${config.name}" to Folder`, manager.folders(), config.folder);
      if (picked && picked.value !== config.folder) await manager.moveToFolder(config.id, picked.value);
    }),

    // Table design.
    command('newTable', (node?: ConnectionNode | SchemaNode | FolderNode) => {
      if (node instanceof ConnectionNode) designs.openNew(node.config.id);
      else if (node instanceof SchemaNode) designs.openNew(node.connectionId, node.label);
      else if (node instanceof FolderNode) designs.openNew(node.connectionId, node.parent instanceof SchemaNode ? node.parent.label : undefined);
    }),
    command('renameTable', (node?: TableNode) => objects.renameTable(node, schemaChanged)),
    // From the tree (a TableNode) or from New Table's success status ({ connectionId, table }).
    command('designTable', (node?: { connectionId: string; table: TableInfo }) => node && designs.openDesign(node.connectionId, node.table)),
    command('truncateTable', (node?: TableNode) => node && dangers.open('truncate', node.connectionId, node.table)),
    command('dropTable', (node?: TableNode) => node && dangers.open('drop', node.connectionId, node.table)),

    // Data transfer.
    command('dumpDatabase', (node?: ConnectionNode) => node && dumps.open(node.config.id)),
    command('dumpTable', (node?: TableNode) => node && dumps.open(node.connectionId, node.table)),
    command('importCsv', (node?: TableNode) => node && imports.openForTable(node.connectionId, node.table)),
    command('generateMockData', (node?: TableNode) => node && mocks.open(node.connectionId, node.table)),
    command('importCsvFile', (uri?: unknown) => imports.openForFile(uri instanceof vscode.Uri ? uri : undefined)),
    command('runSqlFile', (uri?: unknown) => scripts.open(uri instanceof vscode.Uri ? uri : undefined)),

    // .env connections.
    command('openEnvFile', async (node?: ConnectionNode | EnvGroupNode) => {
      const file = node instanceof EnvGroupNode ? node.file : node && manager.envInfo(node.config.id)?.file;
      if (file) await vscode.window.showTextDocument(file);
    }),
    command('saveAsConnection', (node?: ConnectionNode) => {
      if (node?.config.source === 'env') forms.openAdd(node.config);
    }),
    command('toggleEnvReadOnly', async (node?: ConnectionNode) => {
      if (node?.config.source !== 'env') return;
      const config = node.config;
      if (manager.isConnected(config.id)) {
        const ok = await vscode.window.showWarningMessage(
          `${config.readOnly ? 'Turn off' : 'Turn on'} read-only for "${config.name}" and reconnect?`,
          { modal: true, detail: 'Reconnecting ends this session, including any open transaction.' },
          'Reconnect',
        );
        if (!ok) return;
      }
      await manager.setEnvReadOnly(config.id, !config.readOnly);
    }),

    command('renameFolder', async (node?: ConnectionFolderNode) => {
      if (!node) return;
      const name = await askFolderName(`Rename Folder "${node.name}"`, node.name);
      if (name && name !== node.name) await manager.renameFolder(node.name, name);
    }),

    command('removeConnection', async (node?: ConnectionNode) => {
      const config = node?.config ?? (await pickConnection(manager, 'Connection to remove'));
      if (!config || config.source === 'env') return;
      const confirm = await vscode.window.showWarningMessage(
        `Remove connection "${config.name}"? Its saved passwords are deleted too. The database itself is not touched.`,
        { modal: true },
        'Remove',
      );
      if (confirm) {
        await manager.remove(config.id);
        await diagrams.forget(config.id);
      }
    }),

    command('refresh', (node?: TreeNode) => {
      // Editor suggestions reload the schema too.
      sqlEditor.clearSchema(node instanceof ConnectionNode ? node.config.id : node instanceof TableNode ? node.connectionId : undefined);
      mongoEditor.clear();
      // Redis databases read their keys again.
      tree.reload(node);
    }),

    command('disconnect', async (node?: ConnectionNode) => {
      if (!node) return;
      tree.collapseOnNextRefresh(node.config.id);
      await manager.disconnect(node.config.id);
    }),

    command('newQuery', async (node?: ConnectionNode | DatabaseNode | SchemaNode | TableNode | MongoDatabaseNode | RedisDatabaseNode) => {
      if (node instanceof TableNode) {
        const driver = await manager.getDriver(node.connectionId);
        await queries.newQuery(node.connectionId, driver.previewSql(node.table, { limit: PAGE_SIZE, offset: 0, orderBy: [] }));
      } else if (node instanceof SchemaNode) {
        // Another MySQL database than the connection's: say so, but never run USE (every editor shares the session).
        const name = node.schema;
        const note = name ? `-- Database: ${name} (not this connection's default: write ${name}.table_name, or run USE ${name};)\n` : '';
        await queries.newQuery(node.connectionId, note);
      } else if (node instanceof DatabaseNode) {
        await queries.newQuery(node.connectionId);
      } else if (node instanceof RedisDatabaseNode) {
        // The editor runs on the connection's own database (menus offer New Query only there; never SELECT).
        await queries.newQuery(node.connectionId);
      } else if (node instanceof MongoDatabaseNode) {
        // The editor's statements run on the database of the `use` above them (shellStatement.ts runText).
        await queries.newQuery(node.connectionId, `use ${node.name}\n\n`);
      } else {
        await queries.newQuery(node?.config.id);
      }
    }),
    command('openSavedQuery', async (node?: DatabaseNode | SchemaNode | MongoDatabaseNode | RedisDatabaseNode) => {
      // Every connection with query editors, .env ones too (pickConnection leaves them out: it's for editing and removing).
      const connectionId =
        node?.connectionId ??
        (await vscode.window.showQuickPick(
          manager
            .list()
            .filter((c) => EDITOR_LANGUAGE[DB_FAMILY[c.type]])
            .map((c) => ({ label: c.name, id: c.id })),
          { placeHolder: 'Connection whose saved query to open' },
        ))?.id;
      if (connectionId) await saved.pickAndOpen(connectionId);
    }),

    command('previewTable', (node?: TableNode) => {
      if (!node) return;
      const connection = manager.get(node.connectionId);
      return queries.previewTable(node.connectionId, node.table, `${tableLabel(node.table)} · ${connection?.name ?? ''}`);
    }),

    command('runQuery', () => queries.runActiveEditor()),
    command('runAll', () => queries.runAll()),
    command('cancelRunningQuery', () => queries.cancelRunningQuery()),
    command('previewCollection', (node?: CollectionNode) => {
      if (!(node instanceof CollectionNode)) return;
      return queries.collections.open(node.connectionId, node.database, node.info.name, node.info.kind === 'view', node.system);
    }),
    command('openDocument', () => panel.requestDocument()),
    // Redis keys in the tree.
    command('previewKey', (node?: KeyNode) => node instanceof KeyNode && queries.keys.show(node)),
    command('setKeyTtl', (node?: KeyNode) => node instanceof KeyNode && keyActions.setTtl(keyRef(node))),
    command('renameKey', (node?: KeyNode) => node instanceof KeyNode && keyActions.rename(keyRef(node))),
    command('deleteKey', (node?: KeyNode) => node instanceof KeyNode && keyActions.delete(keyRef(node))),
    command('newKey', (node?: RedisDatabaseNode) => node instanceof RedisDatabaseNode && keyActions.create(node.connectionId, node.database.index, node)),
    command('loadMoreKeys', async (node?: LoadMoreKeysNode) => {
      if (!(node instanceof LoadMoreKeysNode)) return;
      try {
        await tree.keys.load(node.connectionId, node.database);
      } catch (err) {
        void vscode.window.showErrorMessage(`DB Deck: ${errorMessage(err)}`);
      }
      tree.refresh(node.parent);
    }),
    command('filterKeys', async (node?: RedisDatabaseNode) => {
      if (!(node instanceof RedisDatabaseNode)) return;
      const current = tree.keys.pattern(node.connectionId, node.database.index);
      const pattern = await vscode.window.showInputBox({
        title: `Filter Keys · db${node.database.index}`,
        prompt: 'A SCAN MATCH pattern: * any characters, ? one, [abc] one of them. Empty shows every key.',
        value: current || '*',
        placeHolder: 'app:user:*',
        ignoreFocusOut: true,
        validateInput: (v) => (v.length > 1000 ? 'At most 1,000 characters.' : undefined),
      });
      if (pattern === undefined) return;
      tree.keys.setPattern(node.connectionId, node.database.index, pattern.trim() === '*' ? '' : pattern.trim());
      tree.refresh(node);
    }),
    command('showAllDatabases', (node?: AllDatabasesNode) => {
      if (!(node instanceof AllDatabasesNode)) return;
      tree.keys.showAll(node.connectionId);
      tree.refresh(node.parent);
    }),
    command('insertDocument', (node?: CollectionNode) =>
      queries.collections.insertDocument(
        node instanceof CollectionNode
          ? { connectionId: node.connectionId, database: node.database, collection: node.info.name, isView: node.info.kind === 'view', system: node.system }
          : undefined,
      ),
    ),
    // ▶ Run CodeLens: the document and the statement's offset (see SqlEditor).
    command('runStatement', (uri?: unknown, offset?: unknown) => queries.runStatementAt(uri, offset)),
    // Quick tools.
    command('explain', () => explainer.explain(false)),
    command('explainAnalyze', () => explainer.explain(true)),
    command('explainStatement', (uri?: unknown, offset?: unknown) => uri !== undefined && explainer.explain(false, uri, offset)),
    command('serverPanel', (node?: ConnectionNode) => node && servers.open(node.config.id)),
    // ER diagram: from a connection (asks for the schema when there are several), a schema, or a Tables folder.
    command('erDiagram', (node?: ConnectionNode | SchemaNode | FolderNode) => {
      if (node instanceof ConnectionNode) return diagrams.open(node.config.id, undefined, true);
      if (node instanceof SchemaNode) return diagrams.open(node.connectionId, node.schema, false);
      if (node instanceof FolderNode) {
        if (node.parent instanceof SchemaNode) return diagrams.open(node.connectionId, node.parent.schema, false);
        return diagrams.open(node.connectionId, node.objects[0]?.schema, node.objects.length === 0);
      }
    }),
    // Compare Structure: from a connection (its default schema) or a schema.
    command('compareStructure', (node?: ConnectionNode | SchemaNode) => {
      if (node instanceof ConnectionNode) compares.open(node.config.id);
      else if (node instanceof SchemaNode) compares.open(node.connectionId, node.schema);
    }),
    command('diagramOpenRows', (ctx?: unknown) => diagrams.run(ctx, 'rows')),
    command('diagramDesignTable', (ctx?: unknown) => diagrams.run(ctx, 'design')),
    command('diagramShowDdl', (ctx?: unknown) => diagrams.run(ctx, 'ddl')),
    command('selectConnection', () => queries.selectConnectionForActiveEditor()),

    // Connections tree objects.
    command('showDdl', (node?: TableNode | ObjectNode) => objects.showDdl(node)),
    command('generateSelect', (node?: TableNode) => objects.generateSql(node, 'select')),
    command('generateInsert', (node?: TableNode) => objects.generateSql(node, 'insert')),
    command('generateUpdate', (node?: TableNode) => objects.generateSql(node, 'update')),
    command('generateDelete', (node?: TableNode) => objects.generateSql(node, 'delete')),
    command('copyName', (node?: TreeNode) => objects.copyName(node, false)),
    command('copyQualifiedName', (node?: TreeNode) => objects.copyName(node, true)),
    command('findObject', () => objects.findObject()),
    command('switchDatabase', (node?: ConnectionNode) => objects.switchDatabase(node)),

    // Saved Queries view and SQL editors.
    command('saveQuery', () => saved.saveActiveEditor()),
    command('runSavedQuery', (node?: SavedQueryNode) => node && saved.run(node.query)),
    command('renameSavedQuery', (node?: SavedQueryNode) => node && saved.rename(node.query)),
    command('deleteSavedQuery', (node?: SavedQueryNode) => node && saved.delete(node.query)),
    command('refreshSavedQueries', () => saved.refresh()),

    // Query History view.
    command('openHistoryEntry', (node?: HistoryNode) => node && history.open(node.entry)),
    command('runHistoryEntry', (node?: HistoryNode) => node && history.runAgain(node.entry)),
    command('copyHistorySql', (node?: HistoryNode) => node && history.copy(node.entry)),
    command('deleteHistoryEntry', (node?: HistoryNode) => node && history.delete(node.entry)),
    command('searchHistory', () => history.search()),
    command('clearHistory', () => history.clear()),

    // Results grid context menu: the webview replies with its selected cells.
    command('copySelection', () => panel.requestCopy('tsv')),
    command('copySelectionWithHeaders', () => panel.requestCopy('tsvHeaders')),
    command('copySelectionAsCsv', () => panel.requestCopy('csv')),
    command('copySelectionAsJson', () => panel.requestCopy('json')),
    command('setNull', () => panel.requestEdit('setNull')),
    command('deleteRows', () => panel.requestEdit('deleteRows')),
    command('addRow', () => panel.requestEdit('addRow')),
    command('hideColumn', () => panel.requestHideColumn()),
  );
}

export function deactivate() {}

/** A key node as the key actions take it. */
function keyRef(node: KeyNode): KeyRef {
  return { connectionId: node.connectionId, database: node.database, entry: node.entry, node: ancestorDatabase(node) };
}

/** Saved connections only: Edit, Move and Remove don't apply to .env connections (the file is their source). */
async function pickConnection(manager: ConnectionManager, placeHolder: string) {
  const picked = await vscode.window.showQuickPick(
    manager.list().filter((c) => c.source !== 'env').map((c) => ({ label: c.name, description: c.source === 'workspace' ? 'This workspace' : undefined, config: c })),
    { placeHolder },
  );
  return picked?.config;
}
