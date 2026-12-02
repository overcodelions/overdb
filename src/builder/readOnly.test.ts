import { describe, expect, it } from 'vitest';
import { mysqlReadOnly, pgReadOnly } from './readOnly';

function session(answer: (sql: string) => unknown) {
  const said: string[] = [];
  return {
    said,
    query: async (sql: string) => {
      said.push(sql);
      return answer(sql);
    },
  };
}

describe('reading your MySQL server', () => {
  it('makes the session read-only before anything is read, and checks it took', async () => {
    const s = session((sql) => (sql.startsWith('SELECT') ? [[{ v: 1 }]] : [{}]));
    await mysqlReadOnly(s);
    expect(s.said[0]).toBe('SET SESSION TRANSACTION READ ONLY');
    expect(s.said[1]).toMatch(/transaction_read_only/);
  });

  it('asks MariaDB by its own name for the setting', async () => {
    const s = session((sql) => {
      if (sql.includes('@@SESSION.transaction_read_only')) throw new Error('Unknown system variable');
      return sql.startsWith('SELECT') ? [[{ v: '1' }]] : [{}];
    });
    await mysqlReadOnly(s);
    expect(s.said[2]).toMatch(/tx_read_only/);
  });

  it('stops the build when the server would not make it read-only', async () => {
    const s = session((sql) => (sql.startsWith('SELECT') ? [[{ v: 0 }]] : [{}]));
    await expect(mysqlReadOnly(s)).rejects.toThrow(/read-only/);
  });
});

describe('reading your Postgres server', () => {
  it('runs each read in a read-only transaction of its own', async () => {
    const s = session(() => ({ rows: [] }));
    const out = await pgReadOnly(s, async () => {
      s.said.push('SELECT acme');
      return 7;
    });
    expect(out).toBe(7);
    expect(s.said).toEqual(['BEGIN READ ONLY', 'SELECT acme', 'COMMIT']);
  });

  it('rolls back a read that failed and passes on why', async () => {
    const s = session(() => ({ rows: [] }));
    await expect(
      pgReadOnly(s, async () => {
        throw new Error('cannot execute INSERT in a read-only transaction');
      }),
    ).rejects.toThrow(/read-only transaction/);
    expect(s.said).toEqual(['BEGIN READ ONLY', 'ROLLBACK']);
  });
});
