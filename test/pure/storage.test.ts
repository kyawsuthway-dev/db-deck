import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { migrateStore, STORAGE_VERSION, type Store } from '../../src/storage';

/** A store like VS Code's Memento (undefined removes a key); `failOn` makes one update fail. */
function memory(initial: Record<string, unknown> = {}, failOn?: string): Store & { data: Map<string, unknown> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => data.get(key),
    update: async (key, value) => {
      if (key === failOn) throw new Error(`can't write ${key}`);
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
  };
}

describe('stored-data versions and migrations', () => {
  test('a workspace from before versions: the editor links move to their new key', async () => {
    const links = { 'file:///a.sql': 'conn-1' };
    const store = memory({ 'dbDeck.documentConnections': links, 'dbDeck.queryHistory': [1] });
    assert.deepEqual(await migrateStore(store, 'workspace'), { from: 0, to: STORAGE_VERSION });
    assert.deepEqual(store.data.get('dbDeck.editorConnections'), links);
    assert.equal(store.data.has('dbDeck.documentConnections'), false);
    assert.deepEqual(store.data.get('dbDeck.queryHistory'), [1]);
    assert.equal(store.data.get('dbDeck.storageVersion'), STORAGE_VERSION);
  });

  test('global storage only records its version; nothing else changes', async () => {
    const store = memory({ 'dbDeck.connections': [{ id: 'x' }] });
    await migrateStore(store, 'global');
    assert.deepEqual([...store.data.keys()].sort(), ['dbDeck.connections', 'dbDeck.storageVersion']);
  });

  test('already up to date: nothing runs again', async () => {
    const store = memory({ 'dbDeck.storageVersion': STORAGE_VERSION, 'dbDeck.documentConnections': { stray: 'kept' } });
    assert.deepEqual(await migrateStore(store, 'workspace'), { from: STORAGE_VERSION, to: STORAGE_VERSION });
    assert.deepEqual(store.data.get('dbDeck.documentConnections'), { stray: 'kept' });
  });

  test('a newer version (DB Deck was downgraded): nothing migrated or written', async () => {
    const store = memory({ 'dbDeck.storageVersion': STORAGE_VERSION + 1, 'dbDeck.documentConnections': { a: 'b' } });
    assert.deepEqual(await migrateStore(store, 'workspace'), { newer: STORAGE_VERSION + 1 });
    assert.equal(store.data.get('dbDeck.storageVersion'), STORAGE_VERSION + 1);
    assert.deepEqual(store.data.get('dbDeck.documentConnections'), { a: 'b' });
  });

  test('a failure keeps the old data and version, so the next start tries again', async () => {
    const store = memory({ 'dbDeck.documentConnections': { a: 'b' } }, 'dbDeck.editorConnections');
    await assert.rejects(migrateStore(store, 'workspace'));
    assert.deepEqual(store.data.get('dbDeck.documentConnections'), { a: 'b' });
    assert.equal(store.data.has('dbDeck.storageVersion'), false);
    const retry = memory(Object.fromEntries(store.data));
    await migrateStore(retry, 'workspace');
    assert.deepEqual(retry.data.get('dbDeck.editorConnections'), { a: 'b' });
  });

  test('a new key that already has a value wins; a stored version that isn’t a number counts as none', async () => {
    const store = memory({ 'dbDeck.storageVersion': 'x', 'dbDeck.documentConnections': { old: '1' }, 'dbDeck.editorConnections': { new: '2' } });
    await migrateStore(store, 'workspace');
    assert.deepEqual(store.data.get('dbDeck.editorConnections'), { new: '2' });
    assert.equal(store.data.has('dbDeck.documentConnections'), false);
  });
});
