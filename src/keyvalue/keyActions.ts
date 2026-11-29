// Key actions in the Connections tree (phase 5, decisions K6–K8): Set TTL…, Rename Key…, Delete Key… on a key and
// New Key… on a database. Each one writes only after the user's explicit step (Enter in the last input box, or the
// modal's button), never on read-only connections (checked here and again in the driver). Afterwards the database's
// keys are read again, and a key on screen in the Results panel is shown again.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { errorMessage } from '../drivers/common';
import type { RedisDatabaseNode } from '../tree/keyTree';
import type { KeyEntry, NewKey } from '../types';
import { isUtf8, utf8 } from './changes';
import { ttlText } from './keyGroups';
import type { KeyViews } from './keyView';

/** Longest key name, field or member typed here (bytes); longer ones go through the command editor. */
const MAX_NAME_BYTES = 64 * 1024;
/** Longest TTL accepted (seconds): 100 years. */
const MAX_TTL_SECONDS = 100 * 365 * 24 * 3600;

const NEW_KEY_TYPES: { label: string; type: NewKey['type']; description: string }[] = [
  { label: 'String', type: 'string', description: 'one value' },
  { label: 'Hash', type: 'hash', description: 'fields with values' },
  { label: 'List', type: 'list', description: 'values in order' },
  { label: 'Set', type: 'set', description: 'unique members' },
  { label: 'Sorted Set', type: 'zset', description: 'unique members with scores' },
];

/** The key a command acts on. */
export interface KeyRef {
  connectionId: string;
  database: number;
  entry: KeyEntry;
  /** The database's tree node, refreshed afterwards. */
  node?: RedisDatabaseNode;
}

export class KeyActions {
  constructor(
    private readonly manager: ConnectionManager,
    private readonly views: KeyViews,
    /** Reads a database's keys again in the tree (`node`: only that part of the tree). */
    private readonly reloadDatabase: (connectionId: string, database: number, node?: RedisDatabaseNode) => void,
  ) {}

