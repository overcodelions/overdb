import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainToRendererEvent } from '@shared/types';

// The store calls main through window.overdb. Each statement is accepted
// with the next runId, and its outcome is fed in by the test through ingest.
const invoke = vi.fn();
let nextRun = 0;
vi.stubGlobal('window', { overdb: { invoke, onMainEvent: () => () => {} } });

const { useQuery } = await import('./queryStore');
const { useStore } = await import('./store');

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'conn:isOpen') return true;
    if (channel === 'query:run') return { runId: `run-${++nextRun}`, write: false };
    return undefined;
  });
  vi.spyOn(useStore.getState(), 'recordRun').mockResolvedValue(undefined as never);
  vi.spyOn(useStore.getState(), 'syncSchema').mockResolvedValue(undefined as never);
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const send = (event: MainToRendererEvent) => useQuery.getState().ingest(event);

async function runAndFinish(connectionId: string, sql: string, rows: unknown[][]) {
  const done = useQuery.getState().run(connectionId, sql, 'postgres');
  await tick();
  const runId = useQuery.getState().tabs[0].runId!;
  send({ kind: 'query:chunk', runId, seq: 0, columns: [{ name: 'n' }] as never, rows: rows as never });
  send({ kind: 'query:done', runId, rowCount: rows.length, affectedRows: null, truncated: false });
  await done;
}

describe('results per selection', () => {
  it('brings back what you ran on a connection after visiting another', async () => {
    useQuery.getState().reset('connection:alpha');
    await runAndFinish('alpha', 'select 1', [[1]]);

    useQuery.getState().reset('connection:beta');
    expect(useQuery.getState().tabs).toEqual([]);
    await runAndFinish('beta', 'select 2', [[2]]);

    useQuery.getState().reset('connection:alpha');
    const back = useQuery.getState();
    expect(back.connectionId).toBe('alpha');
    expect(back.tabs[0].sql).toBe('select 1');
    expect(back.tabs[0].rows).toEqual([[1]]);

    useQuery.getState().reset('connection:beta');
    expect(useQuery.getState().tabs[0].rows).toEqual([[2]]);
  });

  it('keeps filling, and acking, a statement still streaming on a connection you left', async () => {
    useQuery.getState().reset('connection:gamma');
    const done = useQuery.getState().run('gamma', 'select slow', 'postgres');
    await tick();
    const runId = useQuery.getState().tabs[0].runId!;

    useQuery.getState().reset('connection:delta');
    send({ kind: 'query:chunk', runId, seq: 0, columns: [{ name: 'n' }] as never, rows: [[7]] as never });
    expect(invoke).toHaveBeenCalledWith('query:ack', { connectionId: 'gamma', runId, seq: 0 });
    // Nothing leaks into the pane on screen.
    expect(useQuery.getState().tabs).toEqual([]);

    send({ kind: 'query:done', runId, rowCount: 1, affectedRows: null, truncated: false });
    await done;
    expect(useQuery.getState().running).toBe(false);

    useQuery.getState().reset('connection:gamma');
    const back = useQuery.getState();
    expect(back.tabs[0]).toMatchObject({ status: 'done', rows: [[7]] });
    expect(back.running).toBe(false);
  });
});

