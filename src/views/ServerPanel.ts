import * as vscode from 'vscode';
import type { ConnectionManager } from '../connectionManager';
import { errorMessage, formatDuration } from '../drivers/common';
import { DB_KINDS, SERVER_TOOLS, typeLabel } from '../drivers';
import type { ServerItem, ServerProcess, SlowLogEntry } from '../types';
import { FormPanel, FormTabs } from './FormPanel';

export type ServerTab = 'status' | 'processes' | 'settings' | 'slowlog';

/** Messages to the Server panel (src/webview/serverView.ts). */
export type ServerMessage =
  | {
      type: 'init';
      title: string;
      detail: string;
      logo?: { light: string; dark: string };
      /** Whether the database has sessions to list (SERVER_TOOLS). */
      processes: boolean;
      /** Cancel Query / End Session are offered (off on read-only connections). */
      canEnd: boolean;
      /** Cancel Query is offered (SERVER_TOOLS.cancelQuery; SQL Server can only end a session). */
      canCancel: boolean;
      /** End Session is offered (MongoDB has operations, not sessions). */
      canTerminate: boolean;
      /** What a process is called ("session", "operation") and the cancel button's label ("Cancel Query", "Kill Op"). */
      noun: string;
      cancelLabel: string;
      /** The End Session button's label ("Kill Client" for Redis). */
      endLabel: string;
      /** A Slow Log tab (SERVER_TOOLS.slowLog). */
      slowLog: boolean;
    }
  | { type: 'status'; items: ServerItem[] }
  | { type: 'settings'; items: ServerItem[] }
  | { type: 'processes'; items: ServerProcess[] }
  | { type: 'slowlog'; items: SlowLogEntry[] }
  | { type: 'loading'; tab: ServerTab }
  | { type: 'error'; tab: ServerTab; text: string }
  /** After Cancel Query / End Session. */
  | { type: 'notice'; text: string; tone: 'info' | 'error' };

/** Messages from the Server panel. Untrusted: a session id must be one the extension itself listed. */
export type ServerRequest = { type: 'ready' } | { type: 'refresh'; tab: ServerTab } | { type: 'end'; id: string; how: 'cancel' | 'terminate' };

const TABS: ServerTab[] = ['status', 'processes', 'settings', 'slowlog'];

/** Server…: one panel per connection, with the server's status, sessions and settings. */
export class ServerPanels implements vscode.Disposable {
  private readonly panels = new FormTabs<ServerPanel>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly manager: ConnectionManager,
  ) {}

  open(connectionId: string): void {
    const config = this.manager.get(connectionId);
    if (!config || !SERVER_TOOLS[config.type].tools) return;
    this.panels.open(connectionId, () => new ServerPanel(this.extensionUri, this.manager, connectionId));
  }

  dispose(): void {
    this.panels.dispose();
  }
}

class ServerPanel extends FormPanel<ServerMessage> {
  /** The sessions last sent to the page: Cancel / End only act on one of these. */
  private sessions: ServerProcess[] = [];
  /** Each tab's load gets a number; an older load's answer is dropped. */
  private readonly loads: Record<ServerTab, number> = { status: 0, processes: 0, settings: 0, slowlog: 0 };

  constructor(
    extensionUri: vscode.Uri,
    private readonly manager: ConnectionManager,
    private readonly connectionId: string,
  ) {
    super(extensionUri, 'dbDeck.server', `Server: ${manager.get(connectionId)?.name ?? ''}`, 'serverView');
  }

  protected async onMessage(msg: Record<string, unknown>): Promise<void> {
    const config = this.manager.get(this.connectionId);
    if (!config || !SERVER_TOOLS[config.type].tools) return;
    const tools = SERVER_TOOLS[config.type];
    if (msg.type === 'ready') {
      const kind = DB_KINDS.find((k) => k.type === config.type);
      this.post({
        type: 'init',
        title: 'Server',
        detail: `${config.name} · ${typeLabel(config.type)}`,
        logo: kind && this.logo(kind.logo),
        processes: tools.processes,
        canEnd: tools.processes && !config.readOnly,
        canCancel: tools.cancelQuery,
        canTerminate: tools.endSession,
        noun: tools.noun,
        cancelLabel: tools.cancelLabel,
        endLabel: tools.endLabel,
        slowLog: tools.slowLog,
      });
      for (const tab of TABS) if (offered(tab, tools)) void this.load(tab);
    } else if (msg.type === 'refresh' && TABS.includes(msg.tab as ServerTab)) {
      const tab = msg.tab as ServerTab;
      if (offered(tab, tools)) await this.load(tab);
    } else if (msg.type === 'end' && (msg.how === 'cancel' || msg.how === 'terminate') && typeof msg.id === 'string') {
      await this.end(msg.id, msg.how);
    }
  }

