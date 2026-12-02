import { describe, expect, it } from 'vitest';
import { PostgresAdapter } from './postgres';

/// A failed statement is the ordinary case on Redshift — half of Postgres'
/// syntax is missing there — so the connection has to survive one. These
/// tests drive the real pg-cursor object through a fake client, because the
/// bug being guarded against lives in pg-cursor's own state machine.

interface FakeCursor {
  state: string;
  _error?: Error;
  close(cb: () => void): void;
}

function fakeClient(onCursor: (c: FakeCursor) => void) {
  const sql: string[] = [];
  const client = {
    sql,
    query(arg: unknown) {
      if (typeof arg === 'string') {
        sql.push(arg);
        return Promise.resolve({ rows: [] });
      }
      onCursor(arg as FakeCursor);
      return arg;
    },
  };
  return client;
}

function adapterOn(client: unknown): PostgresAdapter {
  const a = new PostgresAdapter();
  (a as unknown as { client: unknown }).client = client;
  (a as unknown as { spec: unknown }).spec = { readOnly: true };
  return a;
}

describe('the transaction a statement opens for itself', () => {
  it('is rolled back when the statement fails, even though close() hangs', async () => {
    // pg-cursor in state 'error' waits on a ReadyForQuery that has already
    // been sent, so its close() callback never fires. If we awaited it, the
    // read-only transaction would stay open and aborted and every later
    // statement on the connection — currentSchema included — would fail
    // with "current transaction is aborted".
    const client = fakeClient((c) => {
      c.state = 'error';
      c._error = new Error('syntax error at or near "lateral"');
      c.close = () => undefined; // never calls back, exactly like the real one
    });
    const adapter = adapterOn(client);

    const handle = await adapter.stream('select bad');
    await expect(handle.next(100)).rejects.toThrow(/syntax error/);
    await handle.close();

    expect(client.sql).toEqual(['begin read only', 'rollback']);
  });

  it('is committed once, not once per close', async () => {
    const client = fakeClient((c) => {
      c.state = 'done';
    });
    const adapter = adapterOn(client);

    const handle = await adapter.stream('select 1');
    // The caller closes on the happy path and a finally closes again;
    // ending the transaction twice would end the next statement's one.
    await handle.close();
    await handle.close();

    expect(client.sql).toEqual(['begin read only', 'commit']);
  });

  it('is left alone when the user owns the transaction', async () => {
    const client = fakeClient((c) => {
      c.state = 'error';
      c._error = new Error('nope');
      c.close = () => undefined;
    });
    const adapter = adapterOn(client);
    await adapter.beginTransaction();

    const handle = await adapter.stream('select bad');
    await expect(handle.next(100)).rejects.toThrow(/nope/);
    await handle.close();

    // Aborted or not, it is theirs to commit or roll back.
    expect(client.sql).toEqual(['begin']);
    expect(adapter.inTransaction()).toBe(true);
  });
});

describe('a read that meets someone else\'s aborted transaction', () => {
  it('ends it and asks again', async () => {
    let attempts = 0;
    const client = {
      query(sql: string) {
        attempts += 1;
        if (sql.startsWith('select current_schema') && attempts === 1) {
          return Promise.reject(
            Object.assign(new Error('current transaction is aborted'), { code: '25P02' }),
          );
        }
        return Promise.resolve({ rows: [{ s: 'public' }] });
      },
    };
    const adapter = adapterOn(client);

    await expect(adapter.currentSchema()).resolves.toBe('public');
  });

  it('does not end a transaction the user opened', async () => {
    const client = {
      query(sql: string) {
        if (sql.startsWith('select current_schema')) {
          return Promise.reject(
            Object.assign(new Error('current transaction is aborted'), { code: '25P02' }),
          );
        }
        return Promise.resolve({ rows: [] });
      },
    };
    const adapter = adapterOn(client);
    await adapter.beginTransaction();

    await expect(adapter.currentSchema()).rejects.toThrow(/aborted/);
    expect(adapter.inTransaction()).toBe(true);
  });
});

