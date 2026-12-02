// What keeps a build's reads of your server reads. The builder only ever
// SELECTs there, but "only ever" is a promise about this code; these make
// it the server's rule too, so a statement that would write is refused by
// the server rather than trusted not to be sent. Never used on the copy
// being written.

/// The least of a MySQL or MariaDB connection these need.
export interface MysqlSession {
  query(sql: string): Promise<unknown>;
}

/// Every transaction this session runs from here on is read-only — and
/// with autocommit, every statement is one. Checked afterwards, so a server
/// that took the statement but not its meaning stops the build instead of
/// carrying on as if it were safe. MySQL 8 names the setting
/// transaction_read_only; MariaDB before 11.1, tx_read_only.
export async function mysqlReadOnly(source: MysqlSession): Promise<void> {
  await source.query('SET SESSION TRANSACTION READ ONLY');
  const read = async (name: string) => {
    const [rows] = (await source.query(`SELECT @@SESSION.${name} AS v`)) as [Array<{ v: unknown }>];
    return rows?.[0]?.v;
  };
  const v = await read('transaction_read_only').catch(() => read('tx_read_only'));
  if (Number(v) !== 1) throw new Error('Your server would not make the build’s session read-only, so nothing was copied.');
}

/// The least of a Postgres client these need.
export interface PgSession {
  query(sql: string): Promise<unknown>;
}

/// One read of the source in a read-only transaction of its own. Postgres
/// and Redshift both take `BEGIN READ ONLY`. One per read rather than one
/// for the whole build: a transaction holds a lock on every table it has
/// read until it ends, and one lasting hours would stall any migration on
/// your server — and everything queued behind that.
export async function pgReadOnly<T>(source: PgSession, read: () => Promise<T>): Promise<T> {
  await source.query('BEGIN READ ONLY');
  try {
    const out = await read();
    await source.query('COMMIT');
    return out;
  } catch (err) {
    await source.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
