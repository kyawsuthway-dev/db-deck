// A Redis key's value in the Results panel (phase 4, decisions R5–R6; editing phase 5, K2–K5): the first 10,000
// elements with a header line (type, size, TTL, memory). Strings, hashes, lists, sets and sorted sets are edited in
// the grid; Save shows the in-grid confirmation, and Apply writes through `applyKeyChanges` (WATCH + the originals
// checked, one MULTI / EXEC). QueryController owns it and hands it the panel's requests while a key is on screen.
import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { errorMessage } from '../drivers/common';
import type { KeyChange, KeyContent, KeyEntry, RunOptions, StatementResult } from '../types';
import type { ResultsPanel, ResultsRequest, TableViewState } from '../views/ResultsPanel';
import { buildKeyChanges, describeKeyChanges, editableType, editLayout, InvalidKeyChanges, KeyConflict, readOnlyReason, reviewKeyCommands } from './changes';
import { header } from './keyGroups';

/** The command a key's view stands for, shown as the result's header (what you'd type to read it). */
const READ_COMMAND: Record<string, string> = {
  string: 'GET',
  hash: 'HSCAN',
  set: 'SSCAN',
  list: 'LRANGE',
  zset: 'ZRANGE',
  stream: 'XRANGE',
  'ReJSON-RL': 'JSON.GET',
};

const REVIEW = {
  label: 'Commands',
  note: 'For review only. DB Deck first checks (under WATCH) that every value it changes is still as it was read, then sends these in one MULTI / EXEC; if anything changed, nothing is written. Running this text yourself skips that check.',
};

/** A key to show: from the tree, or after a key action. */
export interface KeyTarget {
  connectionId: string;
  database: number;
  entry: KeyEntry;
}

interface KeyView extends KeyTarget {
  label: string;
  /** The key as read for the page on screen (with the exact bytes edits are matched against). */
  content?: KeyContent;
}

/** Changes waiting for Apply in the grid's confirmation. */
interface PreparedSave {
  token: string;
  view: KeyView;
  content: KeyContent;
  /** The page it was prepared on: if other results replace it, the save is void. */
  shown: object;
  changes: KeyChange[];
  summary: string;
}

/** QueryController.showReadResult: confirms discarding pending edits, then runs `work` in turn and shows it. */
type ShowRead = (
  connectionId: string,
  title: string,
  text: string,
  work: (options: RunOptions) => Promise<StatementResult[]>,
  state?: () => TableViewState | undefined,
) => Promise<void>;

export class KeyViews implements vscode.Disposable {
  private view?: KeyView;
  private prepared?: PreparedSave;
  private saving = false;
  private readonly panelClosed: vscode.Disposable;
  private readonly changed = new vscode.EventEmitter<{ connectionId: string; database: number }>();
  /** A save removed a key (its last element was deleted): the tree reads that database again. */
  readonly onDidRemoveKey = this.changed.event;

  constructor(
    private readonly manager: ConnectionManager,
    private readonly panel: ResultsPanel,
    private readonly showRead: ShowRead,
    /** Forgets the grid's pending edits (QueryController keeps their count). */
    private readonly clearPending: () => void,
  ) {
    this.panelClosed = panel.onDidClose(() => this.close());
  }

  get active(): boolean {
    return !!this.view;
  }

  /** The key on screen, if it's this one (key actions show it again). */
  showing(connectionId: string, database: number, key: Uint8Array): boolean {
    const v = this.view;
    return !!v && v.connectionId === connectionId && v.database === database && Buffer.compare(Buffer.from(v.entry.key), Buffer.from(key)) === 0;
  }

  /** Another view (a query, a table, a collection) took the panel. */
  close(): void {
    this.view = undefined;
    this.prepared = undefined;
  }

  dispose(): void {
    this.close();
    this.panelClosed.dispose();
    this.changed.dispose();
  }

  async show(target: KeyTarget): Promise<void> {
    const { connectionId, database, entry } = target;
    const connection = this.manager.get(connectionId)?.name ?? '';
    const view: KeyView = { connectionId, database, entry, label: `${entry.name} · db${database} · ${connection}` };
    const text = `${READ_COMMAND[entry.type] ?? 'TYPE'} ${quoted(entry.name)}`;
    await this.showRead(
      connectionId,
      view.label,
      text,
      async () => {
        const started = Date.now();
        const content = await (await this.manager.getKeyValueDriver(connectionId)).readKey(database, entry.key);
        // showRead closed the previous view before this ran; this one is on screen from now.
        view.content = content;
        view.entry = { ...entry, type: content.type, ttlMs: content.ttlMs };
        this.view = view;
        const result: StatementResult = {
          sql: text,
          columns: content.columns,
          rows: content.rows,
          truncated: content.truncated,
          messages: [header(content), ...(content.messages ?? [])],
          durationMs: Date.now() - started,
        };
        return [result];
      },
      () => (this.view === view && view.content?.columns.length ? this.state(view, view.content) : undefined),
    );
  }

