import { create } from 'zustand';
import type {
  AppSettings,
  AskTurn,
  Connection,
  ConnectionGroup,
  EnvKind,
  EnvSet,
  SchemaSnapshot,
  Engine,
  StoreSnapshot,
} from '@shared/types';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { HistoryEntry, RunRecord, SavedQuery } from '@shared/history';
import {
  blankBinding,
  clearValue,
  forgetConnection,
  upsertBinding,
  withValue,
  type ParamBinding,
  type ParamScope,
  type ParamSlot,
} from '@shared/params';
import {
  bufferLabel,
  buffersFor,
  CLOSED_KEPT,
  closes,
  nextBufferKey,
  ownsBuffer,
  rememberClosed,
  type ClosedBuffer,
  type CloseWhich,
} from '@shared/buffers';
import { copyName } from '@shared/copyName';
import { SAMPLE_ENVS, SAMPLE_SET_NAME, sampleEnvOf } from '@shared/sample';
import type { RepoLinkOwner } from '@shared/overcliHandoff';
import type { SettingsSection } from './SettingsSheet';

/// Selectors that derive a list must never build a fresh array on every
/// call — zustand compares by reference, so `[]` inline re-renders the
/// subscriber forever. Return this instead.
const EMPTY: readonly never[] = [];
export function emptyList<T>(): readonly T[] {
  return EMPTY as readonly T[];
}

export type Sheet =
  | { kind: 'about' }
  /// `section` scrolls to one part, for a link that means one idea.
  | { kind: 'basics'; section?: 'branches' }
  | { kind: 'shortcuts' }
  /// `section` opens Settings on one pane, for a link that means one setting.
  | { kind: 'settings'; section?: SettingsSection }
  /// `found` is a server the welcome screen already discovered, so the form
  /// opens with its engine, host and port filled rather than asking again.
  | { kind: 'newConnection'; found?: { engine: Engine; host: string; port: number; version?: string } }
  | { kind: 'importConnections' }
  /// `failure` is the error from a connect attempt made outside the form,
  /// so the form opens already showing what went wrong and how to fix it.
  | { kind: 'editConnection'; id: string; failure?: string }
  /// `suggested` pre-ticks members the app thinks are one database — the
  /// set-up hint in the sidebar. Still a form: nothing is saved until Create.
  | { kind: 'newEnvSet'; suggested?: { name: string; memberIds: string[]; baselineId: string } }
  | { kind: 'editEnvSet'; id: string }
  | { kind: 'pickTables'; connectionId: string }
  /// Seed for a ticket. See seedStore.ts.
  | { kind: 'seed'; connectionId: string }
  | { kind: 'baseline'; connectionId: string }
  | { kind: 'tickets' }
  /// Everything about agents: connecting one, who is connected, which
  /// connections they read and what they did; `briefing` opens on what
  /// they are told about `connectionId`.
  | { kind: 'agents'; connectionId?: string; tab?: 'overview' | 'briefing' };

export interface ConfirmRequest {
  title: string;
  body: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm(): void | Promise<void>;
}

export interface Toast {
  id: string;
  text: string;
  tone: 'info' | 'error';
}

interface State {
  ready: boolean;
  connections: Connection[];
  groups: ConnectionGroup[];
  envSets: EnvSet[];
  settings: AppSettings;

  /// Which connection or env set the main pane is showing. Exactly one is
  /// set; an env set selection is what turns a query into a fan-out.
  selection: { kind: 'connection'; id: string } | { kind: 'envSet'; id: string } | null;

  /// Introspected catalog per connection. Drives editor completion and the
  /// schema tree; fetched once per connection and reused.
  schemas: Record<string, SchemaSnapshot | undefined>;
  schemaLoading: Record<string, boolean>;
  /// Why the catalog could not be read, per connection. Silently swallowing
  /// this made a broken schema look exactly like a working one with no
  /// completions.
  schemaError: Record<string, string | undefined>;
  /// The last failed attempt to OPEN each connection, verbatim from the
  /// driver. Kept apart from schemaError: "couldn't reach the server" and
  /// "reached it, couldn't read the catalog" have different fixes, and the
  /// first used to be reported as the second ("no schema — retry").
  connectError: Record<string, string | undefined>;
  /// Every schema/database the connection could switch to, and which one is
  /// currently active.
  schemaList: Record<string, string[]>;
  /// Editor text per buffer key, mirrored from disk. A connection has one
  /// tab by default and as many as you open — see src/shared/buffers.ts for
  /// how the keys are shaped.
  buffers: Record<string, string>;
  /// Which of a connection's tabs is in front, per connection id.
  activeBuffer: Record<string, string>;
  /// The schema each tab was last written against, per buffer key.
  ///
  /// The server has exactly one — `USE db` / `set search_path` is session
  /// state on the single connection every tab shares — so this is not a
  /// per-tab session. It is what the tab ASKS FOR when you switch to it,
  /// which is the useful half: a query written against acme_dm lands you
  /// back on acme_dm instead of running against whatever the last tab left
  /// the session on.
  bufferSchema: Record<string, string>;
  /// Closed query tabs, newest last — see StoreSnapshot.closedBuffers.
  closedBuffers: ClosedBuffer[];
  /// Ask threads per connection, loaded from disk and written back after
  /// every turn. They used to live inside the panel, which meant closing it
  /// threw the conversation away — and there was no way to look up what you
  /// asked yesterday.
  askThreads: Record<string, AskTurn[]>;
  /// Durable statement history, newest first. Owned by main — the renderer
  /// holds a copy for rendering and never folds a run into it itself, so
  /// two windows cannot each write a different array over the other.
  history: HistoryEntry[];
  savedQueries: SavedQuery[];
  activeSchema: Record<string, string>;
  /// Which connections are actually alive right now. Pushed from main —
  /// absent means "not connected", which is the common case.
  connState: Record<string, 'open' | 'closed' | 'error'>;
  /// Open transactions, pushed from main — including when the idle timeout
  /// rolls one back without anyone asking.
  txnState: Record<string, { open: boolean; statements: number; expiresAt: number | null }>;
  /// When the server last refused a write on this connection, so the
  /// read-only toggle can draw attention to itself. A timestamp rather than
  /// a boolean: the pulse has to be able to fire again for the same
  /// connection.
  writeBlockedAt: Record<string, number>;

  /// Remembered values for placeholders in pasted SQL, keyed by slot —
  /// see src/shared/params.ts. One library for the app; the per-environment
  /// and per-connection answers live inside each binding.
  params: ParamBinding[];

  sheet: Sheet | null;
  paletteOpen: boolean;
  toasts: Toast[];
  confirm: ConfirmRequest | null;

