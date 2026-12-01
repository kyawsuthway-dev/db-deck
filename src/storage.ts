// The version of what DB Deck keeps in VS Code's storage, and the migrations that move older data forward. Run once at
// activation, before any service reads its state. Each store (global, and the workspace's) has its own version, so a
// workspace opened long after an update is still migrated. No `vscode` import: the stores are passed in, so the
// migrations are tested in plain Node.

/** The version this DB Deck writes. Raise it with a new migration at the end of each list below. */
export const STORAGE_VERSION = 1;

const VERSION_KEY = 'dbDeck.storageVersion';

/** What a migration needs of a store (`vscode.Memento` fits). */
export interface Store {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export type StoreKind = 'global' | 'workspace';

type Migration = (store: Store) => Promise<void>;

/**
 * A key renamed: the value is written under the new name before the old one is cleared, so a failure in between
 * keeps it (the next activation tries again). If the new key already has a value, that one wins.
 */
function renameKey(from: string, to: string): Migration {
  return async (store) => {
    const value = store.get(from);
    if (value === undefined) return;
    if (store.get(to) === undefined) await store.update(to, value);
    await store.update(from, undefined);
  };
}

/** Migration `n` moves a store from version n to n + 1. Never delete user data in one. */
const MIGRATIONS: Record<StoreKind, Migration[]> = {
  global: [
    // 0 → 1: nothing moves; the version is recorded.
    async () => {},
  ],
  workspace: [
    // 0 → 1: "document" means a MongoDB document now; this map links editor files to connections.
    renameKey('dbDeck.documentConnections', 'dbDeck.editorConnections'),
  ],
};

export type MigrationResult = { from: number; to: number } | { newer: number };

/**
 * Brings one store up to STORAGE_VERSION, recording the version after each step. A version newer than this DB Deck
 * knows (it was downgraded) is left alone: nothing is migrated or written.
 */
export async function migrateStore(store: Store, kind: StoreKind): Promise<MigrationResult> {
  const stored = store.get(VERSION_KEY);
  const from = typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
  if (from > STORAGE_VERSION) return { newer: from };
  for (let v = from; v < STORAGE_VERSION; v++) {
    await MIGRATIONS[kind][v](store);
    await store.update(VERSION_KEY, v + 1);
  }
  return { from, to: STORAGE_VERSION };
}
