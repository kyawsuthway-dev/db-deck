// The Connections tree under a MongoDB connection (decision M8): databases → Collections / Views → collection →
// its indexes. The nodes and their tree items live here so ConnectionsTree stays the SQL tree plus a dispatch.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { treeIcon } from '../treeIcons';
import type { CollectionInfo, DocumentIndex } from '../types';
import type { ConnectionNode } from './ConnectionsTree';

export class MongoDatabaseNode {
  readonly kind = 'mongoDatabase';
  constructor(
    readonly connectionId: string,
    readonly name: string,
    readonly system: boolean,
    readonly treeId: string,
    readonly parent: ConnectionNode,
  ) {}
}

/** Collections or Views of a database, with a count. */
export class CollectionFolderNode {
  readonly kind = 'collectionFolder';
  constructor(
    readonly connectionId: string,
    readonly database: string,
    readonly holds: 'collection' | 'view',
    readonly collections: CollectionInfo[],
    readonly system: boolean,
    readonly treeId: string,
    readonly parent: MongoDatabaseNode,
  ) {}
}

/** A collection or view: click shows its documents; a collection expands to its indexes. */
export class CollectionNode {
  readonly kind = 'collection';
  constructor(
    readonly connectionId: string,
    readonly database: string,
    readonly info: CollectionInfo,
    /** In a system database (admin, local, config) or a `system.*` collection. */
    readonly system: boolean,
    readonly treeId: string,
    readonly parent: CollectionFolderNode,
  ) {}
}

export class DocumentIndexNode {
  readonly kind = 'documentIndex';
  constructor(
    readonly index: DocumentIndex,
    readonly treeId: string,
    readonly parent: CollectionNode,
  ) {}
}

export type DocumentTreeNode = MongoDatabaseNode | CollectionFolderNode | CollectionNode | DocumentIndexNode;

/** A MongoDB connection's children: its databases (system ones last, as the driver orders them). */
export async function documentDatabases(manager: ConnectionManager, connectionId: string, parent: ConnectionNode): Promise<MongoDatabaseNode[]> {
  const driver = await manager.getDocumentDriver(connectionId);
  const databases = await driver.listDatabases();
  return databases.map((d) => new MongoDatabaseNode(connectionId, d.name, d.system, `${parent.treeId}/mdb:${d.name}`, parent));
}

export async function documentChildren(manager: ConnectionManager, node: DocumentTreeNode): Promise<DocumentTreeNode[]> {
  switch (node.kind) {
    case 'mongoDatabase': {
      const driver = await manager.getDocumentDriver(node.connectionId);
      const all = await driver.listCollections(node.name);
      return (['collection', 'view'] as const).map(
        (holds) => new CollectionFolderNode(node.connectionId, node.name, holds, all.filter((c) => c.kind === holds), node.system, `${node.treeId}/${holds}s`, node),
      );
    }
    case 'collectionFolder':
      return node.collections.map(
        (c) => new CollectionNode(node.connectionId, node.database, c, node.system || c.system, `${node.treeId}/coll:${c.name}`, node),
      );
    case 'collection': {
      const driver = await manager.getDocumentDriver(node.connectionId);
      const indexes = await driver.listIndexes(node.database, node.info.name);
      return indexes.map((ix) => new DocumentIndexNode(ix, `${node.treeId}/index:${ix.name}`, node));
    }
    case 'documentIndex':
      return [];
  }
}

export function documentItem(extensionUri: vscode.Uri, node: DocumentTreeNode): vscode.TreeItem {
  const C = vscode.TreeItemCollapsibleState;
  let item: vscode.TreeItem;
  switch (node.kind) {
    case 'mongoDatabase':
      item = new vscode.TreeItem(node.name, C.Collapsed);
      item.iconPath = treeIcon(extensionUri, 'database');
      item.description = node.system ? 'system' : undefined;
      item.contextValue = `mongoDatabase${node.system ? '.system' : ''}`;
      item.tooltip = `Database ${node.name}${node.system ? ' (MongoDB’s own)' : ''}`;
      break;
    case 'collectionFolder':
      item = new vscode.TreeItem(node.holds === 'view' ? 'Views' : 'Collections', node.collections.length ? C.Collapsed : C.None);
      item.iconPath = treeIcon(extensionUri, node.holds === 'view' ? 'view' : 'table');
      item.description = String(node.collections.length);
      item.contextValue = `mongoObjects.${node.holds}`;
      break;
    case 'collection': {
      const view = node.info.kind === 'view';
      item = new vscode.TreeItem(node.info.name, view ? C.None : C.Collapsed);
      item.iconPath = treeIcon(extensionUri, view ? 'view' : 'table');
      item.description = node.system ? 'system' : undefined;
      // collection[.view][.system]: read-only menus match /^collection/ (vscode-api.md).
      item.contextValue = `collection${view ? '.view' : ''}${node.system ? '.system' : ''}`;
      item.tooltip = `${view ? 'View' : 'Collection'} ${node.database}.${node.info.name} — click to show the first 100 documents`;
      item.command = { command: 'dbDeck.previewCollection', title: 'Show Documents', arguments: [node] };
      break;
    }
    case 'documentIndex':
      item = new vscode.TreeItem(node.index.name, C.None);
      item.iconPath = treeIcon(extensionUri, 'index');
      item.description = [node.index.keys, node.index.detail].filter(Boolean).join(' · ');
      item.tooltip = `${node.index.name}: ${item.description}`;
      item.contextValue = 'documentIndex';
      break;
  }
  item.id = node.treeId;
  return item;
}