  hydrate(): Promise<void>;
  /// Set one slot's value in one layer — the default, this environment, or
  /// this connection. Creates the binding if the slot has never been
  /// filled in.
  setParamValue(
    slot: ParamSlot,
    text: string,
    scope: ParamScope,
    target: { connectionId?: string; env?: EnvKind },
  ): void;
  /// Change how a slot's text is read (auto, text, number, …).
  setParamType(slot: ParamSlot, type: ParamBinding['type']): void;
  /// Drop one override, falling back to the layer beneath it.
  clearParamValue(
    key: string,
    scope: ParamScope,
    target: { connectionId?: string; env?: EnvKind },
  ): void;
  /// Forget a slot entirely, overrides included.
  forgetParam(key: string): void;
  /// The one write path for the library — state and disk together, so no
  /// caller can update one without the other.
  writeParams(params: ParamBinding[]): void;
  setSheet(sheet: Sheet | null): void;
  setPaletteOpen(open: boolean): void;
  select(selection: State['selection']): void;
  toggleSidebar(): void;
  saveSettings(patch: Partial<AppSettings>): void;
  addConnection(
    draft: Omit<Connection, 'id'>,
    password: string | null,
  ): Promise<{ ok: boolean; serverVersion?: string; error?: string }>;
  removeConnection(id: string): Promise<void>;
  /// Copy an existing connection into a new one. Nothing connects: a
  /// duplicate exists to be changed — a different database, a different
  /// host — and opening a second session against the place you are about to
  /// stop pointing at is work nobody asked for.
  ///
  /// `draft` lets the connection form hand over what is on screen, so
  /// duplicating from an open dialog copies what you have typed and leaves
  /// the original untouched. Omitted, the saved record is copied verbatim.
  /// Returns the new connection's id.
  duplicateConnection(
    id: string,
    draft?: Omit<Connection, 'id'>,
    password?: string | null,
  ): Promise<string | null>;
  importConnections(items: Array<Omit<Connection, 'id'> & { sourceId?: string }>): Promise<number>;
  updateConnection(
    id: string,
    patch: Partial<Connection>,
    password: { source: 'stored'; value: string } | { source: 'clear' } | null,
  ): Promise<{ ok: boolean; serverVersion?: string; error?: string }>;
  askConfirm(request: ConfirmRequest | null): void;
  /// Add one turn to a connection's Ask thread, and persist it.
  appendAskTurn(connectionId: string, turn: AskTurn): void;
  /// Forget a connection's thread, on the user's say-so only.
  clearAskThread(connectionId: string): void;
  /// Pin or unpin a table into this connection's AI context. Deliberately
  /// NOT updateConnection: that reconnects, and dropping the session to
  /// change what goes in a prompt would be an absurd price for a checkbox.
  togglePinnedTable(connectionId: string, qualified: string): void;
  /// Fold a schema out of the table explorer, or bring it back. Same reason
  /// as togglePinnedTable for not going through updateConnection: what you
  /// want to LOOK at is not worth dropping the session over.
  toggleHiddenSchema(connectionId: string, schema: string): void;
  /// Bring every hidden schema back at once — the way out of having hidden
  /// the one you actually needed.
  showAllSchemas(connectionId: string): void;

  /// Environment sets: the same logical database in several places. Created
  /// and edited here rather than by hand-editing a config file, which is
  /// what "the + button opens a placeholder" amounted to.
  setConnectError(connectionId: string, error: string | undefined): void;
  setConnState(connectionId: string, state: 'open' | 'closed' | 'error'): void;
  /// Replace what the window believes about every connection with what main
  /// actually has open. Called once on mount: the pushes that built this up
  /// happened before this renderer existed.
  seedConnStates(openIds: string[]): void;
  flagWriteBlocked(connectionId: string): void;
  setTxnState(
    connectionId: string,
    txn: { open: boolean; statements: number; expiresAt: number | null },
  ): void;
  /// Returns the refusal, so the caller can show it where the user is
  /// looking rather than in a toast they may miss.
  setWrites(connectionId: string, enabled: boolean, confirm?: string): Promise<string | null>;
  /// Same contract as setWrites, for `overdb serve --mcp`.
  setMcpExposed(connectionId: string, exposed: boolean, confirm?: string): Promise<string | null>;
  /// Main has recorded a publish to the org; mirror it for the agent mark.
  markPublished(connectionId: string, at: string): void;
  setTxnMode(connectionId: string, mode: 'auto' | 'manual'): Promise<void>;
  endTransaction(connectionId: string, action: 'commit' | 'rollback'): Promise<void>;
  /// Pin either kind of thing — a connection or a set. Both land in the
  /// same section, because "what I am working with" is one list.
  togglePin(kind: 'connection' | 'envSet', id: string): Promise<void>;
  saveEnvSet(draft: {
    id?: string;
    name: string;
    memberIds: string[];
    baselineId: string;
    memberSchemas?: Record<string, string>;
  }): Promise<void>;
  /// Link a connection or env set to the repo(s) that use it, for handing
  /// findings to overcli. Saved without reconnecting, like the pins.
  linkRepos(owner: RepoLinkOwner, repoPaths: string[]): Promise<void>;
  /// Change one owner's repo links: which repos, which schemas each one's
  /// code uses, and where a base recipe is saved.
  editRepoLinks(
    owner: RepoLinkOwner,
    fn: (cur: { repoPaths: string[]; repoSchemas: Record<string, string[]>; recipeRepo?: string }) => {
      repoPaths: string[];
      repoSchemas: Record<string, string[]>;
      recipeRepo?: string;
    },
  ): Promise<void>;
  /// The drift view's own settings for a set, saved as they change.
  setDriftPrefs(id: string, patch: Pick<EnvSet, 'ignoreTables' | 'baselineOnly'>): Promise<void>;
  removeEnvSet(id: string): Promise<void>;
  loadSchema(connectionId: string, opts?: { force?: boolean }): Promise<void>;
  /// Fold one completed run into the durable history. Main does the fold
  /// and hands back the result — see StoreSnapshot.history.
  recordRun(run: RunRecord): Promise<void>;
  clearHistory(): Promise<void>;
  /// Name a statement and keep it. Returns the saved query, so the caller
  /// can put the cursor in its name.
  saveQuery(query: Omit<SavedQuery, 'id' | 'createdAt' | 'updatedAt'>): Promise<SavedQuery>;
  updateSavedQuery(id: string, patch: Partial<Omit<SavedQuery, 'id' | 'createdAt'>>): Promise<void>;
  deleteSavedQuery(id: string): Promise<void>;
  loadSchemaList(connectionId: string): Promise<void>;
  setBuffer(key: string, text: string): void;
  /// Opens an empty tab on a connection and switches to it.
  /// Returns the new tab's key, so a caller can put something in it.
  newBuffer(connectionId: string): string;
  /// Closes these tabs and remembers them for `reopenBuffer`. Closing every
  /// one leaves a blank tab — a connection always has somewhere to type.
  closeBuffers(connectionId: string, keys: string[]): void;
  /// Closes the way a tab's × does — asking first, once, when there is a
  /// query in any of them. Without a key, the tab in front.
  closeBufferAsking(connectionId: string, key?: string, which?: CloseWhich): void;
  /// Brings back the tab closed last on this connection.
  reopenBuffer(connectionId: string): void;
  selectBuffer(connectionId: string, key: string): void;
  applyBufferSchema(connectionId: string, key: string): Promise<void>;
  persistBufferState(): void;
  switchSchema(connectionId: string, name: string): Promise<void>;
  syncSchema(connectionId: string): Promise<void>;
  toast(text: string, tone?: Toast['tone']): void;
  dismissToast(id: string): void;
  /// Build the sample shop database and open it as an environment set —
  /// or go to the one already made. See src/main/sample.ts.
  openSample(): Promise<void>;
  /// Close a one-time suggestion for good. See AppSettings.dismissedHints.
  dismissHint(id: string): void;
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  connections: [],
  askThreads: {},
  history: [],
  savedQueries: [],
  groups: [],
  envSets: [],
  settings: { ...DEFAULT_SETTINGS },
  schemas: {},
  schemaLoading: {},
  schemaError: {},
  connectError: {},
  schemaList: {},
  buffers: {},
  activeBuffer: {},
  bufferSchema: {},
  closedBuffers: [],
  activeSchema: {},
  connState: {},
  txnState: {},
  writeBlockedAt: {},
  selection: null,
  params: [],
  sheet: null,
  paletteOpen: false,
  toasts: [],
  confirm: null,