  /** Requests from the panel while a key is on screen; anything else is ignored. */
  handle(request: Exclude<ResultsRequest, { type: 'ready' }>): void {
    const view = this.view;
    if (!view) return;
    switch (request.type) {
      case 'save':
        void this.prepare(view, request.changes);
        return;
      case 'applySave':
        void this.apply(request.token);
        return;
      case 'cancelSave':
        if (request.token === this.prepared?.token) this.prepared = undefined;
        return;
      default:
        return;
    }
  }

  /** Why this key can't be edited, or undefined when it can. */
  private editReason(view: KeyView, content: KeyContent): string | undefined {
    if (this.manager.get(view.connectionId)?.readOnly) return 'This connection is read-only.';
    if (!editableType(content.type)) return readOnlyReason(content.type);
    return undefined;
  }

  private state(view: KeyView, content: KeyContent): TableViewState {
    const reason = this.editReason(view, content);
    const layout = reason ? undefined : editLayout(content);
    return {
      offset: 0,
      pageSize: content.rows.length,
      hasMore: false,
      orderedByKey: true,
      hints: { columns: [], operators: [] },
      edit: layout ? { key: layout.key, readOnly: layout.readOnly } : { reason: reason! },
      hidden: [],
      types: {},
      keyView: layout ? { rows: layout.rows, locked: layout.locked, newCells: layout.newCells, note: layout.note } : { rows: false, locked: [], newCells: {}, note: '' },
    };
  }

  private async prepare(view: KeyView, input: unknown): Promise<void> {
    if (this.saving) return;
    this.prepared = undefined;
    const shown = this.panel.lastResults();
    const content = view.content;
    if (!shown?.table || shown.results[0]?.error || this.view !== view || !content) return;
    const reason = this.editReason(view, content);
    if (reason) {
      void vscode.window.showErrorMessage(reason);
      return;
    }
    let changes: KeyChange[];
    try {
      changes = buildKeyChanges(input, content);
    } catch (err) {
      void vscode.window.showErrorMessage(err instanceof InvalidKeyChanges ? err.message : errorMessage(err));
      return;
    }
    if (!changes.length) {
      void vscode.window.showInformationMessage('There are no changes to save.');
      return;
    }
    const summary = describeKeyChanges(content.type, changes);
    const token = randomUUID();
    this.prepared = { token, view, content, shown, changes, summary };
    const removed = changes.filter((c) => c.kind === 'hdel' || c.kind === 'ldel' || c.kind === 'srem' || c.kind === 'zrem').length;
    const adds = changes.some((c) => c.kind === 'rpush' || c.kind === 'sadd' || (c.kind === 'hset' && !c.original) || (c.kind === 'zadd' && !c.original));
    const emptied = !adds && content.length !== undefined && removed >= content.length;
    const detail = [
      'If any value DB Deck changes was changed since the key was read, nothing is saved. All changes are written in one MULTI / EXEC.',
      emptied ? 'This removes every element, so Redis deletes the key.' : '',
      content.ttlMs >= 0 ? 'The key’s TTL is kept.' : '',
    ]
      .filter(Boolean)
      .join(' ');
    this.panel.confirmSave(token, `Apply ${summary} to ${view.entry.name}?`, detail, reviewKeyCommands(view.entry.key, changes), REVIEW);
  }

  private async apply(token: unknown): Promise<void> {
    const prepared = this.prepared;
    if (this.saving || !prepared || typeof token !== 'string' || token !== prepared.token) return;
    this.prepared = undefined;
    const { view, content } = prepared;
    if (this.panel.lastResults() !== prepared.shown || this.view !== view) {
      this.panel.closeConfirm();
      return;
    }
    // The connection may have been made read-only since the confirmation was shown.
    const reason = this.editReason(view, content);
    if (reason) {
      this.panel.closeConfirm();
      void vscode.window.showErrorMessage(reason);
      return;
    }
    this.saving = true;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Saving changes to ${view.entry.name}…` }, async () =>
        (await this.manager.getKeyValueDriver(view.connectionId)).applyKeyChanges(view.database, view.entry.key, content.type, prepared.changes),
      );
      this.clearPending();
      void vscode.window.showInformationMessage(`Saved ${prepared.summary} to ${view.entry.name}.`);
      await this.show(view);
      if (this.view?.content?.type === 'none') this.changed.fire({ connectionId: view.connectionId, database: view.database });
    } catch (err) {
      this.panel.closeConfirm();
      if (err instanceof KeyConflict) {
        // Pending edits stay, so the user can decide: show the key again (losing them) or keep them for now.
        const again = await vscode.window.showErrorMessage(err.message, 'Discard Changes and Show Again');
        if (again && this.view === view) {
          this.clearPending();
          await this.show(view);
        }
      } else {
        void vscode.window.showErrorMessage(`Save failed: ${errorMessage(err)}`);
      }
    } finally {
      this.saving = false;
    }
  }
}

/** A key name as redis-cli would need it typed. */
function quoted(name: string): string {
  return /^[^\s"'\\]+$/.test(name) ? name : `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}
