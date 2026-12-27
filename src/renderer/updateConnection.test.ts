import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection } from '@shared/types';

/// What each login can see, so the answer depends on who is connected.
const VISIBLE: Record<string, string[]> = {
  narrow: ['acme'],
  wide: ['acme', 'acme_billing', 'acme_features'],
};
let saved: Connection[] = [];
let session: string | null = null;
let reachable = true;

const invoke = vi.fn(async (channel: string, arg?: unknown): Promise<unknown> => {
  switch (channel) {
    case 'store:saveConnections': saved = arg as Connection[]; return undefined;
    case 'store:load': return { connections: saved };
    case 'conn:close': session = null; return undefined;
    case 'conn:isOpen': return session !== null;
    case 'conn:open':
      if (!reachable) return { ok: false, error: 'Access denied' };
      session = saved.find((c) => c.id === arg)!.user!;
      return { ok: true };
    case 'conn:listSchemas': return VISIBLE[session!];
    case 'conn:currentSchema': return 'acme';
    case 'conn:introspect': return { engine: 'mysql', serverVersion: '8', capturedAt: '', schemas: [] };
    case 'conn:listTables': return VISIBLE[session!].map((schema) => ({ schema, table: 't', kind: 'table' }));
    default: return undefined;
  }
});
vi.stubGlobal('window', { overdb: { invoke, onMainEvent: () => () => {} } });

const { useStore } = await import('./store');
const st = () => useStore.getState();

beforeEach(() => {
  const conn = { id: 'c', name: 'acme', engine: 'mysql', user: 'narrow' } as Connection;
  saved = [conn];
  session = 'narrow';
  reachable = true;
  invoke.mockClear();
  useStore.setState({
    connections: [conn],
    selection: { kind: 'connection', id: 'c' },
    schemaList: { c: VISIBLE.narrow, other: ['kept'] },
    schemas: {},
    schemaLoading: {},
    activeSchema: { c: 'acme' },
    activeBuffer: {},
    bufferSchema: {},
  });
});

describe('editing a connection', () => {
  it('re-reads the schemas and catalog as the new login', async () => {
    expect((await st().updateConnection('c', { user: 'wide' }, null)).ok).toBe(true);
    await vi.waitFor(() => expect(st().schemaList.c).toEqual(VISIBLE.wide));
    expect(st().schemas.c?.schemas.map((s) => s.name)).toEqual(VISIBLE.wide);
    expect(st().schemaList.other).toEqual(['kept']);
  });

  it('drops the old list when the new login cannot connect', async () => {
    reachable = false;
    expect((await st().updateConnection('c', { user: 'wide' }, null)).ok).toBe(false);
    expect(st().schemaList.c).toBeUndefined();
  });

  it('does not read the catalog of a connection nobody is looking at', async () => {
    useStore.setState({ selection: null, schemaList: {} });
    await st().updateConnection('c', { user: 'wide' }, null);
    expect(invoke.mock.calls.map(([ch]) => ch)).not.toContain('conn:introspect');
  });
});