  async hydrate() {
    const snapshot: StoreSnapshot = await window.overdb.invoke('store:load');
    set({
      ready: true,
      connections: snapshot.connections,
      groups: snapshot.groups,
      envSets: snapshot.envSets,
      settings: { ...DEFAULT_SETTINGS, ...snapshot.settings },
      buffers: snapshot.buffers ?? {},
      activeBuffer: snapshot.bufferState?.active ?? {},
      bufferSchema: snapshot.bufferState?.schema ?? {},
      closedBuffers: snapshot.closedBuffers ?? [],
      askThreads: snapshot.askThreads ?? {},
      history: snapshot.history ?? [],
      savedQueries: snapshot.savedQueries ?? [],
      params: snapshot.params ?? [],
    });
  },

  setParamValue(slot, text, scope, target) {
    const existing = get().params.find((b) => b.key === slot.key);
    // The label is refreshed from the slot on every write, so a value first
    // saved from a `?` that was labelled by guesswork picks up the real
    // name the moment the same slot is seen spelled out as `:clientName`.
    const base: ParamBinding = existing
      ? { ...existing, label: slot.label }
      : blankBinding(slot);
    get().writeParams(upsertBinding(get().params, withValue(base, text, scope, target)));
  },

  setParamType(slot, type) {
    const existing = get().params.find((b) => b.key === slot.key) ?? blankBinding(slot);
    get().writeParams(upsertBinding(get().params, { ...existing, type }));
  },

  clearParamValue(key, scope, target) {
    const existing = get().params.find((b) => b.key === key);
    if (!existing) return;
    get().writeParams(upsertBinding(get().params, clearValue(existing, scope, target)));
  },

  forgetParam(key) {
    get().writeParams(get().params.filter((b) => b.key !== key));
  },

  writeParams(params: ParamBinding[]) {
    set({ params });
    void window.overdb.invoke('store:saveParams', params);
  },

  setSheet(sheet) {
    set({ sheet });
  },

  setPaletteOpen(paletteOpen) {
    set({ paletteOpen });
  },

  select(selection) {
    set({ selection });
  },

  toggleSidebar() {
    get().saveSettings({ sidebarVisible: !get().settings.sidebarVisible });
  },

  saveSettings(patch) {
    const settings = { ...get().settings, ...patch };
    set({ settings });
    // Main debounces the disk write, so a resize drag firing this on
    // every mousemove costs one trailing write rather than dozens.
    void window.overdb.invoke('store:saveSettings', settings);
  },

  async addConnection(draft, password) {
    const id = crypto.randomUUID();
    const connection: Connection = { ...draft, id, lastOpenedAt: new Date().toISOString() };

    // The secret is written under the connection's id and never read back
    // here — the renderer's relationship to credentials is write-only.
    if (password) connection.secretRef = id;

    const connections = [...get().connections, connection];
    set({ connections });
    await window.overdb.invoke('store:saveConnections', connections);
    // After the save, not before: main binds a password to the endpoint of
    // the connection it is for, and until the save there is no connection.
    if (password) await window.overdb.invoke('conn:setSecret', { connectionId: id, value: password });

    // Connect immediately: an "added" connection that turns out to be
    // unreachable is worse than an error at the moment you typed it.
    const opened = await window.overdb.invoke('conn:open', id);
    if (opened.ok) set({ selection: { kind: 'connection', id } });
    return opened;
  },

  async duplicateConnection(id, draft, password) {
    const source = get().connections.find((c) => c.id === id);
    if (!source) return null;

    const newId = crypto.randomUUID();
    const {
      id: _id,
      // Deliberately not carried over. A pin is about where YOU want this
      // row; a thread is a conversation about the original; and a copy has
      // never been opened, whatever its source's history says.
      pinned: _pinned,
      lastOpenedAt: _lastOpenedAt,
      secretRef: _secretRef,
      // Both are deliberate arms — writes off by default, and handing an
      // agent a connection is an act. Neither should arrive by having been
      // true on the row you copied.
      writesEnabled: _writesEnabled,
      mcpExposed: _mcpExposed,
      // Sent to the org as the original; the copy never was.
      orgPublishedAt: _orgPublishedAt,
      ...base
    } = { ...source, ...(draft ?? {}) } as Connection;

    // The password follows the connection, which is the whole point — but
    // it does so inside main. A typed one wins, exactly as it does on save.
    let secretRef: string | undefined;
    if (base.secretSource === 'stored') {
      if (password) {
        // Written after the save below, for the reason addConnection gives.
        secretRef = newId;
      } else if (source.secretRef) {
        const copied = await window.overdb.invoke('conn:copySecret', {
          fromId: source.secretRef,
          toId: newId,
        });
        if (copied) secretRef = newId;
      }
    }

    const connection: Connection = {
      ...base,
      id: newId,
      name: copyName(base.name, get().connections.map((c) => c.name)),
      secretRef,
    };

    const connections = [...get().connections, connection];
    set({ connections });
    await window.overdb.invoke('store:saveConnections', connections);
    if (base.secretSource === 'stored' && password) {
      await window.overdb.invoke('conn:setSecret', { connectionId: newId, value: password });
    }
    return newId;
  },

