import { useEffect, useMemo, useRef, useState } from 'react';
import { AskPane } from './AskPane';
import { FanoutPane } from './FanoutPane';
import { Markdown } from './Markdown';
import { LogView } from './LogView';
import { SlowQueryPane } from './SlowQueryPane';
import { TableBrowser } from './TableBrowser';
import { Kbd } from './Help';
import { Resizer } from './Resizer';

/// Green reads, amber changes, red loses. Whole class strings so Tailwind
/// emits them.
const RUNNING_BAR: Record<Severity, string> = {
  read: 'bg-good/80',
  mutating: 'bg-warn/85',
  destructive: 'bg-bad/85',
};
/// Shown in place of a translation when there is no CLI to do one.
///
/// overdb translates questions by shelling out to a coding CLI you already
/// have; it ships no model of its own. On a machine with none of them the
/// honest answer is that this one feature is off — said once, in the panel,
/// with the three names you would install. Everything else in overdb works
/// without it.
const NO_AI_NOTE = [
  '**No AI CLI found, so questions cannot be translated.**',
  '',
  'overdb has no model of its own — it asks a coding CLI you already have.',
  'Install and sign into any one of `claude`, `codex` or `gemini`, then press',
  'Run again. Pick which one in Settings.',
  '',
  'Everything else — running SQL, plans, the catalog, history — works without it.',
].join('\n');

import { ConnectionState } from './WriteControls';
import { AgentsChip } from './AgentsChip';
import { useAgentActivity } from './agentActivity';
import { Dropdown, MenuDivider, MenuItem } from './Menu';
import { Chevron, Dots, Lines, Pin, Play, PlanIcon, SetIcon, Sparkle, Stop, TableGrid, Wand } from './Icons';
import { TAG_TEXT } from './engineTags';
import { variantLabel } from '@shared/engines';
import { QueryError } from './QueryError';
import { PlanView } from './PlanView';
import { sendToOvercli } from './overcli';
import { planSummary, slowStatSummary, statementTitle } from '@shared/overcliHandoff';
import { planFindings } from '@shared/planFindings';
import { tableAliases } from '@shared/aliases';
import { parsePlan, type PlanRow } from '@shared/plan';
import {
  affectedVerb,
  replaceEnd,
  severity,
  splitStatements,
  statementAt,
  type Severity,
} from '@shared/sqlGuard';
import { looksLikeQuestion, stripTrailingSemicolons } from '@shared/looksLikeSql';
import { queryLanguage } from '@shared/engines';
import {
  accessSummary,
  analyzePartiql,
  buildItemUpdate,
  dynamoEditTarget,
  orderByProblem,
  parseTarget,
  prepareStatement,
  shapeFromTableInfo,
} from '@shared/dynamo';
import { ensureTerminated, formatSql } from '@shared/formatSql';
import { exportAllResults, type ExportAllFormat } from '@shared/exportRows';
import { bufferLabel, buffersFor, relocate } from '@shared/buffers';
import { suggestionBlock } from '@shared/suggestion';
import { ResultGrid } from './ResultGrid';
import { ChartView } from './ChartView';
import { RailSlot } from './BottomRail';
import { ErdView } from './ErdView';
import { devInstanceRefusal, isProxyConnectionId } from '@shared/instances';
import { MapPane } from './MapPane';
import { HealthPane } from './HealthPane';
import { HistoryPane } from './HistoryPane';
import { buildUpdate, editTarget, previewUpdate, type KeyedTable } from '@shared/rowEdit';
import { SqlEditor } from './SqlEditor';
import { ParamPopover } from './ParamPopover';
import { bindFor, paramSlots, resolveParams, unfilledParams, type ParamSlot } from '@shared/params';
import {
  ERD_TAB,
  HEALTH_TAB,
  HISTORY_TAB,
  LOG_TAB,
  MAP_TAB,
  SLOW_TAB,
  useQuery,
  type ResultTab,
} from './queryStore';
import { ConnectFailure } from './ConnectFailure';
import { useStore } from './store';
import { useFanout } from './fanoutStore';
import type { AiTool, Connection, EnvKind, EnvSet } from '@shared/types';

/// How the query header names the environment you are in. The sidebar's
/// colours, getting louder towards production: a tag for the safe ones,
/// a thin line as well for staging — the one most easily taken for prod —
/// and only production fills the strip. Were every header tinted, the red
/// one would stop being noticed. `other` says nothing, having nothing to say.
const ENV_HEADER: Partial<Record<EnvKind, { label: string; tag: string; strip?: string }>> = {
  local: { label: 'LOCAL', tag: 'bg-good/15 text-good' },
  dev: { label: 'DEV', tag: 'bg-good/15 text-good' },
  sandbox: { label: 'SANDBOX', tag: 'bg-accent/15 text-accent-strong' },
  staging: {
    label: 'STAGING',
    tag: 'bg-warn/15 text-warn-strong',
    strip: 'border-card shadow-[inset_0_2px_0_rgb(var(--c-warn))]',
  },
  prod: {
    label: 'PRODUCTION',
    tag: 'bg-bad text-white',
    strip: 'border-bad/40 bg-bad/10 shadow-[inset_0_2px_0_rgb(var(--c-bad))]',
  },
};