describe('pinned results', () => {
  it('keeps a pinned tab in front of the next run, and drops it once unpinned', async () => {
    useQuery.getState().reset('connection:pin');
    await runAndFinish('pin', 'select 1', [[1]]);
    useQuery.getState().togglePinned(0);

    const done = useQuery.getState().run('pin', 'select 2', 'postgres');
    await tick();
    let st = useQuery.getState();
    expect(st.tabs.map((t) => t.sql)).toEqual(['select 1', 'select 2']);
    expect(st.active).toBe(1);
    const runId = st.tabs[1].runId!;
    send({ kind: 'query:chunk', runId, seq: 0, columns: [{ name: 'n' }] as never, rows: [[2]] as never });
    send({ kind: 'query:done', runId, rowCount: 1, affectedRows: null, truncated: false });
    await done;
    st = useQuery.getState();
    expect(st.tabs[0].rows).toEqual([[1]]);
    expect(st.tabs[1].rows).toEqual([[2]]);
    expect(st.tabs[1].status).toBe('done');

    useQuery.getState().togglePinned(0);
    const again = useQuery.getState().run('pin', 'select 3', 'postgres');
    await tick();
    expect(useQuery.getState().tabs.map((t) => t.sql)).toEqual(['select 3']);
    const last = useQuery.getState().tabs[0].runId!;
    send({ kind: 'query:done', runId: last, rowCount: 0, affectedRows: null, truncated: false });
    await again;
  });

  it('does not skip the first new statement because a pinned tab failed', async () => {
    useQuery.getState().reset('connection:pinerr');
    const failing = useQuery.getState().run('pinerr', 'select bad', 'postgres');
    await tick();
    send({ kind: 'query:error', runId: useQuery.getState().tabs[0].runId!, message: 'boom' });
    await failing;
    useQuery.getState().togglePinned(0);

    const done = useQuery.getState().run('pinerr', 'select ok', 'postgres');
    await tick();
    expect(useQuery.getState().tabs[1].status).toBe('running');
    send({ kind: 'query:done', runId: useQuery.getState().tabs[1].runId!, rowCount: 0, affectedRows: null, truncated: false });
    await done;
  });
});

describe('closing result tabs', () => {
  const three = async () => {
    useQuery.getState().reset('connection:close');
    const done = useQuery.getState().run('close', 'select 1; select 2; select 3', 'postgres');
    for (let i = 0; i < 3; i++) {
      await tick();
      const runId = useQuery.getState().tabs[i].runId!;
      send({ kind: 'query:done', runId, rowCount: 0, affectedRows: null, truncated: false });
    }
    await done;
  };
  const sqls = () => useQuery.getState().tabs.map((t) => t.sql.trim().replace(/;$/, ''));

  it('closes to the right, keeping you on the tab you were on', async () => {
    await three();
    useQuery.getState().setActive(0);
    useQuery.getState().closeTabs(0, 'right');
    expect(sqls()).toEqual(['select 1']);
    expect(useQuery.getState().active).toBe(0);
  });

  it('closes to the left', async () => {
    await three();
    useQuery.getState().setActive(0);
    useQuery.getState().closeTabs(1, 'left');
    expect(sqls()).toEqual(['select 2', 'select 3']);
    expect(useQuery.getState().active).toBe(0);
  });

  it('moves to the nearest survivor on the left when the shown tab closes', async () => {
    await three();
    useQuery.getState().setActive(2);
    useQuery.getState().closeTabs(1, 'right');
    expect(sqls()).toEqual(['select 1', 'select 2']);
    expect(useQuery.getState().active).toBe(1);
  });

  it('closes others, one, and all — pinned included', async () => {
    await three();
    useQuery.getState().togglePinned(0);
    useQuery.getState().setActive(2);
    useQuery.getState().closeTabs(1, 'this');
    expect(sqls()).toEqual(['select 1', 'select 3']);
    expect(useQuery.getState().active).toBe(1);
    useQuery.getState().closeTabs(1, 'others');
    expect(sqls()).toEqual(['select 3']);
    expect(useQuery.getState().active).toBe(0);
    useQuery.getState().closeTabs(0, 'all');
    expect(useQuery.getState().tabs).toEqual([]);
  });

  it('refuses while a statement is running', async () => {
    useQuery.getState().reset('connection:busy');
    const done = useQuery.getState().run('busy', 'select slow', 'postgres');
    await tick();
    useQuery.getState().closeTabs(0, 'all');
    expect(useQuery.getState().tabs).toHaveLength(1);
    send({ kind: 'query:done', runId: useQuery.getState().tabs[0].runId!, rowCount: 0, affectedRows: null, truncated: false });
    await done;
  });
});