  async setTtl(ref: KeyRef): Promise<void> {
    if (this.refused(ref)) return;
    const current = ref.entry.ttlMs >= 0 ? `It expires in ${ttlText(ref.entry.ttlMs).slice(4)} (when the tree read it).` : 'It has no TTL now.';
    const input = await vscode.window.showInputBox({
      title: `Set TTL · ${ref.entry.name}`,
      prompt: `Seconds until Redis deletes the key; empty: no expiry (PERSIST). ${current}`,
      value: ref.entry.ttlMs >= 0 ? String(Math.ceil(ref.entry.ttlMs / 1000)) : '',
      placeHolder: '3600',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() === '' || (/^\d+$/.test(v.trim()) && Number(v) > 0 && Number(v) <= MAX_TTL_SECONDS) ? undefined : 'A whole number of seconds above 0, or empty for no expiry.'),
    });
    if (input === undefined) return;
    const seconds = input.trim() === '' ? undefined : Number(input.trim());
    await this.run(ref, async (d) => d.setTtl(ref.database, ref.entry.key, seconds === undefined ? undefined : seconds * 1000), seconds === undefined ? `${ref.entry.name} no longer expires.` : `${ref.entry.name} expires in ${ttlText(seconds * 1000).slice(4)}.`);
    if (this.views.showing(ref.connectionId, ref.database, ref.entry.key)) await this.views.show(ref);
  }

  async rename(ref: KeyRef): Promise<void> {
    if (this.refused(ref)) return;
    if (!isUtf8(ref.entry.key)) {
      void vscode.window.showErrorMessage('This key’s name isn’t text (it’s shown as hex), so it can’t be typed here. Use RENAMENX in the command editor.');
      return;
    }
    const input = await vscode.window.showInputBox({
      title: `Rename Key · db${ref.database}`,
      prompt: `New name for ${ref.entry.name}. Its value and TTL move with it; an existing key is never replaced (RENAMENX).`,
      value: ref.entry.name,
      ignoreFocusOut: true,
      validateInput: (v) => nameProblem(v) ?? (v === ref.entry.name ? 'Type a different name.' : undefined),
    });
    if (input === undefined || input === ref.entry.name) return;
    const to = utf8(input);
    const done = await this.run(ref, (d) => d.renameKey(ref.database, ref.entry.key, to), `Renamed ${ref.entry.name} to ${input}.`);
    if (done && this.views.showing(ref.connectionId, ref.database, ref.entry.key)) await this.views.show({ ...ref, entry: { ...ref.entry, key: to, name: input } });
  }

  async delete(ref: KeyRef): Promise<void> {
    if (this.refused(ref)) return;
    const what = ref.entry.type === 'ReJSON-RL' ? 'JSON value' : ref.entry.type === 'zset' ? 'sorted set' : ref.entry.type;
    const choice = await vscode.window.showWarningMessage(
      `Delete the key ${ref.entry.name} from db${ref.database}?`,
      {
        modal: true,
        detail: `The ${what} and everything in it is removed from the server (UNLINK). This can’t be undone. Other keys aren’t affected.${ref.entry.ttlMs >= 0 ? ` It would expire in ${ttlText(ref.entry.ttlMs).slice(4)} anyway.` : ''}`,
      },
      'Delete Key',
    );
    if (choice !== 'Delete Key') return;
    await this.run(ref, (d) => d.deleteKey(ref.database, ref.entry.key), `Deleted ${ref.entry.name}.`);
    if (this.views.showing(ref.connectionId, ref.database, ref.entry.key)) await this.views.show(ref);
  }

  /** New Key…: type → name → first value (and field / score); created only if the name is free. */
  async create(connectionId: string, database: number, node?: RedisDatabaseNode): Promise<void> {
    if (this.refused({ connectionId })) return;
    const title = `New Key · db${database}`;
    const step = (n: number, of: number) => `${title} (${n}/${of})`;
    const picked = await vscode.window.showQuickPick(NEW_KEY_TYPES, { title, placeHolder: 'Type of the new key', ignoreFocusOut: true });
    if (!picked) return;
    const steps = picked.type === 'zset' || picked.type === 'hash' ? 4 : 3;
    const ask = (n: number, prompt: string, check: (v: string) => string | undefined, placeHolder?: string) =>
      vscode.window.showInputBox({ title: step(n, steps), prompt, placeHolder, ignoreFocusOut: true, validateInput: check });
    const name = await ask(2, 'Key name. A key with this name must not exist yet.', nameProblem, 'app:user:1');
    if (name === undefined) return;
    let value: NewKey;
    const noCheck = (v: string) => (utf8(v).length > 10_000_000 ? 'Too long to type here: use the command editor.' : undefined);
    switch (picked.type) {
      case 'string':
      case 'list': {
        const v = await ask(3, picked.type === 'string' ? 'Value (may be empty). Enter creates the key.' : 'First element (may be empty). Enter creates the key.', noCheck);
        if (v === undefined) return;
        value = { type: picked.type, value: utf8(v) };
        break;
      }
      case 'hash': {
        const field = await ask(3, 'First field name.', nameProblem);
        if (field === undefined) return;
        const v = await ask(4, `Value of ${field} (may be empty). Enter creates the key.`, noCheck);
        if (v === undefined) return;
        value = { type: 'hash', field: utf8(field), value: utf8(v) };
        break;
      }
      case 'set': {
        const member = await ask(3, 'First member. Enter creates the key.', nameProblem);
        if (member === undefined) return;
        value = { type: 'set', member: utf8(member) };
        break;
      }
      case 'zset': {
        const member = await ask(3, 'First member.', nameProblem);
        if (member === undefined) return;
        const score = await ask(4, `Score of ${member}: a number, inf or -inf. Enter creates the key.`, (v) => (SCORE.test(v.trim()) ? undefined : 'A number, inf or -inf.'), '1');
        if (score === undefined) return;
        value = { type: 'zset', member: utf8(member), score: score.trim() };
        break;
      }
    }
    const key = utf8(name);
    const done = await this.run({ connectionId, database, node }, (d) => d.createKey(database, key, value), `Created ${name} in db${database}.`);
    if (done) await this.views.show({ connectionId, database, entry: { key, name, type: value.type, ttlMs: -1 } });
  }

  /** Read-only connections never change keys (also checked by the driver). */
  private refused(ref: { connectionId: string }): boolean {
    if (!this.manager.get(ref.connectionId)?.readOnly) return false;
    void vscode.window.showErrorMessage('This connection is read-only, so DB Deck doesn’t change its keys.');
    return true;
  }

  /** Runs one write, then reads the database's keys again (also after a failure: the key may have gone). */
  private async run(
    ref: { connectionId: string; database: number; node?: RedisDatabaseNode },
    work: (driver: Awaited<ReturnType<ConnectionManager['getKeyValueDriver']>>) => Promise<void>,
    done: string,
  ): Promise<boolean> {
    let ok = false;
    try {
      await work(await this.manager.getKeyValueDriver(ref.connectionId));
      ok = true;
      void vscode.window.showInformationMessage(done);
    } catch (err) {
      void vscode.window.showErrorMessage(errorMessage(err));
    }
    this.reloadDatabase(ref.connectionId, ref.database, ref.node);
    return ok;
  }
}

const SCORE = /^[+-]?(inf|(\d+\.?\d*|\.\d+)(e[+-]?\d+)?)$/i;

function nameProblem(v: string): string | undefined {
  if (v === '') return 'Type a name.';
  if (utf8(v).length > MAX_NAME_BYTES) return 'Too long to type here: use the command editor.';
  return undefined;
}