export function QueryPane(): JSX.Element {
  const selection = useStore((s) => s.selection);
  const connections = useStore((s) => s.connections);

  const [askOpen, setAskOpen] = useState(false);

  /// The table list, folded away by default. It is a browser, not a

  /// navigator: nothing here changes what the editor is pointed at.

  const [tablesOpen, setTablesOpen] = useState(false);
  /// The header's two menus: the ways to run, and the rarely needed rest.
  const [runMenu, setRunMenu] = useState(false);
  const [moreMenu, setMoreMenu] = useState(false);
  const [inject, setInject] = useState<{
    text: string;
    nonce: number;
    mode?: 'insert' | 'append' | 'replace';
    range?: { from: number; to: number };
  }>({ text: '', nonce: 0 });
  const [askRequest, setAskRequest] = useState<{ mode: 'ask' | 'explain' | 'faster'; question: string; nonce: number; sql?: string }>();
  /// True while the panel has a tuning request in flight, so the plan tab's
  /// button can say so. Reported UP from the panel rather than guessed here:
  /// the panel is what knows when the model has finished.
  const [askBusy, setAskBusy] = useState(false);
  /// Tagged with the buffer it was produced for. A plan is about one
  /// statement on one connection, so an untagged one outlives its subject:
  /// explain on MariaDB, switch to the DynamoDB connection, and its Plan tab
  /// was still sitting there offering someone else's query plan.
  const [plan, setPlan] = useState<{
    key: string;
    rows: PlanRow[];
    raw: string;
    /// The statement that was explained. Kept because the plan names its
    /// steps by alias, and only the SQL says which table each one is.
    sql?: string;
    /// A second plan, for a statement you have NOT run — the model's
    /// suggested rewrite, usually. Kept beside the first rather than
    /// replacing it: the whole value is the comparison.
    compare?: { rows: PlanRow[]; raw: string; sql: string };
  } | null>(null);
  const [askWidth, setAskWidth] = useState(400);
  /// Bumped when something asks for the Plan tab to come to the front.
  ///
  /// Switching to it directly raced: `setActive` lives in the query store
  /// and `setPlan` in React state, so the tab strip rendered with the Plan
  /// tab selected but not yet existing, and the guard below bounced it back
  /// to the results — hence "I have to click it twice". This waits for the
  /// plan to actually be there.
  const [focusPlan, setFocusPlan] = useState(0);
  const [cursor, setCursor] = useState({ from: 0, to: 0 });
  /// The tabs with a translation in flight, by buffer key — not one flag for
  /// the pane. An answer takes seconds, and switching connection or tab
  /// while you wait is the normal thing to do; the request belongs to the
  /// tab that made it, so the spinner stays there and so does the SQL.
  const [translatingKeys, setTranslatingKeys] = useState<string[]>([]);
  /// What the model said when it could NOT produce SQL. Almost always the
  /// most useful sentence in the exchange — "there is no panel_widget in
  /// acme_cms" tells you exactly what to fix — and it used to be thrown
  /// away behind a generic "Could not turn that into SQL."
  const [translateNote, setTranslateNote] = useState<string | null>(null);
  // A ref as well as state: `setTranslatingKeys` doesn't take effect until
  // the next render, so two quick ⌘↵ presses both passed the state check and
  // translated twice — the second one replacing a range the first had
  // already moved. The ref closes that window synchronously.
  const translatingRef = useRef(new Set<string>());
  /// A rewrite of one statement in flight, by buffer key. Separate from the
  /// translations because they replace different things — a question becomes
  /// SQL, a statement becomes a different statement — and the editor's box
  /// has to know which one it is waiting for.
  const [refiningKeys, setRefiningKeys] = useState<string[]>([]);
  /// Which CLIs are actually on this machine, or null while we are still
  /// asking. Translation is the one feature here that depends on a program
  /// overdb does not ship, so "is there any" is state the UI reads rather
  /// than a surprise it delivers after you press Run.
  const [aiTools, setAiTools] = useState<Record<AiTool, boolean> | null>(null);
  /// Only ever true once detection has actually answered. An unknown answer
  /// must not read as "no" — the toolbar would offer Run for a question and
  /// then translate it anyway.
  const noAi = aiTools !== null && !Object.values(aiTools).some(Boolean);
  useEffect(() => {
    void window.overdb
      .invoke('ai:detect')
      .then(setAiTools)
      .catch(() => setAiTools(null));
  }, []);

  /// Explain and the slow-query nudge both do the same thing: open the panel
  /// and ask it about the statement in front of you. The panel is where the
  /// answer lands, not where the question has to begin.
  /// Explain does two things at once, deliberately: it shows you the plan
  /// your server actually produced, and it asks for an interpretation. The
  /// prose is worth more when you can see what it is talking about.
  /// The plan, and nothing else — no model, no panel. This is what the
  /// results bar's Plan button runs: seeing the plan is a cheap, local act,
  /// and making it cost an AI round trip made it something you thought twice
  /// about.
  /// `only` names a statement that is not the one in the editor — the log
  /// replays a statement you have since typed over, and planning the buffer
  /// instead would silently answer a different question.
  const showPlan = async (only?: string) => {
    const statement = (only ?? tabs[active]?.sql ?? targetSql()).trim();
    if (!statement || !conn || !bufferKey) return;
    // No connected check: EXPLAIN needs the host, and main reopens a dead
    // or never-opened session rather than refusing — asking for a plan is
    // as much a request for the connection as running is.
    const key = bufferKey;
    const filled = bound(statement);
    if (!filled) return;
    try {
      const result = await window.overdb.invoke('query:explain', {
        connectionId: conn.id, sql: filled.sql, params: filled.params, analyze: false,
      });
      setPlan({
        key,
        rows: parsePlan(conn.engine, result.format, result.plan),
        raw: result.plan,
        sql: statement,
      });
    } catch (err) {
      setPlan({ key, rows: [], raw: err instanceof Error ? err.message : String(err) });
    }
    setFocusPlan((n) => n + 1);
  };

  const explain = async (question = '', only?: string) => {
    // The statement you are looking at, not the whole buffer: EXPLAIN takes
    // exactly one, and a two-statement editor would just error.
    const statement = (only ?? tabs[active]?.sql ?? targetSql()).trim();
    if (!statement || !conn || !bufferKey) return;
    const key = bufferKey;
    setAskOpen(true);
    setAskRequest((p) => ({ mode: 'explain', question, nonce: (p?.nonce ?? 0) + 1, sql: statement }));
    const filled = bound(statement);
    if (!filled) return;
    try {
      const result = await window.overdb.invoke('query:explain', {
        connectionId: conn.id, sql: filled.sql, params: filled.params, analyze: false,
      });
      setPlan({
        key,
        rows: parsePlan(conn.engine, result.format, result.plan),
        raw: result.plan,
        sql: statement,
      });
    } catch (err) {
      setPlan({ key, rows: [], raw: err instanceof Error ? err.message : String(err) });
    }
  };

  /// Plan a statement WITHOUT running it — the answer to "would that rewrite
  /// actually be faster?". EXPLAIN executes nothing, so this is safe to
  /// offer on a statement the model wrote and nobody has read yet, and what
  /// comes back is the server's own estimate rather than a simulation of
  /// ours.
  const planAlternative = async (sql: string) => {
    if (!conn || !bufferKey) return;
    const statement = sql.trim().replace(/;\s*$/, '');
    if (!statement) return;
    const filled = bound(statement);
    if (!filled) return;
    try {
      const result = await window.overdb.invoke('query:explain', {
        connectionId: conn.id, sql: filled.sql, params: filled.params, analyze: false,
      });
      setPlan((p) =>
        p && p.key === bufferKey
          ? {
              ...p,
              compare: {
                rows: parsePlan(conn.engine, result.format, result.plan),
                raw: result.plan,
                sql: statement,
              },
            }
          : p,
      );
      setFocusPlan((n) => n + 1);
      toast('Planned — comparison is in the Plan tab.');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  /// Ask what to try instead. The plan tab's button.
  ///
  /// It asks about the statement THIS PLAN is for, not the editor buffer:
  /// the plan may have come from the log, and tuning a query you have since
  /// typed over is advice about the wrong thing. Nothing is run and nothing
  /// is changed — the answer arrives as blocks in the panel, each with its
  /// own Plan button, and the server's plan of the suggestion is what
  /// actually decides whether it is better.
  const tune = () => {
    const statement = (plan?.sql ?? tabs[active]?.sql ?? targetSql()).trim();
    if (!statement || !conn) return;
    setAskOpen(true);
    setAskRequest((p) => ({ mode: 'faster', question: '', nonce: (p?.nonce ?? 0) + 1, sql: statement }));
  };

  /// A suggestion goes to the END of the tab, under a line saying where it
  /// came from — never at the cursor, which put a hundred-line rewrite
  /// inside whatever statement you happened to be reading.
  const suggestion = (text: string, note: string) =>
    suggestionBlock(ensureTerminated(formatSql(text, formatStyle)), note);

  const appendSuggestion = (text: string, note: string) =>
    setInject((p) => ({ text: suggestion(text, note), nonce: p.nonce + 1, mode: 'append' }));

  /// The same statement, in a tab of its own — which is what you want for a
  /// rewrite, because the whole point is to keep the original to compare
  /// against.
  const openSuggestion = (text: string, note: string) => {
    if (!conn) return;
    const key = newBuffer(conn.id);
    setBuffer(key, suggestion(text, note));
  };

  const envSets = useStore((s) => s.envSets);
  const envSet =
    selection?.kind === 'envSet' ? envSets.find((e) => e.id === selection.id) : undefined;

  const conn =
    selection?.kind === 'connection'
      ? connections.find((c) => c.id === selection.id) ?? null
      : null;

  // Buffers never cross connections: carrying a query written for one schema
  // over to another is at best noise and at worst a query that means
  // something different against the tables it now lands on. Within a
  // connection you get as many as you open, because one scratchpad per
  // database means scrolling past a day's work to write the next query.
  const buffers = useStore((s) => s.buffers);
  const setBuffer = useStore((s) => s.setBuffer);
  const newBuffer = useStore((s) => s.newBuffer);
  const closeBufferAsking = useStore((s) => s.closeBufferAsking);
  const reopenBuffer = useStore((s) => s.reopenBuffer);
  const canReopen = useStore((s) => !!conn && s.closedBuffers.some((c) => c.connectionId === conn.id));
  const selectBuffer = useStore((s) => s.selectBuffer);
  const activeBuffer = useStore((s) => (conn ? s.activeBuffer[conn.id] : undefined));
  const bufferSchema = useStore((s) => s.bufferSchema);
  /// Remembered placeholder values. Read here and handed to the editor so a
  /// value edited in the panel repaints its chip immediately.
  const paramBindings = useStore((s) => s.params);
  const bufferKeys = useMemo(
    () => (conn ? buffersFor(conn.id, buffers) : []),
    [conn?.id, buffers],
  );
  // A remembered key can outlive its tab — closing happens from the strip,
  // but a connection deleted and re-added takes its buffers with it. Falling
  // back to the first tab beats rendering an editor onto nothing.
  const bufferKey =
    activeBuffer && bufferKeys.includes(activeBuffer) ? activeBuffer : bufferKeys[0];
  const sql = (bufferKey ? buffers[bufferKey] : '') ?? '';
  // Not cleared on switch but ignored on mismatch, so going back to the
  // buffer you explained brings its plan back with it.
  const bufferPlan = plan && plan.key === bufferKey ? plan : null;
  const setSql = (text: string) => {
    if (bufferKey) setBuffer(bufferKey, text);
  };

  /// Whether THIS tab is the one waiting. A request running in a tab you
  /// have left is still running; it just isn't what you are looking at.
  const translating = !!bufferKey && translatingKeys.includes(bufferKey);
  const refining = !!bufferKey && refiningKeys.includes(bufferKey);

  /// The buffer the editor is actually showing, readable from a callback
  /// that started in a different one. `bufferKey` in a closure is whatever
  /// was on screen when the request went out, which is precisely the thing
  /// an answer must not trust.
  const shownBuffer = useRef(bufferKey);
  useEffect(() => {
    shownBuffer.current = bufferKey;
  }, [bufferKey]);

  const schema = useStore((s) => (conn ? s.schemas[conn.id] : undefined));
  const schemaList = useStore((s) => (conn ? s.schemaList[conn.id] : undefined));
  const activeSchema = useStore((s) => (conn ? s.activeSchema[conn.id] : undefined));
  const toast = useStore((s) => s.toast);
  const slowQueryMs = useStore((s) => s.settings.slowQueryMs);
  const formatStyle = useStore((s) => s.settings.formatStyle);
  const editorHeight = useStore((s) => s.settings.editorHeight);
  const panesFull = useStore((s) => s.settings.panesFull);
  const saveSettings = useStore((s) => s.saveSettings);
  const setSheet = useStore((s) => s.setSheet);
  const askConfirm = useStore((s) => s.askConfirm);
  const flagWriteBlocked = useStore((s) => s.flagWriteBlocked);
  const pinnedCount = conn?.pinnedTables?.length ?? 0;
  /// PartiQL is not SQL. Every string that offers to write the user a
  /// query has to name the language their database actually speaks.
  const lang = queryLanguage(conn?.engine ?? 'postgres');
  /// Whether what Run is pointed at is a question rather than a statement.
  /// Includes prose that happens to open with SELECT — that used to go to
  /// the server and come back as a syntax error.
  const isQuestion = useMemo(() => {
    const target =
      cursor.to > cursor.from
        ? sql.slice(cursor.from, cursor.to)
        : (statementAt(splitStatements(sql, conn?.engine ?? 'postgres'), cursor.from)?.sql ?? sql);
    return looksLikeQuestion(target);
  }, [sql, cursor, conn?.engine]);

  /// Drives the Run button's label, so it is obvious BEFORE you press it
  /// that the next keystroke translates rather than executes. A question
  /// with no CLI to translate it is still a question, but the button must
  /// not promise something this machine cannot do.
  const willTranslate = isQuestion && !noAi;

  /// DynamoDB's whole hazard is that cost is invisible in the syntax: the
  /// same SELECT is a key lookup or a read of the entire table depending on
  /// which attribute you filtered, and you find out from the bill. So the
  /// answer goes above the editor BEFORE you run, not in a plan afterwards.
  const dynamo = useMemo(() => {
    if (conn?.engine !== 'dynamodb') return null;
    const target =
      cursor.to > cursor.from
        ? sql.slice(cursor.from, cursor.to)
        : (statementAt(splitStatements(sql, 'dynamodb'), cursor.from)?.sql ?? sql);
    if (!target.trim() || looksLikeQuestion(target)) return null;
    const name = parseTarget(target).table;
    const table = name
      ? schema?.schemas
          .flatMap((sc) => sc.tables)
          .find((t) => t.name === name)
      : undefined;
    const shape =
      table && table.primaryKey.length
        ? {
            name: table.name,
            keys: { partitionKey: table.primaryKey[0], sortKey: table.primaryKey[1] ?? null },
            indexes: table.indexes.map((i) => ({
              name: i.name,
              keys: { partitionKey: i.columns[0], sortKey: i.columns[1] ?? null },
              type: 'gsi' as const,
              projection: 'ALL',
            })),
          }
        : undefined;
    // The clauses PartiQL does not have. Said here, before Run, because the
    // server's version of this is "Unsupported clause: LIMIT at 5:7:3" —
    // true, unhelpful, and arriving after you have waited for it.
    const prepared = prepareStatement(target);
    return {
      access: analyzePartiql(target, shape),
      notes: [prepared.note, orderByProblem(target, shape)].filter(
        (n): n is string => Boolean(n),
      ),
    };
  }, [conn?.engine, sql, cursor, schema]);

  const dynamoAccess = dynamo?.access ?? null;

  const logCount = useQuery((s) => s.log.length);

  const statementCount = useMemo(
    () => splitStatements(sql, conn?.engine ?? 'postgres').length,
    [sql, conn?.engine],
  );
  const schemaError = useStore((s) => (conn ? s.schemaError[conn.id] : undefined));
  const connectError = useStore((s) => (conn ? s.connectError[conn.id] : undefined));
  const setConnectError = useStore((s) => s.setConnectError);
  const schemaLoading = useStore((s) => (conn ? s.schemaLoading[conn.id] : false));
  const loadSchema = useStore((s) => s.loadSchema);
  const loadSchemaList = useStore((s) => s.loadSchemaList);
  /// Whether the host is actually up. Pushed from main, so it also catches
  /// a connection that died under us — which is what produced "mysql
  /// adapter is not connected" as a failed row in the log, twenty seconds
  /// after the last query on the same tab worked.
  const live = useStore((s) => (conn ? s.connState[conn.id] : undefined));
  const connected = live === 'open';
  const [connecting, setConnecting] = useState(false);
  const connect = async () => {
    if (!conn || connecting) return;
    setConnecting(true);
    try {
      // `conn:open` explicitly, rather than leaning on the one loadSchema
      // does for itself: loadSchema returns immediately when a catalog is
      // already cached, and a session that died under us still has its
      // catalog — so pressing Connect opened nothing, said nothing, and
      // the button just blinked. Forced for the same reason: the cached
      // catalog was read from a session that no longer exists.
      const opened = await window.overdb.invoke('conn:open', conn.id);
      if (!opened.ok) {
        setConnectError(conn.id, opened.error ?? 'Could not connect.');
        return;
      }
      // A reconnected session has no catalog and no schema selected, and
      // completion going dead is a stranger failure than not being
      // connected.
      await loadSchema(conn.id, { force: true });
      await loadSchemaList(conn.id);
      const failed = useStore.getState().schemaError[conn.id];
      toast(
        failed
          ? `Connected, but the schema could not be read: ${failed}`
          : `Connected to ${conn.name}.`,
        failed ? 'error' : undefined,
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setConnecting(false);
    }
  };
  const switchSchema = useStore((s) => s.switchSchema);
  const { tabs, active, running, run, cancel, setActive, togglePinned, closeTabs, sortBy, filterBy, runEdit } = useQuery();
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; index: number } | null>(null);
  const [bufferMenu, setBufferMenu] = useState<{ x: number; y: number; key: string } | null>(null);
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | null>(null);

  /// Every result tab into one file. Says what is missing rather than
  /// leaving a short file to look complete: a tab cut off at the row cap,
  /// one that failed, one that never finished.
  const exportAll = async (format: ExportAllFormat) => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
    const ext = format === 'json' ? 'json' : 'ndjson';
    const data = exportAllResults(tabs, format);
    const rows = tabs.reduce((n, t) => n + (t.columns.length ? t.rows.length : 0), 0);
    try {
      const res = await window.overdb.invoke('app:saveFile', {
        suggestedName: `results-${stamp}.${ext}`,
        data,
        extensions: format === 'json' ? ['json'] : ['ndjson', 'txt', 'tsv'],
        message: `${rows.toLocaleString()} rows from ${tabs.length} result${tabs.length === 1 ? '' : 's'}`,
      });
      if (res.error) return toast(res.error, 'error');
      if (!res.saved) return;
      const cut = tabs.filter((t) => t.truncated || t.status === 'cancelled').length;
      const failed = tabs.filter((t) => t.status === 'error').length;
      const caveats = [
        cut ? `${cut} cut off at the row limit or cancelled` : '',
        failed ? `${failed} failed` : '',
      ].filter(Boolean);
      toast(
        `Saved ${rows.toLocaleString()} rows to ${res.path}${caveats.length ? ` — ${caveats.join(', ')}` : ''}`,
        caveats.length ? 'error' : undefined,
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  /// Whether a standing pane has the whole main column.
  ///
  /// Only health, slow queries and the map: the ones designed to use the
  /// room, and each renders its own control to give it back. The diagram,
  /// history and log keep the docked layout, which is what they were drawn
  /// for — an expanded pane with no way out is worse than a cramped one.
  const paneFull =
    panesFull && (active === HEALTH_TAB || active === SLOW_TAB || active === MAP_TAB);
  const toggleFull = () => saveSettings({ panesFull: !panesFull });
  /// Back to the answer you last ran, which is tab 0 when there is one.
  const closePane = () => setActive(tabs.length > 0 ? 0 : LOG_TAB);

  /// Put a statement somewhere it can be edited, and make sure it can be
  /// SEEN.
  ///
  /// Two separate reasons this is not `appendSuggestion`. A statement
  /// pulled out of the server's own history is not a continuation of what
  /// you were writing — it is somebody else's query, normalized, with `?`
  /// where the values were — so it gets a tab of its own rather than being
  /// welded onto the end of yours, and the query you already had stays
  /// there to compare against.
  ///
  /// And a pane filling the window hides the editor the statement just
  /// landed in, which made the button read as having done nothing at all.
  /// Going somewhere is part of the action, not a side effect of it.
  const editStatement = (text: string, note: string) => {
    openSuggestion(text, note);
    if (paneFull) closePane();
  };
  const current: ResultTab | undefined = tabs[active];

  /// The result of the statement the PLAN is about.
  ///
  /// Not `current`. While the plan is showing, `active` is the plan's own
  /// index of -1, so `tabs[active]` was undefined every single time — and
  /// the plan reported "not run" even immediately after running the very
  /// statement it was describing. That took the waste ratio, the returned
  /// count and the closing comparison on the river out of the one view
  /// built around them.
  ///
  /// Matched on the statement text because both sides keep it unbound: the
  /// tab from `splitStatements`, the plan from what was handed to EXPLAIN.
  /// A plan opened for something never run — a statement out of the
  /// slow-query pane — matches nothing and still says "not run", which
  /// there is correct.
  const plannedResult = useMemo(() => {
    // `sql` is absent on a plan that failed to parse, and a plan with no
    // statement behind it can never be matched to a result.
    if (!bufferPlan?.sql) return null;
    const want = bufferPlan.sql.trim();
    const tab = tabs.find((t) => t.status === 'done' && t.sql.trim() === want);
    return tab ? { rowCount: tab.rowCount, durationMs: tab.durationMs } : null;
  }, [bufferPlan, tabs]);

  // Hand the plan to overcli, where the code behind the statement lives.
  // The plan and its findings go; the result's rows never do. Whether
  // overcli is installed is the button's business — see OvercliButton.
  const sendPlanToOvercli =
    conn && bufferPlan?.sql
      ? () =>
          void sendToOvercli(conn.id, {
            kind: 'slow-query',
            title: `${statementTitle(bufferPlan.sql!, 'Slow query')} (${conn.name})`,
            summary: planSummary(
              planFindings(bufferPlan.rows, tableAliases(bufferPlan.sql!)),
              plannedResult,
            ),
            evidence: { sql: bufferPlan.sql, plan: bufferPlan.raw, envs: [conn.env] },
          })
      : undefined;

  /// Table or chart, for whichever result is in front.
  ///
  /// One setting for the pane rather than one per tab: charting is a mode
  /// you are in — having asked for a picture of statement one, being handed
  /// a grid for statement two is a tab's worth of clicking to get back to
  /// where you already were.
  /// The statement waiting for a set to be chosen, when more than one
  /// could be meant. Null when nothing is being picked.
  const [pickSetFor, setPickSetFor] = useState<string | null>(null);

  const handOff = useFanout((s) => s.handOff);
  const selectPane = useStore((s) => s.select);
  const sets = useMemo(
    () => (conn ? eligibleSets(envSets, conn.id) : { mine: [], rest: [], all: [] }),
    [envSets, conn],
  );

  /// Hand one statement to an environment set and go there.
  ///
  /// A handoff rather than a direct call because the two panes are never
  /// mounted together: selecting the set unmounts this one. See
  /// `fanoutStore.handOff`.
  const runOnSet = (envSet: EnvSet, statement: string) => {
    setPickSetFor(null);
    const text = statement.trim();
    if (!text) {
      toast('Nothing to run — put the cursor on a statement first.', 'error');
      return;
    }
    handOff(envSet.id, text);
    selectPane({ kind: 'envSet', id: envSet.id });
    toast(`Running on ${envSet.name}.`);
  };

  /// Where a set's members live, for the Run menu: "local · staging · prod,
  /// compared with prod".
  const setDetail = (envSet: EnvSet): string => {
    const envs = [...new Set(envSet.memberIds.map((id) => connections.find((c) => c.id === id)?.env).filter(Boolean))];
    const base = connections.find((c) => c.id === envSet.baselineId);
    return `${envs.join(' · ')}${base ? `, compared with ${base.name}` : ''}`;
  };

  const [resultView, setResultView] = useState<'table' | 'chart'>('table');
  /// Whether the thing on screen is a result grid at all. A write's outcome,
  /// an error, a plan and the standing tabs all have nothing to draw.
  const gridShowing =
    active >= 0 &&
    current !== undefined &&
    current.status !== 'error' &&
    current.columns.length > 0;

  /// The catalog in the vocabulary the edit check wants: which columns of
  /// which table address exactly one row.
  const keyedTables = useMemo(
    (): KeyedTable[] =>
      (schema?.schemas ?? []).flatMap((sc) =>
        sc.tables.map((t) => ({
          schema: sc.name,
          name: t.name,
          primaryKey: t.primaryKey,
          indexes: t.indexes,
        })),
      ),
    [schema],
  );

  /// Editing is offered only where the write can be proved to hit one row —
  /// and where it cannot, the grid says which part failed rather than
  /// ignoring the double-click. DynamoDB is excluded for now: addressing an
  /// item needs its full key, and the write has no server-side read-only to
  /// fall back on.
  /// The DynamoDB table a result came from, with its key schema — the half
  /// an item update cannot be written without.
  const dynamoShapeOf = (statement: string) => {
    const name = parseTarget(statement).table;
    const info = name
      ? schema?.schemas.flatMap((sc) => sc.tables).find((t) => t.name === name)
      : undefined;
    return info ? shapeFromTableInfo(info) : undefined;
  };

  const canEdit = (columnIndex: number): { ok: boolean; reason?: string } => {
    if (!conn || !current) return { ok: false };
    if (current.kind !== 'read') return { ok: false, reason: 'This result is not a query.' };
    const check =
      conn.engine === 'dynamodb'
        ? dynamoEditTarget(current.columns, current.sql, dynamoShapeOf(current.sql), columnIndex)
        : editTarget(current.columns, columnIndex, keyedTables);
    return check.ok ? { ok: true } : { ok: false, reason: check.reason };
  };

  const editCell = (rowIndex: number, columnIndex: number, value: string | null) => {
    if (!conn || !current) return;
    if (conn.engine === 'dynamodb') {
      editItem(rowIndex, columnIndex, value);
      return;
    }
    const check = editTarget(current.columns, columnIndex, keyedTables);
    if (!check.ok) {
      toast(check.reason, 'error');
      return;
    }
    // Writes off is not a failure to explain after the fact: the toggle in
    // the header is the answer, so it pulses rather than the server refusing
    // a statement nobody needed to send.
    if (!conn.writesEnabled) {
      flagWriteBlocked(conn.id);
      toast('Writes are off for this connection — the toggle is in the header.', 'error');
      return;
    }

    const keyValues = check.target.keys.map((k) => current.rows[rowIndex][k.index]);
    const { sql, params } = buildUpdate(check.target, value, keyValues, conn.engine);

    askConfirm({
      title: `Update one row in ${check.target.table}?`,
      body:
        `${previewUpdate(sql, params, conn.engine)}\n\n` +
        `Addressed by its ${check.target.keySource}, so it changes exactly this row.` +
        (conn.env === 'prod' ? ' This connection is production.' : ''),
      confirmLabel: 'Update',
      destructive: conn.env === 'prod',
      onConfirm: async () => {
        const result = await runEdit(active, { sql, params }, conn.engine);
        if (!result.ok) toast(result.error ?? 'The update failed.', 'error');
        else if (result.affectedRows === 0) {
          toast('Nothing matched — the row is no longer there.', 'error');
        } else toast('Updated.');
      },
    });
  };

  /// Writing one attribute of one item.
  ///
  /// The confirmation says more than the SQL one does, because the guarantee
  /// is weaker: DynamoDB has no server-side read-only mode, so the toggle
  /// overdb offers is a UX guard and the IAM policy on these credentials is
  /// the only thing that actually stops a write.
  const editItem = (rowIndex: number, columnIndex: number, value: string | null) => {
    if (!conn || !current) return;
    const check = dynamoEditTarget(
      current.columns,
      current.sql,
      dynamoShapeOf(current.sql),
      columnIndex,
    );
    if (!check.ok) {
      toast(check.reason, 'error');
      return;
    }
    if (!conn.writesEnabled) {
      flagWriteBlocked(conn.id);
      toast('Writes are off for this connection — the toggle is in the header.', 'error');
      return;
    }

    const cell = (index: number) => {
      const raw = current.rows[rowIndex][index];
      return {
        text: raw === null || typeof raw === 'object' ? null : String(raw),
        kind: current.columns[index].kind,
      };
    };
    const { sql, params, preview } = buildItemUpdate(
      check.target,
      { text: value, kind: current.columns[columnIndex].kind },
      check.target.keys.map((k) => cell(k.index)),
    );

    askConfirm({
      title: `Update one item in ${check.target.table}?`,
      body:
        `${preview}\n\n` +
        'Addressed by its full primary key, so it changes exactly this item. DynamoDB has no ' +
        'server-side read-only mode — what actually permits this write is the IAM policy on ' +
        'these credentials.' +
        (conn.env === 'prod' ? ' This connection is production.' : ''),
      confirmLabel: 'Update',
      destructive: conn.env === 'prod',
      onConfirm: async () => {
        const result = await runEdit(active, { sql, params }, conn.engine);
        if (!result.ok) toast(result.error ?? 'The update failed.', 'error');
        else toast('Updated.');
      },
    });
  };

  const targetSql = (): string => {
    if (cursor.to > cursor.from) return sql.slice(cursor.from, cursor.to);
    const engine = conn?.engine ?? 'postgres';
    return statementAt(splitStatements(sql, engine), cursor.from)?.sql ?? sql;
  };

  /// Which value chip has its panel open, and where the chip is on screen.
  /// Held here rather than in the editor: the editor knows where the hole
  /// is and nothing about where values are kept.
  const [openParam, setOpenParam] = useState<{ slot: ParamSlot; at: DOMRect } | null>(null);

  /// Fill a statement's placeholders for THIS connection, or say why it
  /// cannot be filled. Used by everything that sends SQL from this pane
  /// other than Run, which binds inside the query store.
  ///
  /// EXPLAIN needs this as much as the run does: Postgres refuses to plan a
  /// statement whose `$1` has no value, and the engines that accept one
  /// plan a shape rather than the search you were about to do.
  const bound = (statement: string): { sql: string; params?: unknown[] } | null => {
    if (!conn) return null;
    const holes = paramSlots(statement, conn.engine);
    if (holes.length === 0) return { sql: statement };
    const target = { connectionId: conn.id, env: conn.env };
    const library = useStore.getState().params;
    const unfilled = unfilledParams(resolveParams(holes, library, target));
    if (unfilled.length > 0) {
      toast(`Needs a value for ${unfilled.map((u) => u.label).join(', ')}.`, 'error');
      return null;
    }
    try {
      return bindFor(statement, conn.engine, library, target);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
      return null;
    }
  };

  /// The span Run is about to act on, so a translation can replace exactly
  /// that and leave the rest of the buffer alone.
  const targetRange = (): { from: number; to: number } => {
    if (cursor.to > cursor.from) return { from: cursor.from, to: cursor.to };
    const stmt = statementAt(splitStatements(sql, conn?.engine ?? 'postgres'), cursor.from);
    // Through the semicolon: the replacement brings its own, and leaving the
    // old one behind is how a lone `;` ends up on a line of its own.
    return stmt ? { from: stmt.start, to: replaceEnd(sql, stmt.end) } : { from: 0, to: sql.length };
  };

  /// Everything a model-written answer needs to find its way back: the tab
  /// that asked, the span it was asked about, and the text that was in that
  /// span. Captured BEFORE the request goes out, because none of it is
  /// guaranteed to still be in front of you when the answer arrives.
  type Target = { key: string; from: number; to: number; was: string };

  const targetFor = (range: { from: number; to: number }): Target | null =>
    bufferKey ? { key: bufferKey, ...range, was: sql.slice(range.from, range.to) } : null;

  /// Put a model's answer back where it was asked for.
  ///
  /// A translation takes seconds, and during those seconds you are free to
  /// open another tab or another connection entirely — which used to drop
  /// the SQL into whatever was on screen when it landed, over a range
  /// measured against a different document. So the tab that asked is the tab
  /// that gets it:
  ///
  ///  - still looking at it: through the editor, so it joins the undo
  ///    history and leaves the cursor on what arrived;
  ///  - moved on: written straight into that buffer, and the toast says
  ///    which tab to go and read.
  ///
  /// Either way the span is re-found by its text rather than trusted by
  /// offset — see `relocate`. If it has gone, so has the question the answer
  /// was to, and dropping it beats overwriting whatever took its place.
  const deliver = (target: Target, replacement: string, note: string): void => {
    const buffers = useStore.getState().buffers;
    const text = buffers[target.key];
    if (text === undefined) {
      toast('That tab was closed — the answer had nowhere to go.', 'error');
      return;
    }
    const at = relocate(text, target);
    if (!at) {
      toast('That statement has changed since you asked — nothing was replaced.', 'error');
      return;
    }
    if (shownBuffer.current === target.key) {
      setInject((p) => ({ text: replacement, nonce: p.nonce + 1, mode: 'replace', range: at }));
      toast(note);
      return;
    }
    const next = text.slice(0, at.from) + replacement + text.slice(at.to);
    setBuffer(target.key, next);
    // Named by the tab's label rather than "the other tab": with several
    // connections open, which one you walked away from is exactly the thing
    // you have stopped remembering by the time this arrives.
    toast(`${note} — in the ${bufferLabel(next)} tab you started it from.`);
  };

  /// The statement in flight, or the one Run is about to send. Drives the
  /// progress bar's colour.
  const runningSeverity = useMemo((): Severity => {
    if (translating) return 'read';
    const inFlight = tabs.find((t) => t.status === 'running');
    return severity(inFlight?.sql ?? targetSql());
  }, [translating, tabs, sql, cursor, conn?.engine]);


  /// What Run actually runs, in priority order: an explicit selection, then
  /// the statement the cursor is in. Executing the whole buffer because it
  /// happens to be open is how a scratch query above a real one gets run by
  /// accident — every other client works this way for that reason.

  /// Typing a question where SQL goes is a reasonable thing to do, and
  /// making you retype it into a side panel is not. So ⌘↵ on plain English
  /// TRANSLATES rather than runs — and then stops, leaving the SQL in front
  /// of you. Running it is still your keystroke; nothing here executes what
  /// a model wrote.
  const translate = async (rawQuestion: string) => {
    if (!conn || !bufferKey || translatingRef.current.has(bufferKey)) return;
    // Twenty statements' worth of muscle memory puts a semicolon on the end
    // of the question too. It terminates a statement; it is not part of what
    // was asked, so it never reaches the model or the comment we leave.
    const question = stripTrailingSemicolons(rawQuestion);
    if (!question) return;
    const target = targetFor(targetRange());
    if (!target) return;
    translatingRef.current.add(target.key);
    // Asked again here rather than trusted from mount: a CLI installed
    // while overdb was open should work on the next ⌘↵, not the next launch.
    const detected = await window.overdb.invoke('ai:detect');
    setAiTools(detected);
    const preferred = useStore.getState().settings.aiTool;
    const tool =
      preferred && detected[preferred]
        ? preferred
        : (['claude', 'codex', 'gemini'] as const).find((t) => detected[t]);
    if (!tool) {
      // Nothing to translate with, so the question stays exactly as typed —
      // sending English to the server would only trade this for a syntax
      // error. The panel says what is missing; a toast would be gone before
      // you had read which three names to look for.
      setTranslateNote(NO_AI_NOTE);
      toast('No AI CLI found — that text was left alone.', 'error');
      translatingRef.current.delete(target.key);
      return;
    }
    setTranslatingKeys((keys) => [...keys, target.key]);
    setTranslateNote(null);
    try {
      const result = await window.overdb.invoke('ai:ask', {
        connectionId: conn.id, tool, mode: 'sql', question, editorText: sql,
        pinned: conn.pinnedTables,
      });
      if (!result.ok || !result.sql) {
        // The message is the answer here: the model has usually named the
        // missing table or the wrong schema. Showing it beats a toast that
        // says only that something went wrong.
        setTranslateNote(result.message?.trim() || result.error || 'No answer came back.');
        toast(result.error ?? `No ${lang} in the answer — see the panel below.`, 'error');
        return;
      }
      // The question is kept as a comment above the query: it documents the
      // intent, and it is what you edit if the translation missed.
      // Formatted here rather than requested in the prompt: a model asked
      // for a layout complies most of the time, and "most of the time" is
      // what makes generated code tiring to read.
      const replacement =
        `-- ${question.replace(/\s+/g, ' ').trim()}\n` +
        `${ensureTerminated(formatSql(result.sql, formatStyle))}\n`;
      deliver(target, replacement, 'Translated — read it, then ⌘↵ to run.');
      setTranslateNote(null);
    } finally {
      translatingRef.current.delete(target.key);
      setTranslatingKeys((keys) => keys.filter((k) => k !== target.key));
    }
  };

  /// Reformat every statement in the buffer, one blank line between each.
  /// Questions are left exactly as written — running English through a SQL
  /// formatter would be nonsense.
  const formatBuffer = () => {
    if (!conn || !sql.trim()) return;
    const next = splitStatements(sql, conn.engine)
      .map((s) => (looksLikeQuestion(s.sql) ? s.sql : ensureTerminated(formatSql(s.sql, formatStyle))))
      .join('\n\n');
    if (next === sql.trim()) return;
    setInject((p) => ({
      text: next,
      nonce: p.nonce + 1,
      mode: 'replace',
      range: { from: 0, to: sql.length },
    }));
    toast('Formatted.');
  };

  /// The `--` lines a statement opens with, which for a generated one are
  /// the question it came from. Kept across a rewrite and added to: the
  /// record of how a query got here is worth more than a tidy top line, and
  /// it is the only thing that says a model was involved at all.
  const leadingComments = (text: string): string[] => {
    const out: string[] = [];
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) {
        if (out.length) break;
        continue;
      }
      if (t.startsWith('--')) out.push(t);
      else break;
    }
    return out;
  };

  /// Change one statement to a follow-up instruction. Everything here is
  /// deliberately the same shape as a translation: the model writes, overdb
  /// puts the text in front of you, and running it is still your keystroke.
  const refineStatement = async (
    statement: { sql: string; from: number; to: number },
    instruction: string,
  ) => {
    if (!conn || !bufferKey || refiningKeys.includes(bufferKey)) return;
    const target = targetFor({ from: statement.from, to: replaceEnd(sql, statement.to) });
    if (!target) return;
    const detected = await window.overdb.invoke('ai:detect');
    setAiTools(detected);
    const preferred = useStore.getState().settings.aiTool;
    const tool =
      preferred && detected[preferred]
        ? preferred
        : (['claude', 'codex', 'gemini'] as const).find((t) => detected[t]);
    if (!tool) {
      setTranslateNote(NO_AI_NOTE);
      toast('No AI CLI found — nothing was changed.', 'error');
      return;
    }
    setRefiningKeys((keys) => [...keys, target.key]);
    try {
      const result = await window.overdb.invoke('ai:ask', {
        connectionId: conn.id, tool, mode: 'refine', question: instruction,
        editorText: statement.sql, pinned: conn.pinnedTables,
      });
      if (!result.ok || !result.sql) {
        setTranslateNote(result.message?.trim() || result.error || 'No answer came back.');
        toast(result.error ?? `No ${lang} in the answer — see the panel below.`, 'error');
        return;
      }
      const replacement =
        [...leadingComments(statement.sql), `-- then: ${instruction.replace(/\s+/g, ' ').trim()}`]
          .join('\n') +
        `\n${ensureTerminated(formatSql(result.sql, formatStyle))}\n`;
      deliver(target, replacement, 'Rewritten — read it, then ⌘↵ to run.');
      setTranslateNote(null);
    } finally {
      setRefiningKeys((keys) => keys.filter((k) => k !== target.key));
    }
  };

  const doRun = () => {
    // Deliberately not gated on `connected`: the run itself reopens the
    // session. Pressing Run when the dot is hollow is a request to run, not
    // a mistake to be corrected with a disabled button.
    if (!conn) return;
    const target = targetSql();
    if (looksLikeQuestion(target)) {
      // Known-missing CLI: say so here rather than starting a translation
      // that can only end in the same sentence a second later.
      if (noAi) {
        setTranslateNote(NO_AI_NOTE);
        return;
      }
      void translate(target);
      return;
    }
    // The note takes the whole results area, so it has to go the moment
    // something real is on its way — otherwise you run a query, get 29 rows,
    // and are still reading the model's last answer.
    setTranslateNote(null);
    void run(conn.id, target, conn.engine);
  };

  const doRunAll = () => {
    if (!conn) return;
    setTranslateNote(null);
    void run(conn.id, sql, conn.engine);
  };

  /// The note belongs to the connection it was asked about. Carrying it
  /// across a switch means the results pane is answering a question about a
  /// different database than the one named in the header.
  useEffect(() => {
    setTranslateNote(null);
  }, [conn?.id]);

  // Escape cancels, from anywhere in the pane including inside the editor.
  // Capture phase so CodeMirror does not swallow it first — but only while
  // something is actually running, so Escape keeps closing the completion
  // popup the rest of the time.
  useEffect(() => {
    if (!running) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      void cancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [running, cancel]);

  // ⌘I opens and closes Ask, as the button's tooltip has always said.
  // Capture phase, because inside the editor CodeMirror binds Mod-i to
  // "select the enclosing syntax node" and would take it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'i') return;
      if (useStore.getState().sheet || useStore.getState().paletteOpen) return;
      e.preventDefault();
      e.stopPropagation();
      setAskOpen((v) => !v);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const selectionKey = selection && 'id' in selection ? `${selection.kind}:${selection.id}` : null;
  useEffect(() => {
    useQuery.getState().reset(selectionKey);
  }, [selectionKey]);

  // The Plan tab disappears with its buffer; sitting on -1 afterwards would
  // show the empty-editor hint under a tab bar with nothing selected.
  useEffect(() => {
    if (active === -1 && !bufferPlan) setActive(0);
  }, [active, bufferPlan, setActive]);

  // Bring the Plan tab forward once it exists — never before.
  useEffect(() => {
    if (focusPlan && bufferPlan) {
      setActive(-1);
      setFocusPlan(0);
    }
  }, [focusPlan, bufferPlan, setActive]);

  // Introspect in the background as soon as a connection is selected, so
  // completion is live by the time you finish typing `select `.
  useEffect(() => {
    if (!conn) return;
    const id = conn.id;
    // Sequenced, not fired in parallel: both want the connection open, and
    // opening is now idempotent, but doing the catalog first means the
    // schema list never delays completion.
    void (async () => {
      await loadSchema(id);
      await loadSchemaList(id);
    })();
  }, [conn?.id, loadSchema, loadSchemaList]);

  if (!conn) {
    // A set gets the editor too. Selecting one used to swap the editor out
    // for a list of its members, which answered "what is in this set" and
    // left the reason it exists — running one statement across all of it —
    // with no way in at all.
    if (envSet) return <FanoutPane key={envSet.id} envSet={envSet} />;
    return (
      <div className="h-full flex items-center justify-center text-xs text-ink-muted px-8 text-center">
        Pick a connection to start querying, or group a few into an environment set.
      </div>
    );
  }

  return (
    <div className="h-full flex min-h-0">
      {tablesOpen && (
        <div className="shrink-0 min-h-0 w-[320px]">
          <TableBrowser
            conn={conn}
            onInsert={(text) =>
              setInject((p) => ({
                text: ensureTerminated(text),
                nonce: p.nonce + 1,
                mode: 'append',
              }))
            }
            onClose={() => setTablesOpen(false)}
          />
        </div>
      )}
      <div className="flex-1 min-w-0 flex flex-col min-h-0">
      {/* The header in three parts, sorted by what each thing IS rather than
          how important it is: where you are and what state it is in on the
          left, what you can do on the right, and one primary action. The
          actions that apply to ONE statement — plan, explain, refine, run
          on a set — live on the statement's own strip (SqlEditor), where
          they cannot be misread as applying to the whole buffer.

          Every environment is named here, in the sidebar's colours, and
          each is louder than the one below it: see ENV_HEADER. */}
      <div
        className={`flex items-center gap-1.5 pl-3.5 pr-3 h-11 border-b shrink-0 ${
          (conn.env && ENV_HEADER[conn.env]?.strip) || 'border-card'
        }`}
      >
        <span className={`shrink-0 text-[10px] font-semibold ${TAG_TEXT[conn.variant ?? conn.engine]}`}>
          {variantLabel(conn.variant, conn.engine)}
        </span>
        <span className="ml-1 text-[13px] font-semibold text-ink truncate max-w-[220px]" title={conn.name}>
          {conn.name}
        </span>
        {conn.id === 'overdb-proxy' && (
          <span className="shrink-0 text-[11px] text-ink-muted" title="This connection goes through the proxy, so it queries whatever the Services switch in the title bar points at.">
            follows the Services switch
          </span>
        )}
        {schemaList && schemaList.length > 0 && (
          <>
            <span className="text-ink-faint" aria-hidden="true">/</span>
            <select
              value={activeSchema ?? ''}
              onChange={(e) => void switchSchema(conn.id, e.target.value)}
              title={conn.engine === 'mysql' ? 'Active database' : 'Active schema'}
              aria-label={conn.engine === 'mysql' ? 'Active database' : 'Active schema'}
              className="bg-transparent font-mono text-[12px] text-ink rounded px-1 py-1 max-w-[200px] outline-none cursor-pointer hover:bg-wash-strong focus-visible:ring-1 focus-visible:ring-accent"
            >
              {activeSchema && !schemaList.includes(activeSchema) && (
                <option value={activeSchema}>{activeSchema}</option>
              )}
              {schemaList.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </>
        )}
        {conn.env && ENV_HEADER[conn.env] && (
          <span
            className={`shrink-0 text-[10px] font-semibold tracking-wide px-1.5 py-0.5 rounded ${ENV_HEADER[conn.env]!.tag}`}
            title={`This connection is marked ${ENV_HEADER[conn.env]!.label.toLowerCase()}.`}
          >
            {ENV_HEADER[conn.env]!.label}
          </span>
        )}
        <span className="w-px h-4 bg-rule mx-1.5 shrink-0" aria-hidden="true" />
        <ConnectionState
          conn={conn}
          pinnedCount={pinnedCount}
          onPickTables={() => setSheet({ kind: 'pickTables', connectionId: conn.id })}
        />
        <AgentsChip conn={conn} />
        {connectError ? null : schemaError ? (
          <button
            onClick={() => void loadSchema(conn.id, { force: true })}
            title={`Completion is off because the catalog could not be read: ${schemaError}`}
            className="text-[11px] px-2 py-1 rounded bg-warn/10 text-warn/90 border border-warn/25"
          >
            no schema — retry
          </button>
        ) : schemaLoading ? (
          <span className="text-[11px] text-ink-faint px-2">reading schema…</span>
        ) : schema ? (
          // The table count is the door to the tables themselves: it was a
          // label beside a "Tables" button that did the same job.
          <button
            onClick={() => setTablesOpen((v) => !v)}
            aria-pressed={tablesOpen}
            title="Browse tables and build a query from their keys"
            className={`h-7 px-2 rounded-[5px] flex items-center gap-1.5 text-[12px] ${
              tablesOpen ? 'bg-accent/15 text-ink' : 'text-ink-muted hover:text-ink hover:bg-wash-strong'
            }`}
          >
            <TableGrid />
            {schema.schemas.reduce((n, sc) => n + sc.tables.length, 0)} tables
            {/* A count that silently excludes most of the account is worse
                than no count, so the filter is stated wherever it applies. */}
            {conn.tableFilter && (
              <span className="text-ink-faint" title={`Showing only ${conn.tableFilter}`}>· filtered</span>
            )}
          </button>
        ) : null}

        <div className="flex-1" />

        {!connected && !running && (
          // Connect stays reachable — it also loads the catalog, which Run
          // does not — but it no longer stands IN the Run slot. Running
          // while disconnected reconnects on the way, so a hollow dot is
          // not a reason to make you press two buttons.
          <button
            onClick={() => void connect()}
            disabled={connecting}
            className="h-7 text-[12px] px-2.5 rounded-[5px] border border-warn/50 text-warn-strong hover:bg-warn/10 disabled:opacity-40"
            title={
              live === 'error'
                ? 'The last attempt to connect failed — try again'
                : 'Not connected — Run reconnects on its own; this also reloads the schema'
            }
          >
            {connecting ? 'Connecting…' : 'Connect'}
          </button>
        )}

        <div className="relative">
          <button
            onClick={() => setMoreMenu((v) => !v)}
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={moreMenu}
            title="More actions"
            className={`w-7 h-7 rounded-[5px] flex items-center justify-center ${
              moreMenu ? 'bg-wash-strong text-ink' : 'text-ink-muted hover:text-ink hover:bg-wash-strong'
            }`}
          >
            <Dots />
          </button>
          <Dropdown open={moreMenu} onClose={() => setMoreMenu(false)} label="More actions" width={280}>
            <MenuItem
              icon={<Wand />}
              label="Format all statements"
              kbd="⇧⌥F"
              disabled={!sql.trim()}
              onSelect={() => {
                setMoreMenu(false);
                formatBuffer();
              }}
            />
            <MenuItem
              icon={<Sparkle className="w-3 h-3" />}
              tone="ai"
              label="Tables the AI always sees…"
              detail={pinnedCount > 0 ? `${pinnedCount} pinned` : 'None pinned — it picks from your question'}
              onSelect={() => {
                setMoreMenu(false);
                setSheet({ kind: 'pickTables', connectionId: conn.id });
              }}
            />
            {!conn.branchOf && !isProxyConnectionId(conn.id) && devInstanceRefusal(conn) === null && (
              <MenuItem
                label={conn.env === 'local' ? 'Create a base…' : 'Copy to this machine…'}
                detail={conn.env === 'local' ? 'A small copy of this database, enough to log in — branches start from it' : `A small copy of ${conn.name} you can write to and branch from — only reads it`}
                onSelect={() => {
                  setMoreMenu(false);
                  setSheet({ kind: 'baseline', connectionId: conn.id });
                }}
              />
            )}
            <MenuItem
              label="Branches…"
              detail="Branches of the base, and what your services see"
              onSelect={() => {
                setMoreMenu(false);
                setSheet({ kind: 'tickets' });
              }}
            />
            <MenuDivider />
            <MenuItem
              label="Keyboard shortcuts"
              kbd="⌘/"
              onSelect={() => {
                setMoreMenu(false);
                setSheet({ kind: 'shortcuts' });
              }}
            />
          </Dropdown>
        </div>

        {/* Everything that hands work to a model, together and in the AI
            hue — so which buttons send something to a model is a thing you
            can see rather than one you have to remember. */}
        <div className="flex items-center h-7 mx-1 rounded-md border border-ai/30 overflow-hidden">
          <button
            onClick={() => setAskOpen((v) => !v)}
            aria-pressed={askOpen}
            title="Ask about this database (⌘I)"
            className={`h-full px-2.5 flex items-center gap-1.5 text-[12px] text-ai ${askOpen ? 'bg-ai/15' : 'hover:bg-ai/10'}`}
          >
            <Sparkle />
            Ask
            <kbd className="font-mono text-[10px] text-ink-muted">⌘I</kbd>
          </button>
          {conn.env === 'local' && conn.engine !== 'dynamodb' && (
            // Local only: on anything else the sheet would open straight onto
            // its refusal, and a button that always refuses is noise.
            <>
              <span className="w-px h-4 bg-ai/25" aria-hidden="true" />
              <button
                onClick={() => setSheet({ kind: 'seed', connectionId: conn.id })}
                title="Seed this local database with test data for a ticket — you read the plan and the SQL before anything runs"
                className="h-full px-2.5 text-[12px] text-ai hover:bg-ai/10"
              >
                Seed
              </button>
            </>
          )}
        </div>

        {running ? (
          <button
            onClick={() => void cancel()}
            // Red because it stops something already happening. It sits in
            // the slot Run occupied a moment ago, so it has to read as a
            // different kind of action rather than as Run in a new coat.
            className="h-7 min-w-[104px] px-3 rounded-md flex items-center justify-center gap-2 text-[12px] font-semibold bg-bad/15 text-bad-strong border border-bad/40 hover:bg-bad/25"
            title="Cancel — aborts on the server, not just here (Esc)"
          >
            <Stop />
            Cancel <kbd className="font-mono text-[10px] text-bad-strong/70">Esc</kbd>
          </button>
        ) : (
          <div className="relative flex h-7">
            <button
              onClick={doRun}
              disabled={translating}
              className="h-full pl-3 pr-2.5 rounded-l-md flex items-center gap-2 text-[12px] font-semibold bg-accent-strong text-white hover:bg-accent-strong/90 disabled:opacity-40"
              title={
                willTranslate
                  ? `That looks like a question — turn it into ${lang} (⌘↵)`
                  : isQuestion
                    ? 'That looks like a question, but no AI CLI was found to translate it'
                    : cursor.to > cursor.from
                      ? `Run the selected ${lang} (⌘↵)`
                      : 'Run the statement at the cursor (⌘↵)'
              }
            >
              {willTranslate ? <Sparkle /> : <Play />}
              {translating
                ? 'Translating…'
                : willTranslate
                  ? `Turn into ${lang}`
                  : isQuestion
                    ? 'Needs AI'
                    : 'Run'}
              <kbd className="font-mono text-[10px] text-white/75">⌘↵</kbd>
            </button>
            <button
              onClick={() => setRunMenu((v) => !v)}
              aria-label="More ways to run"
              aria-haspopup="menu"
              aria-expanded={runMenu}
              title={statementCount > 1 ? `Run all ${statementCount}, run on a set, or plan only` : 'Run on a set, or plan only'}
              className={`h-full w-[26px] rounded-r-md flex items-center justify-center border-l border-white/25 text-white ${
                runMenu ? 'bg-accent-strong/80' : 'bg-accent-strong hover:bg-accent-strong/90'
              }`}
            >
              <Chevron up={runMenu} />
            </button>
            <Dropdown open={runMenu} onClose={() => setRunMenu(false)} label="Run" width={330}>
              <MenuItem
                icon={<Play />}
                label={cursor.to > cursor.from ? 'Run the selection' : 'Run this statement'}
                detail={firstLine(targetSql())}
                kbd="⌘↵"
                disabled={!targetSql().trim()}
                onSelect={() => {
                  setRunMenu(false);
                  doRun();
                }}
              />
              {statementCount > 1 && (
                <MenuItem
                  icon={<Lines />}
                  label={`Run all ${statementCount} statements`}
                  kbd="⇧⌘↵"
                  onSelect={() => {
                    setRunMenu(false);
                    doRunAll();
                  }}
                />
              )}
              {sets.all.length > 0 && <MenuDivider />}
              {sets.all.length === 1 && (
                <MenuItem
                  icon={<SetIcon />}
                  label={`Run on ${sets.all[0].name}`}
                  detail={setDetail(sets.all[0])}
                  disabled={!targetSql().trim()}
                  onSelect={() => {
                    setRunMenu(false);
                    runOnSet(sets.all[0], targetSql());
                  }}
                />
              )}
              {sets.all.length > 1 && (
                <MenuItem
                  icon={<SetIcon />}
                  label="Run on a set…"
                  detail={`${sets.all.length} sets include ${conn.name}`}
                  disabled={!targetSql().trim()}
                  onSelect={() => {
                    setRunMenu(false);
                    setPickSetFor(targetSql());
                  }}
                />
              )}
              <MenuDivider />
              <MenuItem
                icon={<PlanIcon />}
                label="Plan only"
                detail="EXPLAIN — the statement is not executed"
                kbd="⌥↵"
                disabled={!targetSql().trim()}
                onSelect={() => {
                  setRunMenu(false);
                  void showPlan(targetSql());
                }}
              />
              <MenuItem
                icon={<Sparkle className="w-3 h-3" />}
                tone="ai"
                label="Plan and explain"
                detail="The model reads the plan for you"
                disabled={!targetSql().trim()}
                onSelect={() => {
                  setRunMenu(false);
                  void explain();
                }}
              />
            </Dropdown>
          </div>
        )}
      </div>

      {connectError && (
        <ConnectFailure conn={conn} error={connectError} retrying={connecting}
                        onRetry={() => void connect()} />
      )}

      {dynamoAccess && dynamoAccess.path !== 'unknown' && (
        <div
          className={`shrink-0 px-3.5 py-1.5 border-b text-[11px] leading-snug ${
            dynamoAccess.path === 'scan'
              ? 'bg-warn/10 border-warn/25 text-warn-strong/90'
              : 'bg-good/10 border-good/25 text-good-strong/90'
          }`}
        >
          <span className="font-medium">{accessSummary(dynamoAccess)}</span>
          {dynamoAccess.warnings.map((w) => (
            <span key={w.text} className="ml-2 opacity-90">
              {w.text}
            </span>
          ))}
          {dynamo?.notes.map((n) => (
            <span key={n} className="ml-2 opacity-90">
              {n}
            </span>
          ))}
          {dynamoAccess.suggestion && (
            <button
              onClick={() => {
                // Rewrites FROM "table" to FROM "table"."index" in place,
                // which is the entire fix — the conditions are already right.
                const range = targetRange();
                const text = sql.slice(range.from, range.to).replace(
                  /\bfrom\s+"([^"]+)"/i,
                  (_m, t) => `FROM "${t}"."${dynamoAccess.suggestion!.index}"`,
                );
                setInject((p) => ({ text, nonce: p.nonce + 1, mode: 'replace', range }));
                toast(`Now querying ${dynamoAccess.suggestion!.index}.`);
              }}
              className="ml-2 underline underline-offset-2 hover:text-ink"
            >
              Use {dynamoAccess.suggestion.index}
            </button>
          )}
        </div>
      )}

      {(running || translating) && (
        <div className="h-0.5 bg-card overflow-hidden shrink-0">
          {/* Coloured by what the statement can DO, not by the fact that
              something is happening: a SELECT that runs for a minute is not
              alarming, and a DELETE that runs for a second is. */}
          <div className={`h-full w-1/4 animate-progress-slide ${RUNNING_BAR[runningSeverity]}`} />
        </div>
      )}

      {/* Above the editor rather than beside the results, because these are
          things you WRITE in — putting them next to the answers would read
          as another way of looking at one. */}
      {!paneFull && (
      <div className="flex items-stretch shrink-0 border-b border-card bg-surface-muted overflow-x-auto">
        {bufferKeys.map((key) => (
          <div
            key={key}
            onContextMenu={(e) => {
              e.preventDefault();
              setBufferMenu({ x: e.clientX, y: e.clientY, key });
            }}
            className={`group flex items-center gap-1 pl-3 pr-1.5 py-1 text-[11px] whitespace-nowrap border-b-2 ${
              key === bufferKey
                ? 'border-accent text-ink'
                : 'border-transparent text-ink-faint hover:text-ink-muted'
            }`}
          >
            <button
              onClick={() => conn && selectBuffer(conn.id, key)}
              title={buffers[key] || 'Empty tab'}
              className="flex items-baseline gap-1.5"
            >
              {bufferLabel(buffers[key] ?? '')}
              {/* Only when it differs from where the session actually is.
                  Switching to this tab MOVES the session — that is a thing
                  to be told before you click, not after. */}
              {bufferSchema[key] && bufferSchema[key] !== activeSchema && (
                <span className="text-[10px] text-warn/70" title={`Opening this tab switches to ${bufferSchema[key]}`}>
                  {bufferSchema[key]}
                </span>
              )}
            </button>
            {/* Only on the tab you are on, and only on hover: a row of close
                buttons invites the one misclick that loses a query. */}
            <button
              onClick={() => conn && closeBufferAsking(conn.id, key)}
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-ink-faint hover:text-ink px-1 rounded"
              title={bufferKeys.length > 1 ? 'Close this tab' : 'Clear this tab'}
              aria-label="Close tab"
            >
              ×
            </button>
          </div>
        ))}
        <button
          onClick={() => conn && newBuffer(conn.id)}
          className="px-2.5 text-[11px] text-ink-faint hover:text-ink border-b-2 border-transparent"
          title="New tab on this connection (⌘T)"
        >
          +
        </button>
        {bufferMenu && conn && bufferKeys.includes(bufferMenu.key) && (
          <Dropdown open at={bufferMenu} onClose={() => setBufferMenu(null)} label="Query tab" width={220}>
            {(
              [
                ['this', 'Close', true],
                ['others', 'Close others', bufferKeys.length > 1],
                ['left', 'Close to the left', bufferKeys.indexOf(bufferMenu.key) > 0],
                ['right', 'Close to the right', bufferKeys.indexOf(bufferMenu.key) < bufferKeys.length - 1],
                ['all', 'Close all', true],
              ] as const
            ).map(([which, text, applies]) => (
              <MenuItem
                key={which}
                label={text}
                disabled={!applies}
                onSelect={() => { setBufferMenu(null); closeBufferAsking(conn.id, bufferMenu.key, which); }}
              />
            ))}
            <MenuDivider />
            <MenuItem
              label="Reopen closed tab"
              kbd="⇧⌘T"
              disabled={!canReopen}
              onSelect={() => { setBufferMenu(null); reopenBuffer(conn.id); }}
            />
          </Dropdown>
        )}
      </div>
      )}

      {!paneFull && (
      <div style={{ height: editorHeight }} className="min-h-[96px] shrink-0 relative">
        <SqlEditor
          key={bufferKey}
          value={sql}
          schema={schema}
          activeSchema={activeSchema}
          inject={inject}
          onChange={setSql}
          onCursor={(from, to) => setCursor({ from, to })}
          // Prose is tinted in the accent colour because the accent means
          // "a model is about to touch this". With no CLI installed that
          // promise is false, so the same text is marked as merely
          // unrunnable instead.
          aiAvailable={!noAi}
          onRefine={(statement, instruction) => void refineStatement(statement, instruction)}
          refining={refining}
          translating={translating}
          onRun={doRun}
          // The values live in the holes themselves. A chip carries what
          // THIS connection resolves, so the buffer reads as the queries
          // that are actually about to run — and an unfilled hole is
          // visible in every statement at once rather than only in the one
          // the cursor is in.
          params={{
            engine: conn.engine,
            bindings: paramBindings,
            target: { connectionId: conn.id, env: conn.env },
          }}
          onParamOpen={(hole, at) => {
            // The statement it belongs to knows how many places it fills;
            // the chip only knows about itself.
            const statement = statementAt(splitStatements(sql, conn.engine), hole.from);
            const inStatement = statement
              ? paramSlots(statement.sql, conn.engine).find((s) => s.key === hole.key)
              : undefined;
            setOpenParam({
              slot: inStatement ?? {
                key: hole.key, label: hole.label, style: hole.style, count: 1, inList: false,
              },
              at,
            });
          }}
          onPlan={() => void showPlan(targetSql())}
          // Fanning out acts on ONE statement, so it is offered on the
          // statement — never on the toolbar, which sits above the whole
          // buffer and reads as applying to all of it.
          runSetLabel={
            sets.all.length === 0
              ? undefined
              : sets.all.length === 1
                ? `Run on ${sets.all[0].name}`
                : 'Run on set'
          }
          // The same three actions the header offers, said on the statement
          // they act on. The header's version reads as applying to the
          // whole buffer; this one cannot be misread.
          onStatementAction={(action, stmt) => {
            if (action === 'plan') return void showPlan(stmt.sql);
            if (action === 'explain') return void explain('', stmt.sql);
            if (action === 'run-set') {
              if (sets.all.length === 1) return runOnSet(sets.all[0], stmt.sql);
              return setPickSetFor(stmt.sql);
            }
            setInject((p) => ({
              text: formatSql(stmt.sql, formatStyle),
              nonce: p.nonce + 1,
              mode: 'replace',
              range: { from: stmt.from, to: stmt.to },
            }));
          }}
          onRunAll={doRunAll}
          onFormat={formatBuffer}
        />

        {pickSetFor !== null && (
          <SetPicker
            sets={sets}
            connectionName={conn.name}
            onPick={(envSet) => runOnSet(envSet, pickSetFor)}
            onDismiss={() => setPickSetFor(null)}
          />
        )}
      </div>
      )}

      {openParam && (
        <ParamPopover
          slot={openParam.slot}
          at={openParam.at}
          target={{ connectionId: conn.id, env: conn.env }}
          onClose={() => setOpenParam(null)}
        />
      )}

      {!paneFull && (
      <Resizer
        axis="y"
        label="Editor height"
        value={editorHeight}
        min={96}
        // Always leave room for the result grid's header plus a row or two;
        // dragging the editor to fill the pane would hide the answer.
        max={() => Math.max(160, window.innerHeight - 220)}
        fallback={280}
        onChange={(h) => saveSettings({ editorHeight: h })}
      />
      )}

      {/* Always present, not only for a batch. Without it the results half
          of the window is an unframed expanse of background with a sentence
          floating in it, and there is nothing to tell you it is a region at
          all — let alone which of several answers you are looking at. */}
      {!paneFull && (
      <div className="flex items-stretch gap-px shrink-0 border-y border-card bg-surface-muted overflow-x-auto">
          {tabs.map((t, i) => (
            // The pin is a sibling of the tab, not inside it: a button in a
            // button is invalid, and the click would select the tab too.
            <div
              key={i}
              className={`group flex items-stretch border-b-2 ${
                i === active ? 'border-accent' : 'border-transparent'
              }`}
            >
              <button
                onClick={() => setActive(i)}
                onAuxClick={(e) => {
                  if (e.button === 1) closeTabs(i, 'this');
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu({ x: e.clientX, y: e.clientY, index: i });
                }}
                title={t.sql}
                className={`pl-3 pr-1 py-1.5 text-[11px] whitespace-nowrap ${
                  i === active ? 'text-ink' : 'text-ink-faint hover:text-ink-muted'
                }`}
              >
                <span className="tabular-nums opacity-60 mr-1.5">{i + 1}</span>
                {label(t)}
                <TabStatus tab={t} />
              </button>
              <button
                onClick={() => togglePinned(i)}
                title={t.pinned ? 'Unpin: the next run replaces it' : 'Pin: keep this result when you run again'}
                aria-label={t.pinned ? 'Unpin result' : 'Pin result'}
                aria-pressed={!!t.pinned}
                className={`pl-1 pr-2.5 flex items-center ${
                  t.pinned
                    ? 'text-accent'
                    : 'text-ink-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-ink-muted'
                }`}
              >
                <Pin />
              </button>
            </div>
          ))}
          {tabMenu && (
            <Dropdown open at={tabMenu} onClose={() => setTabMenu(null)} label={`Result ${tabMenu.index + 1}`} width={220}>
              <MenuItem
                label={tabs[tabMenu.index]?.pinned ? 'Unpin' : 'Pin'}
                onSelect={() => { togglePinned(tabMenu.index); setTabMenu(null); }}
              />
              <MenuDivider />
              <MenuItem
                label="Export all results as lines…"
                detail="Values only, one row per line — a one-column JSON result is NDJSON"
                disabled={running}
                onSelect={() => { setTabMenu(null); void exportAll('lines'); }}
              />
              <MenuItem
                label="Export all results as JSON…"
                detail="Every statement with its columns and rows"
                disabled={running}
                onSelect={() => { setTabMenu(null); void exportAll('json'); }}
              />
              <MenuDivider />
              {(
                [
                  ['this', 'Close', true],
                  ['others', 'Close others', tabs.length > 1],
                  ['left', 'Close to the left', tabMenu.index > 0],
                  ['right', 'Close to the right', tabMenu.index < tabs.length - 1],
                  ['all', 'Close all', true],
                ] as const
              ).map(([which, text, applies]) => (
                <MenuItem
                  key={which}
                  label={text}
                  detail={running ? 'Not while a statement is running' : undefined}
                  disabled={running || !applies}
                  onSelect={() => { closeTabs(tabMenu.index, which); setTabMenu(null); }}
                />
              ))}
            </Dropdown>
          )}
          {bufferPlan && (
            <button
              onClick={() => setActive(-1)}
              className={`px-3 py-1.5 text-[11px] whitespace-nowrap border-b-2 ${
                active === -1 ? 'border-accent text-ink' : 'border-transparent text-ink-faint hover:text-ink-muted'
              }`}
            >
              Plan
              {bufferPlan.rows.some((r) => r.warn) && (
                <span className="ml-1.5 text-warn/90">•</span>
              )}
            </button>
          )}
          <div className="flex-1" />
          {tabs.length > 0 && (
            // Sticky so it stays in reach when a long batch's tabs scroll the
            // strip sideways. The menu opens at the button's place on screen:
            // anchored inside the strip, its overflow would clip it.
            <button
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setExportMenu({ x: r.left, y: r.bottom });
              }}
              disabled={running}
              title={running ? 'Not while a statement is running' : 'Save every result tab to one file'}
              className="sticky right-0 shrink-0 px-3 py-1.5 text-[11px] whitespace-nowrap bg-surface-muted border-l border-card text-ink-faint hover:text-ink-muted disabled:opacity-40 disabled:hover:text-ink-faint"
            >
              Export all…
            </button>
          )}
          {exportMenu && (
            <Dropdown open at={exportMenu} onClose={() => setExportMenu(null)} label="Export all results" width={300}>
              <MenuItem
                label="As lines…"
                detail="Values only, one row per line — a one-column JSON result is NDJSON"
                onSelect={() => { setExportMenu(null); void exportAll('lines'); }}
              />
              <MenuItem
                label="As JSON…"
                detail="Every statement with its columns and rows"
                onSelect={() => { setExportMenu(null); void exportAll('json'); }}
              />
            </Dropdown>
          )}
      </div>
      )}

      <div className="flex-1 min-h-0 bg-surface">
        {translating ? (
          <div className="h-full flex flex-col items-center justify-center gap-1.5 text-center px-8">
            <p className="text-xs text-ink">Turning your question into {lang}…</p>
            <p className="text-[11px] text-ink-faint">
              It will land in the editor for you to read. Nothing runs on its own.
            </p>
          </div>
        ) : active === HISTORY_TAB ? (
          <HistoryPane
            connection={conn}
            onOpen={(text) => appendSuggestion(text, 'From history')}
          />
        ) : active === HEALTH_TAB ? (
          <HealthPane
            connection={conn}
            onOpenSql={(text) => editStatement(text, 'From a session')}
            full={paneFull}
            onToggleFull={toggleFull}
            onClose={closePane}
          />
        ) : active === ERD_TAB ? (
          <ErdView
            snapshot={schema}
            connectionId={conn.id}
            connectionName={conn.name}
            onPickTable={(sc, table) =>
              // Double-clicking a table in the diagram is "show me this" —
              // a statement to read, not to run. It lands in the editor
              // like everything else does.
              setInject((p) => ({
                text: ensureTerminated(
                  formatSql(`select * from ${sc}.${table} limit 100`, formatStyle),
                ),
                nonce: p.nonce + 1,
              }))
            }
          />
        ) : active === MAP_TAB ? (
          <MapPane
            connectionId={conn.id}
            full={paneFull}
            onToggleFull={toggleFull}
            onClose={closePane}
            onPickTable={(sc, table) =>
              setInject((p) => ({
                text: ensureTerminated(formatSql(`select * from ${sc}.${table} limit 100`, formatStyle)),
                nonce: p.nonce + 1,
              }))
            }
          />
        ) : active === SLOW_TAB ? (
          <SlowQueryPane
            connectionId={conn.id}
            connectionName={conn.name}
            full={paneFull}
            onToggleFull={toggleFull}
            onClose={closePane}
            onOpen={(text) => editStatement(text, 'From slow queries')}
            onPlan={(text) => void showPlan(text)}
            onSendToOvercli={(stat) =>
              void sendToOvercli(conn.id, {
                kind: 'slow-query',
                title: `${statementTitle(stat.sql, 'Slow query')} (${conn.name})`,
                summary: slowStatSummary(stat),
                evidence: { sql: stat.sql, envs: [conn.env] },
              })
            }
            // Straight into the tuner that already exists. Finding the
            // expensive statement and improving it are the same errand, and
            // making the user retype it in between is where that errand
            // usually stops.
            onFaster={(text) => {
              setAskOpen(true);
              setAskRequest((p) => ({
                mode: 'faster',
                question: '',
                nonce: (p?.nonce ?? 0) + 1,
                sql: text,
              }));
            }}
          />
        ) : active === LOG_TAB ? (
          <LogView
            // Only this connection's lines can be acted on: the log spans
            // every connection, and replaying `delete from account` against
            // whichever one happens to be selected is not a thing to make
            // one click away.
            connectionId={conn.id}
            // Appended under a comment, never dropped at the cursor: a
            // statement pulled back out of the log is a whole statement,
            // and landing it mid-line welds it into whatever you were
            // reading.
            onOpen={(text) => appendSuggestion(text, 'From the log')}
            onPlan={(text) => void showPlan(text)}
            onReplay={(text) => {
              // Read it again and you get the same rows. Run a write again
              // and you get a second one — so that one is asked about.
              if (severity(text) === 'read') {
                void run(conn.id, text, conn.engine);
                return;
              }
              askConfirm({
                title: 'Run this again?',
                body:
                  `${text.replace(/\s+/g, ' ').trim()}\n\n` +
                  'This statement changes data, and running it a second time is a second ' +
                  'change — not a repeat of the first.' +
                  (conn.env === 'prod' ? ' This connection is production.' : ''),
                confirmLabel: 'Run again',
                destructive: conn.env === 'prod' || severity(text) === 'destructive',
                onConfirm: () => void run(conn.id, text, conn.engine),
              });
            }}
          />
        ) : translateNote ? (
          <div className="h-full overflow-y-auto p-4">
            <div className="flex items-center justify-between gap-3 mb-2">
              <p className="text-[11px] text-ink-muted">
                {translateNote === NO_AI_NOTE
                  ? 'That reads as a question rather than a statement:'
                  : `No ${lang} came back for that question — here is what it said:`}
              </p>
              <button
                onClick={() => setTranslateNote(null)}
                className="text-[11px] px-2 py-0.5 rounded border border-card text-ink-faint hover:text-ink hover:bg-card"
              >
                Dismiss
              </button>
            </div>
            <Markdown
              text={translateNote}
              onInsertSql={(text) =>
                setInject((p) => ({
                  text: ensureTerminated(formatSql(text, formatStyle)),
                  nonce: p.nonce + 1,
                }))
              }
            />
            {activeSchema && (
              <p className="mt-3 text-[10px] text-ink-faint">
                The question was answered against{' '}
                <code className="font-mono text-ink-muted">{activeSchema}</code>, plus any schema
                your editor names explicitly. Switch schema above if that was the wrong one.
              </p>
            )}
          </div>
        ) : active === -1 && bufferPlan ? (
          <PlanView
            rows={bufferPlan.rows}
            raw={bufferPlan.raw}
            // The plan alone cannot say what was wasted: that needs what the
            // statement actually returned, which only the result knows.
            result={plannedResult}
            sql={bufferPlan.sql}
            compare={bufferPlan.compare}
            onDropCompare={() => setPlan((p) => (p ? { ...p, compare: undefined } : p))}
            onTune={tune}
            tuning={askBusy}
            onSendToOvercli={sendPlanToOvercli}
          />
        ) : !current ? (
          <EmptyResults lang={lang} writes={Boolean(conn.writesEnabled)} />
        ) : current.status === 'error' ? (
          <QueryError
            conn={conn}
            error={current.error ?? ''}
            failingSql={current.sql}
            schema={schema}
            onApply={(next) => setInject((p) => ({ text: next, nonce: p.nonce + 1, mode: 'replace' }))}
            onInsert={(text) => setInject((p) => ({ text: ensureTerminated(formatSql(text, formatStyle)), nonce: p.nonce + 1 }))}
          />
        ) : current.columns.length === 0 && current.status === 'done' ? (
          <WriteOutcome tab={current} />
        ) : resultView === 'chart' ? (
          <ChartView columns={current.columns} rows={current.rows} truncated={current.truncated} />
        ) : (
          <ResultGrid
            columns={current.columns}
            rows={current.rows}
            sort={current.sort}
            sortable={current.kind === 'read' && !running}
            onSort={(column) => void sortBy(active, column, conn.engine)}
            filters={current.filters}
            onFilter={(filter, column) => void filterBy(active, filter, column, conn.engine)}
            canEdit={canEdit}
            onEditCell={editCell}
            engine={conn.engine}
          />
        )}
      </div>

      {/* Everything about this result — how many rows, how long, what is
          filtering it, and whether you are looking at the grid or a picture
          of it — goes out to the one rail that ends the window. The panes on
          its right are the ones that used to sit in the tab strip dressed as
          tabs: they are the server and the session, not this answer. */}
      <RailSlot>
        <div className="flex items-center gap-3 min-w-0">
        {!current && <span>Ready.</span>}
        {current?.status === 'running' && (
          <span>Running… {current.rows.length.toLocaleString()} rows so far</span>
        )}
        {current?.status === 'pending' && <span>Queued.</span>}
        {current?.status === 'cancelled' && (
          <span className="text-warn/90">
            {/* Rows in the grid after a cancel are not the answer — they are
                however much of it arrived first, and saying which is the
                difference between a partial result and a wrong one. */}
            {current.rows.length > 0
              ? `Cancelled — these are the ${current.rows.length.toLocaleString()} rows that arrived before it stopped, not the whole result.`
              : 'Cancelled — the server stopped executing it.'}
          </span>
        )}
        {current?.status === 'done' && (
          <>
            {/* A write always returns zero rows, so reporting rowCount for
                one says nothing. What it changed is the whole result. */}
            {current.affectedRows !== null ? (
              <span className={current.affectedRows > 0 ? 'text-good/90' : undefined}>
                {current.affectedRows.toLocaleString()} row
                {current.affectedRows === 1 ? '' : 's'} {affectedVerb(current.sql)}
              </span>
            ) : (
              <span>
                {current.rowCount.toLocaleString()} row{current.rowCount === 1 ? '' : 's'}
              </span>
            )}
            {current.durationMs !== null && <span>{current.durationMs} ms</span>}
            {/* The plan belongs where you are already looking after a run.
                Explain in the header does this too, and also asks the model;
                this one is just the picture, and costs nothing. */}
            {current.kind === 'read' && !running && (
              <button
                onClick={() => void showPlan()}
                title="Run EXPLAIN on this statement and draw its plan — nothing is executed"
                className="text-ink-faint hover:text-ink underline decoration-dotted underline-offset-2"
              >
                plan
              </button>
            )}
            {current.durationMs !== null &&
              slowQueryMs > 0 &&
              current.durationMs >= slowQueryMs &&
              current.kind === 'read' && (
                <button
                  onClick={() => void explain('Why is this slow, and what would make it faster?')}
                  className="text-warn/90 hover:text-warn-strong underline underline-offset-2"
                >
                  see why
                </button>
              )}
            {current.truncated && (
              <span className="text-warn/90">
                stopped at the row limit — raise it in Settings
              </span>
            )}
            {/* Filters live here rather than over the grid because they are
                part of the question that was asked, not a view of the
                answer — the row count next to them counts filtered rows. */}
            {current.filters.map((f) => (
              <button
                key={f.column}
                onClick={() => void filterBy(active, null, f.column, conn.engine)}
                title="Remove this filter and re-run"
                className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20"
              >
                <span className="font-mono">
                  {f.column} {f.op} {f.value ?? ''}
                </span>
                <span className="text-[10px]">✕</span>
              </button>
            ))}
            {/* A local sort orders what came back, not the table. On a
                truncated result those are different answers, and the
                difference is invisible in the grid. */}
            {current.sort?.local && (
              <span className={current.truncated ? 'text-warn/90' : 'text-ink-faint'}>
                sorted here, within the {current.rowCount.toLocaleString()} rows fetched —
                DynamoDB cannot sort a scan
              </span>
            )}
          </>
        )}
          {tabs.length > 1 && (
            <span className="whitespace-nowrap">
              statement {active + 1} of {tabs.length}
            </span>
          )}
          {/* Table and chart are two views of ONE result, so the switch sits
              with the count of the rows it is drawing — a tab would imply a
              second answer, and would also put the table a click away at
              exactly the moment you want to check a point against it. Only
              shown when there is a grid to switch: a write's outcome has no
              picture. */}
          {gridShowing && (
            <div className="flex items-center gap-px shrink-0">
              {(['table', 'chart'] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => setResultView(mode)}
                  title={
                    mode === 'table'
                      ? 'The rows themselves'
                      : 'Draw these rows — the axis and series are picked from the column types, and adjustable'
                  }
                  className={`px-2 py-0.5 rounded capitalize ${
                    resultView === mode
                      ? 'bg-accent/20 text-ink'
                      : 'text-ink-faint hover:text-ink-muted hover:bg-card'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex-1" />

        {/* Right of the rail, in scope order: the server first (what it is
            doing, how it is shaped, where its time goes), then you (what you
            have run, ever, and what this session has run). */}
        <div className="flex items-center gap-px shrink-0">
          <RailPane
            on={active === HEALTH_TAB}
            onClick={() => setActive(HEALTH_TAB)}
            title="Sessions, connection headroom, cache and sizes — what this server is doing right now"
          >
            Health
          </RailPane>
          <RailPane
            on={active === ERD_TAB}
            onClick={() => setActive(ERD_TAB)}
            title="The foreign-key graph, drawn from the constraints this server holds"
          >
            Diagram
          </RailPane>
          <RailPane
            on={active === MAP_TAB}
            onClick={() => setActive(MAP_TAB)}
            title="What the code says about each table, read once from the linked repos — and the repos themselves"
          >
            Map
          </RailPane>
          <RailPane
            on={active === SLOW_TAB}
            onClick={() => setActive(SLOW_TAB)}
            title="What this server spends its time on, across every client — not just this session"
          >
            Slow queries
          </RailPane>
          <RailPane
            on={active === HISTORY_TAB}
            onClick={() => setActive(HISTORY_TAB)}
            title="Every statement you have run, across restarts — plus the ones you named and kept"
          >
            History
          </RailPane>
          <RailPane
            on={active === LOG_TAB}
            onClick={() => setActive(LOG_TAB)}
            title="Every statement this session, with what it returned"
          >
            Log
            {logCount > 0 && <span className="ml-1 tabular-nums opacity-60">{logCount}</span>}
            {running && (
              <span className="ml-1 w-1.5 h-1.5 rounded-full bg-good animate-pulse" />
            )}
          </RailPane>
          <RailAgents connectionId={conn.id} />
        </div>
      </RailSlot>
      </div>

      {askOpen && (
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startX = e.clientX;
            const startW = askWidth;
            const move = (ev: MouseEvent) =>
              setAskWidth(Math.min(900, Math.max(280, startW + (startX - ev.clientX))));
            const up = () => {
              window.removeEventListener('mousemove', move);
              window.removeEventListener('mouseup', up);
            };
            window.addEventListener('mousemove', move);
            window.addEventListener('mouseup', up);
          }}
          className="w-1 shrink-0 cursor-col-resize hover:bg-accent/40 active:bg-accent/60"
          role="separator"
          aria-orientation="vertical"
        />
      )}
      {askOpen && (
        <div className="shrink-0 min-h-0" style={{ width: askWidth }}>
          <AskPane
            conn={conn}
            editorText={sql}
            request={askRequest}
            onInsertSql={(text, note) => appendSuggestion(text, note)}
            onNewTabSql={(text, note) => openSuggestion(text, note)}
            onExplainSql={(text) => void planAlternative(text)}
            onBusyChange={setAskBusy}
            onClose={() => setAskOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

/// Whether a statement in the batch worked, on the tab itself.
///
/// Running eight statements produced eight tabs that all looked alike, so
/// "did they all go through?" cost eight clicks — and the one that failed
/// looked exactly like the seven that did not. The mark answers it from the
/// strip. A write that matched nothing is deliberately NOT green: it ran,
/// but it changed nothing, and those are different answers.
function TabStatus({ tab }: { tab: ResultTab }): JSX.Element | null {
  if (tab.status === 'pending') {
    return <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-ink-faint/40 align-middle" aria-hidden />;
  }
  if (tab.status === 'running') {
    return <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-ink-faint animate-pulse align-middle" aria-hidden />;
  }
  if (tab.status === 'error') return <span className="ml-1.5 text-bad">✗</span>;
  if (tab.status === 'cancelled') return <span className="ml-1.5 text-warn">⦸</span>;
  const changedNothing = tab.kind !== 'read' && tab.affectedRows === 0;
  return <span className={`ml-1.5 ${changedNothing ? 'text-ink-faint' : 'text-good/90'}`}>✓</span>;
}

/// A tab needs a name you can scan. The leading keyword plus the first
/// table mentioned is almost always enough to tell three statements apart.
function label(tab: ResultTab): string {
  const flat = tab.sql.replace(/\s+/g, ' ').trim();
  const m = /^(\w+)(?:.*?\b(?:from|into|update|table)\s+([`"\w.]+))?/i.exec(flat);
  if (!m) return flat.slice(0, 24);
  const verb = m[1].toLowerCase();
  const target = m[2]?.replace(/[`"]/g, '');
  return target ? `${verb} ${target}` : verb;
}

/// What a finished statement that returned no grid actually did.
///
/// "Statement completed. It returned no result set." is true of a DELETE
/// that removed 400 rows and of one that matched nothing, which is exactly
/// the ambiguity behind "the flyway query will not delete" — it had run
/// fine, it just had nothing to match. So the count is the headline, and
/// zero says so in its own words rather than looking like success.
function WriteOutcome({ tab }: { tab: ResultTab }): JSX.Element {
  if (tab.kind === 'read') {
    return (
      <div className="h-full flex items-center justify-center text-xs text-ink-faint">No rows.</div>
    );
  }

  const n = tab.affectedRows;
  const changed = n !== null && n > 0;
  return (
    <div className="h-full flex flex-col items-center justify-center gap-2 text-center px-8">
      <div
        className={`w-7 h-7 rounded-full flex items-center justify-center text-sm ${
          changed
            ? 'bg-good/15 text-good border border-good/40'
            : 'bg-card text-ink-faint border border-card'
        }`}
        aria-hidden
      >
        ✓
      </div>
      {n === null ? (
        <p className="text-xs text-ink">Statement completed.</p>
      ) : (
        <p className={`text-xs ${changed ? 'text-good-strong' : 'text-ink'}`}>
          {n.toLocaleString()} row{n === 1 ? '' : 's'} {affectedVerb(tab.sql)}
        </p>
      )}
      <p className="text-[11px] text-ink-faint">
        {n === 0
          ? 'The statement ran and nothing matched — the rows it describes are not there.'
          : 'No result set to show.'}
      </p>
    </div>
  );
}

/// The environment sets this statement could be fanned out to.
///
/// Sets containing this connection come first, because "this database, and
/// its siblings elsewhere" is what the action means nine times in ten. The
/// others are still offered, marked, since a statement written here is
/// often exactly what you want to ask somewhere else.
/// A statement as one line, for the Run menu to say what it will run.
function firstLine(sql: string): string {
  const line = sql.trim().split('\n').find((l) => l.trim() && !l.trim().startsWith('--'))?.trim() ?? '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function eligibleSets(envSets: EnvSet[], connectionId: string) {
  const live = envSets.filter((e) => !e.archived);
  const mine = live.filter((e) => e.memberIds.includes(connectionId));
  const rest = live.filter((e) => !e.memberIds.includes(connectionId));
  return { mine, rest, all: [...mine, ...rest] };
}

/// Which set to fan out to, when more than one could be meant.
///
/// The set is CHOSEN, never guessed. A connection can belong to several,
/// and running against the wrong group of servers is exactly the class of
/// accident the rest of this app is built to prevent — so a single eligible
/// set runs on one click, and more than one asks, with no default that
/// quietly picks for you.
///
/// Anchored in the pane rather than inside the statement strip: the strip
/// is driven by where the mouse is, and a menu that vanishes when you move
/// towards it is not a menu.
function SetPicker({
  sets,
  connectionName,
  onPick,
  onDismiss,
}: {
  sets: ReturnType<typeof eligibleSets>;
  connectionName: string;
  onPick(envSet: EnvSet): void;
  onDismiss(): void;
}): JSX.Element {
  return (
    <>
      <div className="fixed inset-0 z-20" onClick={onDismiss} />
      <div className="absolute right-3.5 top-3.5 z-30 min-w-[230px] rounded-md border border-card bg-surface-elevated shadow-lg shadow-black/30 py-1">
        <p className="px-3 py-1 text-[10px] uppercase tracking-wide text-ink-faint">
          Run this statement on
        </p>
        {sets.mine.map((e) => (
          <SetChoice key={e.id} envSet={e} onPick={() => onPick(e)} />
        ))}
        {sets.rest.length > 0 && (
          <>
            {sets.mine.length > 0 && <div className="my-1 h-px bg-card" />}
            <p className="px-3 py-1 text-[10px] uppercase tracking-wide text-ink-faint">
              {connectionName} is not in these
            </p>
            {sets.rest.map((e) => (
              <SetChoice key={e.id} envSet={e} onPick={() => onPick(e)} />
            ))}
          </>
        )}
        <p className="px-3 pt-1.5 pb-0.5 text-[10px] text-ink-faint leading-snug max-w-[270px]">
          Every member gets the same statement, and the answers are compared against the set's
          baseline.
        </p>
      </div>
    </>
  );
}

function SetChoice({ envSet, onPick }: { envSet: EnvSet; onPick(): void }): JSX.Element {
  const connections = useStore((s) => s.connections);
  const members = envSet.memberIds.filter((id) => connections.some((c) => c.id === id));
  // Naming the baseline here, before anything runs: everything a fan-out
  // reports is measured against it, so which member it is changes what the
  // answer means.
  const baseline = connections.find((c) => c.id === envSet.baselineId);
  return (
    <button
      onClick={onPick}
      className="w-full text-left px-3 py-1 hover:bg-card flex items-baseline gap-2"
    >
      <span className="text-[11px] text-ink">{envSet.name}</span>
      <span className="text-[10px] text-ink-faint">
        {members.length} member{members.length === 1 ? '' : 's'}
        {baseline && ` · against ${baseline.name}`}
      </span>
    </button>
  );
}

/// One of the rail's right-hand panes.
///
/// Deliberately not the tab shape used above the grid: those name an answer
/// to something you ran, these name a place to go. A pill that fills when it
/// is open says "somewhere else" where an underline said "another result".
function RailPane({
  on,
  onClick,
  title,
  children,
}: {
  on: boolean;
  onClick(): void;
  title: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`px-2 py-0.5 rounded whitespace-nowrap flex items-center ${
        on ? 'bg-accent/20 text-ink' : 'text-ink-faint hover:text-ink-muted hover:bg-card'
      }`}
    >
      {children}
    </button>
  );
}

/// Agents, at the end of the rail: not a pane of this connection but a
/// place to go — the sheet that covers every connection — so it opens that
/// instead of a tab. The dot says an agent is connected right now.
function RailAgents({ connectionId }: { connectionId: string }): JSX.Element {
  const setSheet = useStore((s) => s.setSheet);
  const { clients } = useAgentActivity(30_000);
  return (
    <>
      <span className="w-px h-3 bg-rule mx-1" aria-hidden="true" />
      <RailPane
        on={false}
        onClick={() => setSheet({ kind: 'agents', connectionId })}
        title={clients.length ? `${clients.length} agent${clients.length === 1 ? '' : 's'} connected — what they can read and what they did` : 'Connect an agent, choose what it can read, see what it did'}
      >
        {clients.length > 0 && <span className="mr-1 w-1.5 h-1.5 rounded-full bg-good" />}
        Agents
      </RailPane>
    </>
  );
}

/// The results half before anything has run. The one moment someone is
/// looking straight at the space where an answer will be and wondering how
/// to get one, so it says exactly that and nothing else.
function EmptyResults({ lang, writes }: { lang: string; writes: boolean }): JSX.Element {
  const rows: [string, string][] = [
    ['⌘↵', 'Run the statement at your cursor'],
    ['⇧⌘↵', 'Run every statement'],
    ['⌥↵', 'Plan it without running it'],
    ['⌘I', 'Ask about this database'],
  ];
  return (
    <div className="h-full flex items-center justify-center px-6">
      <div className="max-w-[420px]">
        <ul className="flex flex-col gap-1.5">
          {rows.map(([keys, what]) => (
            <li key={keys} className="flex items-center gap-3 text-xs text-ink-muted">
              <span className="w-16 shrink-0 text-right">
                <Kbd keys={keys} />
              </span>
              {what}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-[11px] leading-relaxed text-ink-faint">
          Or type a question in plain English — ⌘↵ turns it into {lang} for you to read before
          anything runs.{' '}
          {writes
            ? 'Writes are on for this connection.'
            : 'This connection is read-only until you turn writes on.'}
        </p>
      </div>
    </div>
  );
}