  async removeConnection(id) {
    const conn = get().connections.find((c) => c.id === id);

    // Closes the live host and drops the stored credential. Done before the
    // record goes away, because afterwards there is nothing left to name it.
    await window.overdb.invoke('conn:deleteSecret', id);

    const connections = get().connections.filter((c) => c.id !== id);
    // A deleted connection must not linger as a dangling member id in a
    // group or env set — that would leave a set claiming three members and
    // showing two.
    const groups = get().groups.map((g) => ({
      ...g,
      connectionIds: g.connectionIds.filter((cid) => cid !== id),
    }));
    const envSets = get().envSets
      .map((e) => ({ ...e, memberIds: e.memberIds.filter((mid) => mid !== id) }))
      // An env set whose baseline is gone has nothing to diff against, and
      // one with no members has nothing to run. Both are dropped rather than
      // left in a state the UI would have to apologise for.
      .filter((e) => e.memberIds.length > 0 && e.memberIds.includes(e.baselineId));

    const selection = get().selection;
    const cleared =
      selection && 'id' in selection && selection.id === id ? null : selection;

    const buffers = { ...get().buffers };
    const bufferSchema = { ...get().bufferSchema };
    for (const key of Object.keys(buffers)) {
      if (ownsBuffer(id, key)) {
        delete buffers[key];
        delete bufferSchema[key];
      }
    }
    const activeBuffer = { ...get().activeBuffer };
    delete activeBuffer[id];
    const closedBuffers = get().closedBuffers.filter((c) => c.connectionId !== id);
    set({ connections, groups, envSets, selection: cleared, buffers, bufferSchema, activeBuffer, closedBuffers });
    // A placeholder value keyed to this connection goes with it. Nothing
    // could ever resolve it again, and it would be handed to the window on
    // every launch from now on.
    const params = forgetConnection(get().params, id);
    if (params.some((b, i) => b !== get().params[i])) get().writeParams(params);
    await Promise.all([
      window.overdb.invoke('store:saveConnections', connections),
      window.overdb.invoke('store:saveGroups', groups),
      window.overdb.invoke('store:saveEnvSets', envSets),
    ]);
    get().toast(`Removed ${conn?.name ?? 'connection'}.`);
  },

  togglePinnedTable(connectionId, qualified) {
    const connections = get().connections.map((c) => {
      if (c.id !== connectionId) return c;
      const have = c.pinnedTables ?? [];
      const next = have.includes(qualified)
        ? have.filter((t) => t !== qualified)
        : [...have, qualified];
      return { ...c, pinnedTables: next };
    });
    set({ connections });
    void window.overdb.invoke('store:saveConnections', connections);
  },

  async recordRun(run) {
    const history = await window.overdb.invoke('store:recordRun', run);
    set({ history });
  },

  async clearHistory() {
    await window.overdb.invoke('store:clearHistory');
    set({ history: [] });
  },

