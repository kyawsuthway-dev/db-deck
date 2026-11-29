// The Connections tree under a Redis connection (phase 4, decision R4): databases → keys grouped by `:` into
// folders, read with SCAN 1,000 at a time (Load More…), optionally filtered by a MATCH pattern. The nodes and their
// tree items live here so ConnectionsTree stays the SQL tree plus a dispatch.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { keyLevel, ttlText } from '../keyvalue/keyGroups';
import { treeIcon } from '../treeIcons';
import type { KeyDatabase, KeyEntry } from '../types';
import type { ConnectionNode } from './ConnectionsTree';

/** Keys per load (SCAN COUNT, and at least this many before a load stops). */
const KEYS_PER_LOAD = 1000;
const SEPARATOR_SETTING = 'dbDeck.redis.keySeparator';

export class RedisDatabaseNode {
  readonly kind = 'redisDatabase';
  constructor(
    readonly connectionId: string,
    readonly database: KeyDatabase,
    readonly treeId: string,
    readonly parent: ConnectionNode,
  ) {}
}

export class KeyFolderNode {
  readonly kind = 'keyFolder';
  constructor(
    readonly connectionId: string,
    readonly database: number,
    readonly name: string,
    readonly prefix: string,
    readonly count: number,
    readonly treeId: string,
    readonly parent: RedisDatabaseNode | KeyFolderNode,
  ) {}
}

export class KeyNode {
  readonly kind = 'redisKey';
  constructor(
    readonly connectionId: string,
    readonly database: number,
    readonly entry: KeyEntry,
    /** The name below its folder (the whole name at the top). */
    readonly label: string,
    readonly treeId: string,
    readonly parent: RedisDatabaseNode | KeyFolderNode,
  ) {}
}

/** Load More… under a database whose SCAN isn't done. */
export class LoadMoreKeysNode {
  readonly kind = 'loadMoreKeys';
  constructor(
    readonly connectionId: string,
    readonly database: number,
    readonly loaded: number,
    readonly treeId: string,
    readonly parent: RedisDatabaseNode,
  ) {}
}

/** Show All Databases…: the empty ones too (from CONFIG GET databases). */
export class AllDatabasesNode {
  readonly kind = 'allDatabases';
  constructor(
    readonly connectionId: string,
    readonly treeId: string,
    readonly parent: ConnectionNode,
  ) {}
}

export type KeyTreeNode = RedisDatabaseNode | KeyFolderNode | KeyNode | LoadMoreKeysNode | AllDatabasesNode;

interface Listing {
  pattern: string;
  cursor: string;
  keys: KeyEntry[];
  done: boolean;
}

/**
 * What the tree has read of each database: the keys so far, the SCAN cursor and the filter. Kept across tree
 * refreshes (so Load More adds to it), dropped by Refresh, a new filter, or disconnecting.
 */
export class KeyListings {
  private readonly listings = new Map<string, Listing>();
  private readonly patterns = new Map<string, string>();
  private readonly allDatabases = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();

  constructor(private readonly manager: ConnectionManager) {}

  pattern(connectionId: string, database: number): string {
    return this.patterns.get(key(connectionId, database)) ?? '';
  }

  /** A new filter starts the listing over. */
  setPattern(connectionId: string, database: number, pattern: string): void {
    const k = key(connectionId, database);
    if (pattern) this.patterns.set(k, pattern);
    else this.patterns.delete(k);
    this.listings.delete(k);
  }

  showsAll(connectionId: string): boolean {
    return this.allDatabases.has(connectionId);
  }

  showAll(connectionId: string): void {
    this.allDatabases.add(connectionId);
  }

  /** Forget what was read: one database, or every database of a connection (Refresh, disconnect). */
  reset(connectionId: string, database?: number): void {
    for (const k of [...this.listings.keys()]) if (database === undefined ? k.startsWith(`${connectionId}\u0000`) : k === key(connectionId, database)) this.listings.delete(k);
    if (database === undefined) this.allDatabases.delete(connectionId);
  }

  /** The keys read so far; the first load happens here. */
  async keys(connectionId: string, database: number): Promise<Listing> {
    const k = key(connectionId, database);
    if (!this.listings.has(k)) await this.load(connectionId, database);
    return this.listings.get(k)!;
  }

  /** One more SCAN load (Load More…); concurrent clicks share it. */
  load(connectionId: string, database: number): Promise<void> {
    const k = key(connectionId, database);
    let running = this.loading.get(k);
    if (!running) {
      running = (async () => {
        const listing = this.listings.get(k) ?? { pattern: this.pattern(connectionId, database), cursor: '0', keys: [], done: false };
        if (listing.done) return;
        const driver = await this.manager.getKeyValueDriver(connectionId);
        const page = await driver.scanKeys(database, listing.pattern, listing.cursor, KEYS_PER_LOAD);
        // SCAN may return a key twice across steps (keys moved by a rehash): keep the first.
        const seen = new Set(listing.keys.map((x) => x.name));
        listing.keys.push(...page.keys.filter((x) => !seen.has(x.name)));
        listing.cursor = page.cursor;
        listing.done = page.cursor === '0';
        this.listings.set(k, listing);
      })().finally(() => this.loading.delete(k));
      this.loading.set(k, running);
    }
    return running;
  }
}

function key(connectionId: string, database: number): string {
  return `${connectionId}\u0000${database}`;
}

function separator(): string {
  const s = vscode.workspace.getConfiguration().get<unknown>(SEPARATOR_SETTING, ':');
  return typeof s === 'string' ? s : ':';
}