  private async load(tab: ServerTab): Promise<void> {
    const token = ++this.loads[tab];
    this.post({ type: 'loading', tab });
    try {
      const driver = await this.manager.getTools(this.connectionId);
      if (tab === 'status') {
        const items = await driver.serverStatus();
        if (token === this.loads[tab]) this.post({ type: 'status', items });
      } else if (tab === 'settings') {
        const items = await driver.serverSettings();
        if (token === this.loads[tab]) this.post({ type: 'settings', items });
      } else if (tab === 'slowlog') {
        if (!driver.slowLog) throw new Error('This database has no slow log.');
        const items = await driver.slowLog();
        if (token === this.loads[tab]) this.post({ type: 'slowlog', items });
      } else {
        const items = await driver.listProcesses();
        if (token !== this.loads[tab]) return;
        this.sessions = items;
        this.post({ type: 'processes', items });
      }
    } catch (err) {
      if (token === this.loads[tab]) this.post({ type: 'error', tab, text: errorMessage(err) });
    }
  }

  /** Cancel Query / End Session, after a modal that names the session. Checked again here, not only in the page. */
  private async end(id: string, how: 'cancel' | 'terminate'): Promise<void> {
    const config = this.manager.get(this.connectionId);
    if (!config || !SERVER_TOOLS[config.type].processes) return;
    const tools = SERVER_TOOLS[config.type];
    if (how === 'cancel' && !tools.cancelQuery) return;
    if (how === 'terminate' && !tools.endSession) return;
    if (config.readOnly) {
      this.post({ type: 'notice', text: `This connection is read-only: DB Deck doesn’t ${(how === 'cancel' ? tools.cancelLabel : tools.endLabel).toLowerCase()} through it.`, tone: 'error' });
      return;
    }
    const session = this.sessions.find((s) => s.id === id);
    if (!session) return;
    const who = [session.user, session.database].filter(Boolean).join('@');
    const running = session.seconds !== undefined ? `, running ${formatDuration(session.seconds)}` : '';
    const query = session.query.replace(/\s+/g, ' ').trim();
    const what = `${who || 'unknown user'}${running}${query ? `: ${query.length > 120 ? `${query.slice(0, 120)}…` : query}` : ''}`;
    const own = session.own ? ' This is one of DB Deck’s own connections.' : '';
    const [question, detail, action] =
      how === 'cancel'
        ? tools.noun === 'session'
          ? [`Cancel the query in session ${id}?`, `${what}\n\nThe running statement stops with an error; the session stays open.${own}`, tools.cancelLabel]
          : [`${tools.cancelLabel} ${id}?`, `${what}\n\nThe ${tools.noun} stops with an error; the client stays connected.${own}`, tools.cancelLabel]
        : tools.noun === 'session'
          ? [`End session ${id}?`, `${what}\n\nThe session is disconnected and its open transaction is rolled back.${own}`, tools.endLabel]
          : [`${tools.endLabel} ${id}?`, `${what}\n\nThe ${tools.noun} is disconnected; a transaction it started (MULTI) is dropped. Its keys aren’t affected.${own}`, tools.endLabel];
    const choice = await vscode.window.showWarningMessage(question, { modal: true, detail }, action);
    if (choice !== action) return;
    try {
      await (await this.manager.getTools(this.connectionId)).endProcess(id, how);
      const done = how === 'terminate' ? (tools.noun === 'session' ? `Ended session ${id}.` : `Disconnected ${tools.noun} ${id}.`) : tools.noun === 'session' ? `Asked session ${id} to cancel its query.` : `Asked the server to stop ${tools.noun} ${id}.`;
      this.post({ type: 'notice', text: done, tone: 'info' });
    } catch (err) {
      this.post({ type: 'notice', text: errorMessage(err), tone: 'error' });
    }
    await this.load('processes');
  }
}

/** Whether the panel shows this tab for the database (SERVER_TOOLS). */
function offered(tab: ServerTab, tools: (typeof SERVER_TOOLS)[keyof typeof SERVER_TOOLS]): boolean {
  return tab === 'processes' ? tools.processes : tab === 'slowlog' ? tools.slowLog : true;
}