/// A client that records what it was sent, statement text and protocol both.
function recordingClient(opts: { failSetLocal?: boolean } = {}) {
  const sent: Array<{ text: string; extended: boolean; values?: unknown[] }> = [];
  return {
    sent,
    query(arg: unknown) {
      if (typeof arg === 'string') {
        sent.push({ text: arg, extended: false });
        if (opts.failSetLocal && /set local/.test(arg)) {
          return Promise.reject(new Error('unrecognized configuration parameter'));
        }
        return Promise.resolve({ rows: [] });
      }
      if (typeof (arg as { read?: unknown }).read !== 'function') {
        const q = arg as { text: string; values?: unknown[]; queryMode?: string };
        sent.push({ text: q.text, extended: q.queryMode === 'extended', values: q.values });
        return Promise.resolve({ rows: [{ 'QUERY PLAN': '[]' }] });
      }
      // A cursor: nothing to read.
      (arg as FakeCursor).state = 'done';
      return arg;
    },
  };
}

describe('EXPLAIN', () => {
  it('refuses a second statement before sending anything', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    await expect(adapter.explain('select 1; drop table t', false)).rejects.toThrow(/2 statements/);
    await expect(adapter.explain('select 1 as a$b$; drop table t; select $b$ $b$', false)).rejects.toThrow(/3 statements/);
    expect(client.sent).toEqual([]);
  });

  it('runs a plain EXPLAIN read-only, over the extended protocol, then rolls back', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    await adapter.explain('select 1;', false);
    expect(client.sent).toEqual([
      { text: 'begin read only', extended: false },
      { text: 'explain (format json) select 1', extended: true, values: [] },
      { text: 'rollback', extended: false },
    ]);
  });

  it('wraps EXPLAIN ANALYZE the same way, even on a read-write connection', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    (adapter as unknown as { spec: unknown }).spec = { readOnly: false };
    await adapter.explain('select $1::int', true, [7]);
    expect(client.sent.map((s) => s.text)).toEqual([
      'begin read only',
      'explain (format json, analyze, buffers) select $1::int',
      'rollback',
    ]);
    expect(client.sent[1]).toMatchObject({ extended: true, values: [7] });
  });

  it('wraps the Redshift form too', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    (adapter as unknown as { variant: string }).variant = 'redshift';
    await adapter.explain('select 1', false);
    expect(client.sent.map((s) => [s.text, s.extended])).toEqual([
      ['begin read only', false],
      ['explain select 1', true],
      ['rollback', false],
    ]);
  });

  it('rides a transaction the user opened, and leaves it open', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    await adapter.beginTransaction();
    await adapter.explain('select 1', true);
    expect(client.sent.map((s) => s.text)).toEqual(['begin', 'explain (format json, analyze, buffers) select 1']);
    expect(adapter.inTransaction()).toBe(true);
  });
});

describe('the statement timeout on a read', () => {
  it('is put back with SET LOCAL in every read-only transaction', async () => {
    // `set statement_timeout = 0` is a legal read; without this it would
    // switch the prod timeout off for the rest of the session.
    const client = recordingClient();
    const adapter = adapterOn(client);
    (adapter as unknown as { spec: unknown }).spec = { readOnly: true, statementTimeoutMs: 30_000 };
    const first = await adapter.stream('set statement_timeout = 0');
    await first.close();
    const second = await adapter.stream('select 1');
    await second.close();
    expect(client.sent.map((s) => s.text)).toEqual([
      'begin read only; set local statement_timeout = 30000',
      'commit',
      'begin read only; set local statement_timeout = 30000',
      'commit',
    ]);
  });

  it('falls back to a bare read-only transaction, once, where SET LOCAL is refused', async () => {
    const client = recordingClient({ failSetLocal: true });
    const adapter = adapterOn(client);
    (adapter as unknown as { spec: unknown }).spec = { readOnly: true, statementTimeoutMs: 30_000 };
    await (await adapter.stream('select 1')).close();
    await (await adapter.stream('select 2')).close();
    expect(client.sent.map((s) => s.text)).toEqual([
      'begin read only; set local statement_timeout = 30000',
      'rollback',
      'begin read only',
      'commit',
      'begin read only',
      'commit',
    ]);
  });

  it('adds nothing when the connection has no timeout', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client);
    await (await adapter.stream('select 1')).close();
    expect(client.sent.map((s) => s.text)).toEqual(['begin read only', 'commit']);
  });
});