/** A Redis connection's children: its databases (decision R4), and Show All Databases… until it's used. */
export async function keyDatabases(manager: ConnectionManager, listings: KeyListings, connectionId: string, parent: ConnectionNode): Promise<KeyTreeNode[]> {
  const driver = await manager.getKeyValueDriver(connectionId);
  const all = listings.showsAll(connectionId);
  const databases = await driver.listDatabases(all);
  const nodes: KeyTreeNode[] = databases.map((d) => new RedisDatabaseNode(connectionId, d, `${parent.treeId}/rdb:${d.index}`, parent));
  if (!all) nodes.push(new AllDatabasesNode(connectionId, `${parent.treeId}/rdb:all`, parent));
  return nodes;
}

export async function keyChildren(listings: KeyListings, node: KeyTreeNode): Promise<KeyTreeNode[]> {
  if (node.kind !== 'redisDatabase' && node.kind !== 'keyFolder') return [];
  const database = node.kind === 'redisDatabase' ? node.database.index : node.database;
  const dbNode = node.kind === 'redisDatabase' ? node : ancestorDatabase(node);
  const listing = await listings.keys(node.connectionId, database);
  const names = listing.keys.map((k) => k.name);
  const level = keyLevel(names, node.kind === 'keyFolder' ? node.prefix : '', separator());
  const children: KeyTreeNode[] = [
    ...level.folders.map((f) => new KeyFolderNode(node.connectionId, database, f.name, f.prefix, f.count, `${dbNode.treeId}/f:${f.prefix}`, node)),
    ...level.keys.map((i) => {
      const entry = listing.keys[i];
      const label = node.kind === 'keyFolder' ? entry.name.slice(node.prefix.length) : entry.name;
      return new KeyNode(node.connectionId, database, entry, label, `${dbNode.treeId}/k:${entry.name}`, node);
    }),
  ];
  if (node.kind === 'redisDatabase' && !listing.done) children.push(new LoadMoreKeysNode(node.connectionId, database, listing.keys.length, `${node.treeId}/more`, node));
  return children;
}

/** The database a key or folder is in. */
export function ancestorDatabase(node: KeyFolderNode | KeyNode): RedisDatabaseNode {
  let n: RedisDatabaseNode | KeyFolderNode = node.parent;
  while (n.kind === 'keyFolder') n = n.parent;
  return n;
}

export function keyItem(extensionUri: vscode.Uri, listings: KeyListings, node: KeyTreeNode): vscode.TreeItem {
  const C = vscode.TreeItemCollapsibleState;
  let item: vscode.TreeItem;
  switch (node.kind) {
    case 'redisDatabase': {
      const d = node.database;
      const pattern = listings.pattern(node.connectionId, d.index);
      item = new vscode.TreeItem(`db${d.index}`, C.Collapsed);
      item.iconPath = treeIcon(extensionUri, 'database');
      item.description = [d.keys !== undefined ? `${d.keys.toLocaleString('en-US')} key${d.keys === 1 ? '' : 's'}` : 'empty', d.own ? 'default' : '', pattern ? `filter ${pattern}` : '']
        .filter(Boolean)
        .join(' · ');
      // .own: the connection's database, where New Query's commands run (the editor never SELECTs, decision R8).
      item.contextValue = `redisDatabase${d.own ? '.own' : ''}`;
      item.tooltip = `Database ${d.index}${d.own ? ' (this connection’s Database index: the command editor runs here)' : ''}${d.expires ? `\n${d.expires.toLocaleString('en-US')} with a TTL` : ''}`;
      break;
    }
    case 'keyFolder':
      item = new vscode.TreeItem(node.name, C.Collapsed);
      item.iconPath = new vscode.ThemeIcon('folder');
      item.description = `${node.count.toLocaleString('en-US')} loaded`;
      item.tooltip = `${node.prefix}*`;
      item.contextValue = 'keyFolder';
      break;
    case 'redisKey': {
      const e = node.entry;
      item = new vscode.TreeItem(node.label, C.None);
      item.iconPath = treeIcon(extensionUri, 'key');
      item.description = [e.type === 'ReJSON-RL' ? 'json' : e.type, ttlText(e.ttlMs)].filter(Boolean).join(' · ');
      item.tooltip = `${e.name}\n${e.type}${e.ttlMs >= 0 ? ` · expires in ${ttlText(e.ttlMs).slice(4)}` : ''} — click to show its value`;
      item.contextValue = 'redisKey';
      item.command = { command: 'dbDeck.previewKey', title: 'Show Value', arguments: [node] };
      break;
    }
    case 'loadMoreKeys':
      item = new vscode.TreeItem('Load More…', C.None);
      item.iconPath = new vscode.ThemeIcon('ellipsis');
      item.description = `${node.loaded.toLocaleString('en-US')} keys loaded`;
      item.tooltip = 'Read the next keys with SCAN (DB Deck never uses KEYS)';
      item.contextValue = 'loadMoreKeys';
      item.command = { command: 'dbDeck.loadMoreKeys', title: 'Load More', arguments: [node] };
      break;
    case 'allDatabases':
      item = new vscode.TreeItem('Show All Databases', C.None);
      item.iconPath = new vscode.ThemeIcon('list-flat');
      item.tooltip = 'List the empty databases too';
      item.contextValue = 'allDatabases';
      item.command = { command: 'dbDeck.showAllDatabases', title: 'Show All Databases', arguments: [node] };
      break;
  }
  item.id = node.treeId;
  return item;
}