  async saveQuery(query) {
    const now = Date.now();
    const saved: SavedQuery = { ...query, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    const next = [saved, ...get().savedQueries];
    set({ savedQueries: next });
    await window.overdb.invoke('store:saveQueries', next);
    return saved;
  },

  async updateSavedQuery(id, patch) {
    const next = get().savedQueries.map((q) =>
      q.id === id ? { ...q, ...patch, updatedAt: Date.now() } : q,
    );
    set({ savedQueries: next });
    await window.overdb.invoke('store:saveQueries', next);
  },

  async deleteSavedQuery(id) {
    const next = get().savedQueries.filter((q) => q.id !== id);
    set({ savedQueries: next });
    await window.overdb.invoke('store:saveQueries', next);
  },

  toggleHiddenSchema(connectionId, schema) {
    const connections = get().connections.map((c) => {
      if (c.id !== connectionId) return c;
      const have = c.hiddenSchemas ?? [];
      const next = have.includes(schema)
        ? have.filter((s) => s !== schema)
        : [...have, schema];
      return { ...c, hiddenSchemas: next.length ? next : undefined };
    });
    set({ connections });
    void window.overdb.invoke('store:saveConnections', connections);
  },

  showAllSchemas(connectionId) {
    const connections = get().connections.map((c) =>
      c.id === connectionId ? { ...c, hiddenSchemas: undefined } : c,
    );
    set({ connections });
    void window.overdb.invoke('store:saveConnections', connections);
  },

  async updateConnection(id, patch, password) {
    if (password?.source === 'clear') {
      await window.overdb.invoke('conn:deleteSecret', id);
    }

    const before = get().connections.find((c) => c.id === id);
    const connections = get().connections.map((c) => (c.id === id ? { ...c, ...patch } : c));
    set({ connections });
    await window.overdb.invoke('store:saveConnections', connections);
    // The record first, then the password: main binds a stored password to
    // the host, port, user and tunnel of the connection AS SAVED, so typing
    // a new host and its password together has to land in this order or
    // the password is bound to the old host.
    if (password?.source === 'stored') {
      await window.overdb.invoke('conn:setSecret', { connectionId: id, value: password.value });
    }

    // Main keeps writes and agent access only while the connection points
    // where it did when they were turned on (src/main/store.ts settleArms),
    // so this row's copy of them may now be stale. Main's is the truth.
    const saved = (await window.overdb.invoke('store:load')).connections.find((c) => c.id === id);
    if (saved) {
      set((st) => ({
        connections: st.connections.map((c) =>
          c.id === id ? { ...c, writesEnabled: saved.writesEnabled, mcpExposed: saved.mcpExposed } : c,
        ),
      }));
      const dropped = [
        before?.writesEnabled && !saved.writesEnabled ? 'writes' : null,
        before?.mcpExposed && !saved.mcpExposed ? 'agent access' : null,
      ].filter(Boolean);
      if (dropped.length) {
        const what = dropped.join(' and ');
        get().toast(`${what[0].toUpperCase()}${what.slice(1)} turned off: ${saved.name} now points somewhere else. Turn ${dropped.length > 1 ? 'them' : 'it'} back on if you mean to.`);
      }
    }

    // Settings only take effect on a fresh handshake, so reconnect rather
    // than leaving the old session running under the new label.
    await window.overdb.invoke('conn:close', id);
    // Both were read as the old login, on the old server. Kept, the picker
    // goes on offering only the schemas the previous user could see.
    const inUse = !!get().schemaList[id] ||
      (get().selection?.kind === 'connection' && get().selection?.id === id);
    set((st) => {
      const { [id]: _list, ...schemaList } = st.schemaList;
      return { schemas: { ...st.schemas, [id]: undefined }, schemaList };
    });
    const opened = await window.overdb.invoke('conn:open', id);
    // Nothing else re-reads them: the editor loads on a change of
    // connection, and this is the same one. Not awaited, so a slow catalog
    // doesn't hold the dialog open.
    if (opened.ok && inUse) {
      void get().loadSchema(id, { force: true }).then(() => get().loadSchemaList(id));
    }
    return opened;
  },

  async loadSchema(connectionId, opts = {}) {
    if (!opts.force && (get().schemas[connectionId] || get().schemaLoading[connectionId])) return;
    set((st) => ({ schemaLoading: { ...st.schemaLoading, [connectionId]: true } }));
    try {
      if (!(await window.overdb.invoke('conn:isOpen', connectionId))) {
        const opened = await window.overdb.invoke('conn:open', connectionId);
        if (!opened.ok) {
          get().setConnectError(connectionId, opened.error ?? 'Could not connect.');
          return;
        }
      }
      get().setConnectError(connectionId, undefined);
      const snapshot = await window.overdb.invoke('conn:introspect', { connectionId });

      // Then the cheap part: names of every table in every visible schema,
      // one catalog query. Without this, `other_db.<tab>` has nothing behind
      // it and CodeMirror falls back to offering SQL keywords, which looks
      // like the feature is broken.
      let merged = snapshot;
      try {
        const index = await window.overdb.invoke('conn:listTables', connectionId);
        const loaded = new Set(snapshot.schemas.map((sc) => sc.name));
        const extra = new Map<string, typeof snapshot.schemas[number]>();
        for (const entry of index) {
          if (loaded.has(entry.schema)) continue;
          let sc = extra.get(entry.schema);
          if (!sc) {
            sc = { name: entry.schema, tables: [] };
            extra.set(entry.schema, sc);
          }
          // Columns are deliberately absent — they arrive if and when the
          // user actually opens that schema. Table names alone are what
          // make qualified completion work.
          sc.tables.push({
            name: entry.table, kind: entry.kind, columns: [],
            primaryKey: [], indexes: [], foreignKeys: [],
          });
        }
        merged = { ...snapshot, schemas: [...snapshot.schemas, ...extra.values()] };
      } catch {
        // No index just means no cross-schema completion.
      }
      set((st) => ({
        schemas: { ...st.schemas, [connectionId]: merged },
        schemaError: { ...st.schemaError, [connectionId]: undefined },
      }));
    } catch (err) {
      // A catalog we can't read costs completion, not the connection — so
      // querying keeps working, but the failure is now visible rather than
      // presenting as "completion just doesn't work here".
      set((st) => ({
        schemaError: {
          ...st.schemaError,
          [connectionId]: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      set((st) => ({ schemaLoading: { ...st.schemaLoading, [connectionId]: false } }));
    }
  },

  setBuffer(key, text) {
    set((st) => ({ buffers: { ...st.buffers, [key]: text } }));
    void window.overdb.invoke('store:saveBuffer', { key, text });
  },

  newBuffer(connectionId) {
    const key = nextBufferKey(connectionId, get().buffers);
    // Written empty rather than left absent: the key IS the tab, so a tab
    // the map has never heard of does not exist and would vanish on the
    // next reload.
    //
    // It inherits the schema you are on. A new tab is almost always more of
    // the same work, and inheriting nothing would make the FIRST switch
    // away from it silently move the session.
    const inherited = get().activeSchema[connectionId];
    // The tab you are leaving may be one the map has never heard of either.
    const untouched = buffersFor(connectionId, get().buffers).filter((k) => !(k in get().buffers));
    for (const k of untouched) get().setBuffer(k, '');
    set((st) => ({
      buffers: { ...st.buffers, [key]: '' },
      activeBuffer: { ...st.activeBuffer, [connectionId]: key },
      bufferSchema: inherited ? { ...st.bufferSchema, [key]: inherited } : st.bufferSchema,
    }));
    void window.overdb.invoke('store:saveBuffer', { key, text: '' });
    get().persistBufferState();
    return key;
  },

  closeBuffers(connectionId, closing) {
    const keys = buffersFor(connectionId, get().buffers);
    const gone = keys.filter((k) => closing.includes(k));
    if (gone.length === 0) return;
    const left = keys.filter((k) => !gone.includes(k));
    const was = get().activeBuffer[connectionId];
    const front = was && keys.includes(was) ? was : keys[0];

    const closedBuffers = rememberClosed(
      get().closedBuffers,
      connectionId,
      gone.map((key) => ({ connectionId, key, text: get().buffers[key] ?? '', schema: get().bufferSchema[key] })),
    );
    const buffers = { ...get().buffers };
    const bufferSchema = { ...get().bufferSchema };
    // Stay on the tab in front if it survived. Otherwise the neighbour to
    // its left, or the first one left — the same place your eye already is.
    let next = front;
    if (left.length === 0) {
      // Somewhere to type, under a key of its own: the editor reads its text
      // once, when it mounts, so emptying the tab under the same key left
      // the old query on screen.
      next = nextBufferKey(connectionId, buffers);
      buffers[next] = '';
      const schema = get().activeSchema[connectionId];
      if (schema) bufferSchema[next] = schema;
    } else if (!left.includes(front)) {
      const before = keys.slice(0, keys.indexOf(front)).filter((k) => left.includes(k));
      next = before[before.length - 1] ?? left[0];
    }
    for (const key of gone) {
      delete buffers[key];
      delete bufferSchema[key];
    }
    set((st) => ({
      buffers,
      bufferSchema,
      closedBuffers,
      activeBuffer: { ...st.activeBuffer, [connectionId]: next },
    }));
    void window.overdb.invoke('store:saveClosedBuffers', closedBuffers);
    if (left.length === 0) void window.overdb.invoke('store:saveBuffer', { key: next, text: '' });
    for (const key of gone) void window.overdb.invoke('store:dropBuffer', { key });
    get().persistBufferState();
    if (next !== front) void get().applyBufferSchema(connectionId, next);
  },

  closeBufferAsking(connectionId, key, which = 'this') {
    const keys = buffersFor(connectionId, get().buffers);
    const active = get().activeBuffer[connectionId];
    const target = key ?? (active && keys.includes(active) ? active : keys[0]);
    const index = keys.indexOf(target);
    if (index < 0) return;
    const closing = keys.filter((_, at) => closes(which, index, at));
    // Once for the lot, and only about the tabs with something in them.
    const written = closing.map((k) => (get().buffers[k] ?? '').trim()).filter(Boolean);
    if (written.length === 0) {
      get().closeBuffers(connectionId, closing);
      return;
    }
    const one = closing.length === 1;
    get().askConfirm({
      title: one ? `Close ${bufferLabel(written[0])}?` : `Close ${closing.length} tabs?`,
      body: written.length > CLOSED_KEPT
        ? `Only the last ${CLOSED_KEPT} can be reopened with ⇧⌘T. Nothing that already ran is affected.`
        : `⇧⌘T reopens ${one ? 'it' : 'them, one at a time'}. Nothing that already ran is affected.`,
      confirmLabel: one ? 'Close tab' : 'Close tabs',
      destructive: true,
      onConfirm: () => get().closeBuffers(connectionId, closing),
    });
  },

  reopenBuffer(connectionId) {
    const list = get().closedBuffers;
    const last = list.filter((c) => c.connectionId === connectionId).pop();
    if (!last) {
      get().toast('No closed tabs to reopen on this connection.');
      return;
    }
    const closedBuffers = list.filter((c) => c !== last);
    const buffers = { ...get().buffers };
    const bufferSchema = { ...get().bufferSchema };
    const open = buffersFor(connectionId, buffers);
    // Its old place, unless a tab opened since has taken it.
    const key = open.includes(last.key) ? nextBufferKey(connectionId, buffers) : last.key;
    // The blank tab that closing everything left behind has done its job.
    const blank = open.length === 1 && !(buffers[open[0]] ?? '').trim() ? open[0] : null;
    if (blank) {
      delete buffers[blank];
      delete bufferSchema[blank];
    }
    buffers[key] = last.text;
    if (last.schema) bufferSchema[key] = last.schema;
    set((st) => ({
      buffers,
      bufferSchema,
      closedBuffers,
      activeBuffer: { ...st.activeBuffer, [connectionId]: key },
    }));
    void window.overdb.invoke('store:saveBuffer', { key, text: last.text });
    if (blank) void window.overdb.invoke('store:dropBuffer', { key: blank });
    void window.overdb.invoke('store:saveClosedBuffers', closedBuffers);
    get().persistBufferState();
    void get().applyBufferSchema(connectionId, key);
  },

  selectBuffer(connectionId, key) {
    if (get().activeBuffer[connectionId] === key) return;
    set((st) => ({ activeBuffer: { ...st.activeBuffer, [connectionId]: key } }));
    get().persistBufferState();
    void get().applyBufferSchema(connectionId, key);
  },

  /// Put the session on the schema this tab expects.
  ///
  /// Deliberately a no-op mid-transaction: the statements already in that
  /// transaction ran against the schema it started on, and moving the
  /// session out from under them to satisfy a tab switch is how you end up
  /// committing against tables you never looked at.
  async applyBufferSchema(connectionId, key) {
    const want = get().bufferSchema[key];
    const now = get().activeSchema[connectionId];
    if (!want || want === now) return;
    if (get().txnState[connectionId]?.open) {
      get().toast(
        `This tab is on ${want}, but a transaction is open — the session stays on ${now}.`,
        'error',
      );
      return;
    }
    await get().switchSchema(connectionId, want);
  },

  persistBufferState() {
    void window.overdb.invoke('store:saveBufferState', {
      active: get().activeBuffer,
      schema: get().bufferSchema,
    });
  },

  async loadSchemaList(connectionId) {
    try {
      // listSchemas talks to the connection host, so the connection has to
      // be up first. Previously this raced the open, failed with
      // "connection is not open", and the swallowed error left the picker
      // rendering nothing at all.
      if (!(await window.overdb.invoke('conn:isOpen', connectionId))) {
        const opened = await window.overdb.invoke('conn:open', connectionId);
        if (!opened.ok) return;
      }
      const names = await window.overdb.invoke('conn:listSchemas', connectionId);
      set((st) => ({ schemaList: { ...st.schemaList, [connectionId]: names } }));

      // Ask the SESSION what it resolves to, rather than inferring it from
      // the saved connection. Those two disagree the moment anything
      // reconnects, and the picker then displayed a schema the server had
      // never been switched to — so re-choosing that same entry fired no
      // change event and there was no way to fix it from the UI.
      const current = await window.overdb.invoke('conn:currentSchema', connectionId);
      const conn = get().connections.find((c) => c.id === connectionId);
      // `||`, not `??`: a connection saved with an empty database string
      // is a connection with no database, and `??` let that empty string
      // win over a defaultSchema that was actually set.
      const resolved = current || conn?.database || conn?.defaultSchema || names[0];
      if (resolved) {
        set((st) => ({ activeSchema: { ...st.activeSchema, [connectionId]: resolved } }));
      }
      // The session came up on whatever the connection was saved with, but
      // the tab about to be in front may have been written against
      // something else — this is the restart case, where the whole point of
      // remembering a tab's schema is that you land back on it.
      const key = get().activeBuffer[connectionId];
      if (key) await get().applyBufferSchema(connectionId, key);
    } catch {
      // Losing the list costs the picker, not the connection.
    }
  },

  /// Ask the server what the session is actually on and make the picker
  /// agree. Cheap (`select database()` / `current_schema()`), and it closes
  /// the whole class of divergence rather than one path into it — a `USE
  /// other_db;` typed as SQL moves the session with nothing to tell us.
  async syncSchema(connectionId) {
    try {
      const actual = await window.overdb.invoke('conn:currentSchema', connectionId);
      if (!actual) return;
      const before = get().activeSchema[connectionId];
      if (before === actual) return;
      set((st) => ({
        activeSchema: { ...st.activeSchema, [connectionId]: actual },
        // The catalog is per-schema, so a cached one from the old schema is
        // now describing the wrong database.
        schemas: { ...st.schemas, [connectionId]: undefined },
      }));
      if (before) get().toast(`Now on ${actual}.`);
      await get().loadSchema(connectionId, { force: true });
    } catch {
      // The picker keeps whatever it had; the error surfaces on the next
      // statement, where it means something.
    }
  },

  async switchSchema(connectionId, name) {
    // The host has to be up: `request` rejects outright when it isn't, and
    // that rejection used to be swallowed by the caller's `void`.
    if (!(await window.overdb.invoke('conn:isOpen', connectionId))) {
      const opened = await window.overdb.invoke('conn:open', connectionId);
      if (!opened.ok) {
        get().setConnectError(connectionId, opened.error ?? 'Could not connect.');
        return;
      }
    }

    let actual: string;
    try {
      actual = await window.overdb.invoke('conn:useSchema', { connectionId, name });
    } catch (err) {
      get().toast(
        `Could not switch to ${name}: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
      return;
    }

    // `actual` is read back from the server, so this reflects what queries
    // will actually run against — including the case where it isn't what
    // was asked for.
    // Recorded against the tab in front, so coming back to it puts the
    // session where you left it. `actual`, not `name` — remembering a schema
    // the server declined would re-ask for it on every switch.
    const key = get().activeBuffer[connectionId] ?? connectionId;
    set((st) => ({
      activeSchema: { ...st.activeSchema, [connectionId]: actual },
      bufferSchema: { ...st.bufferSchema, [key]: actual },
      // The catalog is per-schema, so the cached one is now wrong.
      schemas: { ...st.schemas, [connectionId]: undefined },
    }));
    get().persistBufferState();
    if (actual !== name) {
      get().toast(`Asked for ${name}, but the session is on ${actual}.`, 'error');
    }
    await get().loadSchema(connectionId, { force: true });
  },

  async openSample() {
    const { connections, envSets } = get();
    const made = envSets.find(
      (e) =>
        !e.archived &&
        e.memberIds.length > 0 &&
        e.memberIds.every((id) => sampleEnvOf(connections.find((c) => c.id === id)?.file)),
    );
    if (made) {
      set({ selection: { kind: 'envSet', id: made.id }, sheet: null });
      return;
    }

    // Connections from an earlier sample whose set was deleted are reused,
    // not duplicated — and their files are left alone, since a connection
    // host may have them open.
    const kept = new Map(
      connections.flatMap((c) => {
        const env = c.engine === 'sqlite' ? sampleEnvOf(c.file) : null;
        return env ? [[env, c] as const] : [];
      }),
    );
    const files = kept.size === SAMPLE_ENVS.length ? null : await window.overdb.invoke('app:createSample');
    const members = SAMPLE_ENVS.map(
      (env): Connection =>
        kept.get(env) ?? {
          id: crypto.randomUUID(),
          name: `shop · ${env}`,
          engine: 'sqlite',
          variant: 'sqlite',
          env,
          file: files![env],
          secretSource: 'none',
        },
    );
    const added = members.filter((m) => !connections.includes(m));
    if (added.length > 0) {
      const next = [...connections, ...added];
      set({ connections: next });
      await window.overdb.invoke('store:saveConnections', next);
    }

    const id = crypto.randomUUID();
    await get().saveEnvSet({
      id,
      name: SAMPLE_SET_NAME,
      memberIds: members.map((m) => m.id),
      // prod is the truth, which is the thing the baseline has to be.
      baselineId: members[SAMPLE_ENVS.indexOf('prod')].id,
    });
    set({ selection: { kind: 'envSet', id }, sheet: null });
  },

  dismissHint(id) {
    const seen = get().settings.dismissedHints;
    if (!seen.includes(id)) get().saveSettings({ dismissedHints: [...seen, id] });
  },

  async importConnections(items) {
    const created: Connection[] = [];
    for (const item of items) {
      const { sourceId, ...draft } = item;
      const id = crypto.randomUUID();
      const connection: Connection = { ...draft, id };
      // The password never enters this process: main looks it up by sourceId
      // and writes it to the keychain directly. secretSource is set from
      // what actually got stored, not from what the sheet guessed earlier —
      // those can disagree if a re-scan cleared the main-side scanned map
      // between pick and apply.
      if (sourceId) {
        const res = await window.overdb.invoke('import:commit', { sourceId, connectionId: id });
        connection.secretSource = res.stored ? 'stored' : 'none';
        if (res.stored) connection.secretRef = id;
      }
      created.push(connection);
    }
    const connections = [...get().connections, ...created];
    set({ connections });
    await window.overdb.invoke('store:saveConnections', connections);
    // Deliberately does NOT connect: importing twenty connections should not
    // open twenty sockets, and several will need a password first.
    get().toast(`Imported ${created.length} connection${created.length === 1 ? '' : 's'}.`);
    return created.length;
  },

  setConnectError(connectionId, error) {
    set((st) => ({ connectError: { ...st.connectError, [connectionId]: error } }));
  },

  setConnState(connectionId, state) {
    set((st) => ({
      connState: { ...st.connState, [connectionId]: state },
      // However it came up — Run, Connect, a save in the form — an open
      // connection answers the last failure.
      ...(state === 'open' ? { connectError: { ...st.connectError, [connectionId]: undefined } } : {}),
    }));
  },

  seedConnStates(openIds) {
    // The seed goes UNDER what is already here, not over it: a push that
    // lands while the round trip is in flight is newer than the answer, and
    // a connection that closed during it must not come back green.
    const seeded: Record<string, 'open' | 'closed' | 'error'> = {};
    for (const id of openIds) seeded[id] = 'open';
    set((st) => ({ connState: { ...seeded, ...st.connState } }));
  },

  flagWriteBlocked(connectionId) {
    set((st) => ({ writeBlockedAt: { ...st.writeBlockedAt, [connectionId]: Date.now() } }));
  },

  setTxnState(connectionId, txn) {
    set((st) => ({ txnState: { ...st.txnState, [connectionId]: txn } }));
  },

  async setWrites(connectionId, enabled, confirm) {
    const res = await window.overdb.invoke('conn:setWrites', { connectionId, enabled, confirm });
    if (!res.ok) return res.error ?? 'Could not change this.';
    set((st) => ({
      connections: st.connections.map((c) =>
        c.id === connectionId ? { ...c, writesEnabled: enabled } : c,
      ),
    }));
    const name = get().connections.find((c) => c.id === connectionId)?.name ?? 'connection';
    get().toast(enabled ? `Writes enabled on ${name}.` : `${name} is read-only again.`);
    return null;
  },

  async setMcpExposed(connectionId, exposed, confirm) {
    const res = await window.overdb.invoke('conn:setMcpExposed', { connectionId, exposed, confirm });
    if (!res.ok) return res.error ?? 'Could not change this.';
    set((st) => ({
      connections: st.connections.map((c) =>
        c.id === connectionId ? { ...c, mcpExposed: exposed } : c,
      ),
    }));
    const name = get().connections.find((c) => c.id === connectionId)?.name ?? 'connection';
    get().toast(exposed ? `Agents can read ${name}.` : `${name} is hidden from agents.`);
    return null;
  },

  markPublished(connectionId, at) {
    set((st) => ({
      connections: st.connections.map((c) => (c.id === connectionId ? { ...c, orgPublishedAt: at } : c)),
    }));
  },

  async setTxnMode(connectionId, mode) {
    await window.overdb.invoke('conn:setTxnMode', { connectionId, mode });
    set((st) => ({
      connections: st.connections.map((c) => (c.id === connectionId ? { ...c, txnMode: mode } : c)),
    }));
  },

  async endTransaction(connectionId, action) {
    const res = await window.overdb.invoke(
      action === 'commit' ? 'txn:commit' : 'txn:rollback',
      connectionId,
    );
    const statements = get().txnState[connectionId]?.statements ?? 0;
    set((st) => ({
      txnState: { ...st.txnState, [connectionId]: { open: false, statements: 0, expiresAt: null } },
    }));
    if (!res.ok) {
      get().toast(res.error ?? `Could not ${action}.`, 'error');
      return;
    }
    get().toast(
      action === 'commit'
        ? `Committed ${statements} statement${statements === 1 ? '' : 's'}.`
        : `Rolled back ${statements} statement${statements === 1 ? '' : 's'}. Nothing was changed.`,
    );
  },

  async togglePin(kind, id) {
    if (kind === 'connection') {
      const connections = get().connections.map((c) =>
        c.id === id ? { ...c, pinned: !c.pinned } : c,
      );
      set({ connections });
      await window.overdb.invoke('store:saveConnections', connections);
      return;
    }
    const envSets = get().envSets.map((e) => (e.id === id ? { ...e, pinned: !e.pinned } : e));
    set({ envSets });
    await window.overdb.invoke('store:saveEnvSets', envSets);
  },

  async saveEnvSet(draft) {
    const existing = draft.id ? get().envSets.find((e) => e.id === draft.id) : undefined;
    const envSet: EnvSet = {
      id: draft.id ?? crypto.randomUUID(),
      name: draft.name.trim(),
      memberIds: draft.memberIds,
      // The baseline is what everything else is diffed against, so it has
      // to be a member. Falling back to the first one keeps a set usable
      // rather than rejecting the save over a detail the user can fix.
      baselineId: draft.memberIds.includes(draft.baselineId)
        ? draft.baselineId
        : (draft.memberIds[0] ?? ''),
      // Only for members that are still in the set: a schema kept for a
      // connection that was removed comes back to life if that connection
      // is ever re-added, pointing at whatever it was months ago.
      memberSchemas: Object.fromEntries(
        Object.entries(draft.memberSchemas ?? existing?.memberSchemas ?? {}).filter(([id]) =>
          draft.memberIds.includes(id),
        ),
      ),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      archived: existing?.archived,
      pinnedSchema: existing?.pinnedSchema,
      ignoreTables: existing?.ignoreTables,
      baselineOnly: existing?.baselineOnly,
      repoPaths: existing?.repoPaths,
      repoSchemas: existing?.repoSchemas,
      recipeRepo: existing?.recipeRepo,
    };
    const envSets = existing
      ? get().envSets.map((e) => (e.id === envSet.id ? envSet : e))
      : [...get().envSets, envSet];
    set({ envSets });
    await window.overdb.invoke('store:saveEnvSets', envSets);
    get().toast(existing ? `Saved ${envSet.name}.` : `Created ${envSet.name}.`);
  },

  async editRepoLinks(owner, fn) {
    const apply = <T extends { repoPaths?: string[]; repoSchemas?: Record<string, string[]>; recipeRepo?: string }>(h: T): T => {
      const next = fn({ repoPaths: h.repoPaths ?? [], repoSchemas: h.repoSchemas ?? {}, recipeRepo: h.recipeRepo });
      const keep = new Set(next.repoPaths);
      const schemas = Object.fromEntries(Object.entries(next.repoSchemas).filter(([p]) => keep.has(p)));
      return {
        ...h,
        repoPaths: next.repoPaths.length ? next.repoPaths : undefined,
        repoSchemas: Object.keys(schemas).length ? schemas : undefined,
        recipeRepo: next.recipeRepo && keep.has(next.recipeRepo) ? next.recipeRepo : undefined,
      };
    };
    if (owner.kind === 'envSet') {
      const envSets = get().envSets.map((e) => (e.id === owner.id ? apply(e) : e));
      set({ envSets });
      await window.overdb.invoke('store:saveEnvSets', envSets);
    } else {
      const connections = get().connections.map((c) => (c.id === owner.id ? apply(c) : c));
      set({ connections });
      await window.overdb.invoke('store:saveConnections', connections);
    }
  },

  async linkRepos(owner, repoPaths) {
    const next = repoPaths.length ? repoPaths : undefined;
    if (owner.kind === 'envSet') {
      const envSets = get().envSets.map((e) => (e.id === owner.id ? { ...e, repoPaths: next } : e));
      set({ envSets });
      await window.overdb.invoke('store:saveEnvSets', envSets);
    } else {
      const connections = get().connections.map((c) => (c.id === owner.id ? { ...c, repoPaths: next } : c));
      set({ connections });
      await window.overdb.invoke('store:saveConnections', connections);
    }
  },

  async setDriftPrefs(id, patch) {
    const envSets = get().envSets.map((e) => (e.id === id ? { ...e, ...patch } : e));
    set({ envSets });
    await window.overdb.invoke('store:saveEnvSets', envSets);
  },

  async removeEnvSet(id) {
    const gone = get().envSets.find((e) => e.id === id);
    const envSets = get().envSets.filter((e) => e.id !== id);
    const selection = get().selection;
    set({
      envSets,
      // Leaving a deleted set selected leaves the pane rendering nothing,
      // which reads as a crash.
      selection: selection?.kind === 'envSet' && selection.id === id ? null : selection,
    });
    await window.overdb.invoke('store:saveEnvSets', envSets);
    get().toast(`Deleted ${gone?.name ?? 'environment set'}.`);
  },

  askConfirm(confirm) {
    set({ confirm });
  },

  appendAskTurn(connectionId, turn) {
    const turns = [...(get().askThreads[connectionId] ?? []), turn];
    set((st) => ({ askThreads: { ...st.askThreads, [connectionId]: turns } }));
    void window.overdb.invoke('store:saveAskThread', { connectionId, turns });
  },

  clearAskThread(connectionId) {
    set((st) => ({ askThreads: { ...st.askThreads, [connectionId]: [] } }));
    void window.overdb.invoke('store:saveAskThread', { connectionId, turns: [] });
  },

  toast(text, tone = 'info') {
    const id = Math.random().toString(36).slice(2);
    set({ toasts: [...get().toasts, { id, text, tone }] });
    setTimeout(() => get().dismissToast(id), 4000);
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
}));
