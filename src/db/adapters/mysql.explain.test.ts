import { describe, expect, it } from 'vitest';
import { MysqlAdapter } from './mysql';

/// A connection that answers every statement and remembers what it was
/// sent, in order. Enough of mysql2's callback API for exec().
function recordingConn() {
  const sent: string[] = [];
  return {
    sent,
    stream: { destroyed: false },
    query(opts: { sql: string }, cb: (err: Error | null, rows: unknown) => void) {
      sent.push(opts.sql);
      cb(null, [{ EXPLAIN: '{}' }]);
    },
  };
}

function adapterOn(conn: unknown, extra: Record<string, unknown> = {}): MysqlAdapter {
  const adapter = new MysqlAdapter();
  Object.assign(adapter as unknown as Record<string, unknown>, { conn, spec: { readOnly: true }, ...extra });
  return adapter;
}

describe('MySQL EXPLAIN', () => {
  it('refuses a second statement before sending anything', async () => {
    const conn = recordingConn();
    const adapter = adapterOn(conn);
    await expect(adapter.explain('select 1; drop table t', false)).rejects.toThrow(/2 statements/);
    expect(conn.sent).toEqual([]);
  });

  it('sends a plain EXPLAIN on its own, so a write can be explained', async () => {
    // MySQL 8.4 refuses `EXPLAIN UPDATE …` inside START TRANSACTION READ
    // ONLY (ERROR 1792), and a plain EXPLAIN never runs the statement.
    const conn = recordingConn();
    const adapter = adapterOn(conn);
    await adapter.explain('select 1;', false);
    await adapter.explain('update acme_orders set a = 1 where id = 2', false);
    expect(conn.sent).toEqual(['explain format=json select 1', 'explain format=json update acme_orders set a = 1 where id = 2']);
  });

  it('runs EXPLAIN ANALYZE, which executes, inside a read-only transaction it then rolls back', async () => {
    const conn = recordingConn();
    const adapter = adapterOn(conn);
    const out = await adapter.explain('select 1;', true);
    expect(conn.sent).toEqual(['start transaction read only', 'explain analyze select 1', 'rollback']);
    expect(out.format).toBe('text');
  });

  it('rides a transaction the user opened', async () => {
    const conn = recordingConn();
    const adapter = adapterOn(conn, { txnOpen: true });
    await adapter.explain('select 1', true);
    expect(conn.sent).toEqual(['explain analyze select 1']);
  });

  it('puts the statement timeout back before every read-only transaction', async () => {
    // `set session max_execution_time = 0` is a legal read; without this
    // it would switch the prod timeout off for the rest of the session.
    const conn = recordingConn();
    const adapter = adapterOn(conn, { timeoutSql: ['set session max_execution_time = 30000'] });
    await adapter.explain('select 1', true);
    expect(conn.sent.slice(0, 2)).toEqual(['set session max_execution_time = 30000', 'start transaction read only']);
  });
});
