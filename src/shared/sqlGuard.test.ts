import { describe, expect, it } from 'vitest';
import {
  affectedVerb,
  classify,
  maskSql,
  needsWriteAccess,
  replaceEnd,
  severity,
  isMultiStatementRefusal,
  sideEffect,
  singleStatement,
  splitStatements,
  statementAt,
} from './sqlGuard';

const texts = (sql: string, engine?: 'postgres' | 'mysql' | 'sqlite') =>
  splitStatements(sql, engine).map((s) => s.sql);

describe('splitStatements', () => {
  it('splits the ordinary case and drops empties', () => {
    expect(texts('select 1; select 2;')).toEqual(['select 1', 'select 2']);
    expect(texts('select 1;;\n\n; select 2')).toEqual(['select 1', 'select 2']);
    expect(texts('   ')).toEqual([]);
  });

  it('keeps a trailing statement with no terminator', () => {
    expect(texts('select 1; select 2')).toEqual(['select 1', 'select 2']);
  });

  it('ignores semicolons inside string literals', () => {
    // The whole reason this is a scanner and not sql.split(';').
    expect(texts("select ';'; select 2")).toEqual(["select ';'", 'select 2']);
    expect(texts("select 'it''s; fine'")).toEqual(["select 'it''s; fine'"]);
  });

  it('ignores semicolons inside comments', () => {
    expect(texts('select 1 -- ; not a split\n; select 2')).toEqual([
      'select 1 -- ; not a split', 'select 2',
    ]);
    expect(texts('select 1 /* ; nope */ ; select 2')).toEqual([
      'select 1 /* ; nope */', 'select 2',
    ]);
  });

  it('handles MySQL backticks, # comments and backslash escapes', () => {
    expect(texts('select `a;b` from t; select 2', 'mysql')).toEqual([
      'select `a;b` from t', 'select 2',
    ]);
    expect(texts('select 1 # ; nope\n; select 2', 'mysql')).toEqual(['select 1 # ; nope', 'select 2']);
    expect(texts("select 'a\\'; b' from t", 'mysql')).toEqual(["select 'a\\'; b' from t"]);
  });

  it('handles Postgres dollar-quoted bodies full of semicolons', () => {
    const fn = "create function f() returns int as $$ begin; return 1; end; $$ language plpgsql; select 1";
    expect(texts(fn)).toHaveLength(2);
    expect(texts(fn)[1]).toBe('select 1');
  });

  it('handles a tagged dollar quote', () => {
    expect(texts("select $tag$ a;b $tag$; select 2")).toEqual([
      'select $tag$ a;b $tag$', 'select 2',
    ]);
  });

  it('does not open a dollar quote on a $ that continues an identifier', () => {
    // `a$b$` is a column alias. Reading its `$b$` as an opening quote hid
    // the DROP inside a "string" that closed at the last `$b$`.
    expect(texts('select 1 as a$b$; drop table t; select $b$ $b$')).toEqual([
      'select 1 as a$b$', 'drop table t', 'select $b$ $b$',
    ]);
    expect(texts('select x$$; select 2')).toEqual(['select x$$', 'select 2']);
  });

  it("honours backslash escapes in a Postgres E'' string, and only there", () => {
    // Postgres reads E'\'' as one quote character, so the DROP is a real
    // statement — and calling the whole line one string would hide it. The
    // `--'` after it is a comment, so not a statement of its own.
    expect(texts("select E'\\''; drop table t; --'")).toEqual(["select E'\\''", 'drop table t']);
    expect(texts("select E'\\\\'; select 2")).toEqual(["select E'\\\\'", 'select 2']);
    // A plain string ending in a backslash is just a backslash.
    expect(texts("select 'a\\'; select 2")).toEqual(["select 'a\\'", 'select 2']);
  });

  it('handles doubled backticks inside a MySQL identifier', () => {
    expect(texts('select `a``;b` from t; select 2', 'mysql')).toEqual(['select `a``;b` from t', 'select 2']);
  });

  it('reports offsets that point back into the original text', () => {
    const sql = 'select 1;\nselect 2';
    const [, second] = splitStatements(sql);
    expect(sql.slice(second.start, second.end).trim()).toBe('select 2');
  });
});

describe('classify', () => {
  it('reads the first real keyword past comments', () => {
    expect(classify('-- a banner\n/* and a block */\nselect 1')).toBe('read');
  });

  it('separates reads, writes, DDL and transaction control', () => {
    expect(classify('select 1')).toBe('read');
    expect(classify('SHOW TABLES')).toBe('read');
    expect(classify('insert into t values (1)')).toBe('write');
    expect(classify('DELETE from t')).toBe('write');
    expect(classify('create table t (a int)')).toBe('ddl');
    expect(classify('drop table t')).toBe('ddl');
    expect(classify('commit')).toBe('txn');
  });

  it('catches a data-modifying CTE', () => {
    // Opens with `with`, mutates. The case a first-keyword check gets wrong.
    expect(classify('with d as (delete from t returning *) select * from d')).toBe('write');
    expect(classify('with x as (select 1) select * from x')).toBe('read');
  });

  it('treats SELECT ... FOR UPDATE as a write', () => {
    expect(classify('select * from t for update')).toBe('write');
    expect(classify('select * from t for share')).toBe('write');
    expect(classify('select * from t')).toBe('read');
  });

  it('is not fooled by a keyword inside a string literal', () => {
    expect(classify("select 'delete from everything' as msg")).toBe('read');
    expect(classify("select * from t where note = 'for update'")).toBe('read');
  });
});

describe('needsWriteAccess', () => {
  it('is true when any statement in the batch mutates', () => {
    expect(needsWriteAccess(splitStatements('select 1; select 2'))).toBe(false);
    expect(needsWriteAccess(splitStatements('select 1; update t set a = 1'))).toBe(true);
    expect(needsWriteAccess(splitStatements('select 1; drop table t'))).toBe(true);
  });
});

describe('statementAt', () => {
  const sql = 'select 1;\nselect 2;\nselect 3;';
  const stmts = splitStatements(sql);

  it('finds the statement the cursor sits inside', () => {
    expect(statementAt(stmts, sql.indexOf('select 2'))?.sql).toBe('select 2');
    expect(statementAt(stmts, sql.indexOf('select 3') + 3)?.sql).toBe('select 3');
  });

  it('keeps the cursor with its statement when resting on the semicolon', () => {
    expect(statementAt(stmts, sql.indexOf('select 1;') + 8)?.sql).toBe('select 1');
  });

  it('falls back to the last statement past the end', () => {
    expect(statementAt(stmts, sql.length + 20)?.sql).toBe('select 3');
  });

  it('returns nothing for an empty buffer', () => {
    expect(statementAt([], 0)).toBeUndefined();
  });
});

describe('statement offsets (regression: welded statements)', () => {
  it('starts a statement at its first real character, not after the previous semicolon', () => {
    // The bug: offsets included the whitespace between statements, so
    // replacing statement 2 consumed the newline after `;` and welded the
    // replacement onto the end of statement 1 —
    //   FROM panel_widget;-- find me all the panel widgets
    const doc = 'select * from panel_widget;\n\nfind me all the panel widgets';
    const [first, second] = splitStatements(doc, 'mysql');

    expect(doc.slice(first.start, first.end)).toBe('select * from panel_widget');
    expect(doc.slice(second.start, second.end)).toBe('find me all the panel widgets');
    // The character immediately before statement 2 must still be a newline.
    expect(doc[second.start - 1]).toBe('\n');
  });

  it('reports offsets that round-trip for every statement', () => {
    const doc = '  select 1;\n\n\n  select 2 ;  \n\nselect 3';
    for (const s of splitStatements(doc, 'mysql')) {
      expect(doc.slice(s.start, s.end)).toBe(s.sql);
    }
  });
});

describe('severity', () => {
  it('separates losing data from changing it', () => {
    // Both are writes. Only one of them can lose you something.
    expect(severity("delete from t where id = 1")).toBe('destructive');
    expect(severity('drop table t')).toBe('destructive');
    expect(severity('truncate table t')).toBe('destructive');
    expect(severity("update t set x = 1")).toBe('mutating');
    expect(severity('insert into t (a) values (1)')).toBe('mutating');
    expect(severity('alter table t add index i (a)')).toBe('mutating');
  });

  it('calls an ordinary query a read', () => {
    expect(severity('select * from t')).toBe('read');
    expect(severity('  -- a note\nSELECT 1')).toBe('read');
    expect(severity('show tables')).toBe('read');
  });

  it('reads through a data-modifying CTE to what it actually does', () => {
    expect(severity('with x as (delete from t returning *) select * from x')).toBe('destructive');
    expect(severity('with x as (insert into t values (1) returning *) select * from x')).toBe('mutating');
    expect(severity('with x as (select 1) select * from x')).toBe('read');
  });

  it('leaves SELECT ... FOR UPDATE a read, though classify calls it a write', () => {
    // It takes locks; it changes nothing. The progress bar should not go
    // red for a query that cannot lose you anything.
    expect(classify('select * from t for update')).toBe('write');
    expect(severity('select * from t for update')).toBe('read');
  });
});

describe('affectedVerb', () => {
  it('names what the statement did', () => {
    expect(affectedVerb("delete from t where id = '1'")).toBe('deleted');
    expect(affectedVerb('UPDATE t SET a = 1')).toBe('updated');
    expect(affectedVerb('insert into t values (1)')).toBe('inserted');
    expect(affectedVerb('-- a comment\n  truncate table t')).toBe('truncated');
  });

  it('falls back to "affected" rather than guessing', () => {
    // A procedure may insert, update or both. "3 rows affected" is vague;
    // "3 rows deleted" about an insert would be wrong.
    expect(affectedVerb('call rebuild_everything()')).toBe('affected');
    expect(affectedVerb('with x as (delete from t returning *) insert into u select * from x'))
      .toBe('affected');
  });
});

describe('replaceEnd', () => {
  it('reaches past the terminator a replacement would duplicate', () => {
    // The reported bug: translating or refining a statement wrote its own
    // `;` and left the original stranded on a line of its own.
    const doc = 'select * from t order by a desc;';
    const [stmt] = splitStatements(doc);
    expect(doc.slice(stmt.start, stmt.end)).toBe('select * from t order by a desc');
    expect(doc.slice(stmt.start, replaceEnd(doc, stmt.end))).toBe(doc);
  });

  it('crosses the whitespace before a detached terminator', () => {
    const doc = 'select 1\n;';
    const [stmt] = splitStatements(doc);
    expect(doc.slice(stmt.start, replaceEnd(doc, stmt.end))).toBe(doc);
  });

  it('leaves an unterminated statement alone', () => {
    const doc = 'select 1';
    expect(replaceEnd(doc, doc.length)).toBe(doc.length);
  });

  it('stops at its own terminator, never inside the next statement', () => {
    const doc = 'select 1;\n\nselect 2;';
    const [first, second] = splitStatements(doc);
    expect(doc.slice(first.start, replaceEnd(doc, first.end))).toBe('select 1;');
    expect(doc.slice(second.start, replaceEnd(doc, second.end))).toBe('select 2;');
  });

  it('does not reach forward to a terminator that is not its own', () => {
    // An unterminated statement followed by another: the next `;` belongs to
    // the statement after it, and swallowing the text between would delete a
    // query the user never touched.
    const doc = 'select 1';
    const [only] = splitStatements(`${doc}`);
    expect(replaceEnd(doc, only.end)).toBe(doc.length);
  });
});

describe('singleStatement', () => {
  it('returns the one statement, without its terminator', () => {
    expect(singleStatement('select 1;')).toBe('select 1');
  });

  it('refuses a batch, so EXPLAIN cannot carry a second statement', () => {
    expect(() => singleStatement('select 1; drop table t')).toThrow(/2 statements/);
    expect(() => singleStatement('select 1 as a$b$; drop table t; select $b$ $b$')).toThrow(/3 statements/);
    expect(() => singleStatement('  ')).toThrow(/no statement/);
  });

  it('does not count a trailing comment or an empty statement', () => {
    expect(singleStatement('select 1; -- c')).toBe('select 1');
    expect(singleStatement('select 1;;')).toBe('select 1');
    expect(singleStatement('select 1; /* x */')).toBe('select 1');
    expect(singleStatement('select 1; -- c', 'mysql')).toBe('select 1');
    expect(singleStatement('select 1; # c', 'mysql')).toBe('select 1');
    expect(() => singleStatement('-- only a note')).toThrow(/no statement/);
  });

  it('still counts a fragment that is only a string, or a quoted name', () => {
    expect(splitStatements("select 1; 'acme'")).toHaveLength(2);
    expect(splitStatements('select 1; $$x$$')).toHaveLength(2);
    expect(splitStatements('select 1; "a b"')).toHaveLength(2);
  });
});

describe('isMultiStatementRefusal', () => {
  it("recognises the adapter's own refusal and Postgres's", () => {
    const own = (() => {
      try {
        singleStatement('select 1; select 2');
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    })();
    expect(isMultiStatementRefusal(own)).toBe(true);
    expect(isMultiStatementRefusal('cannot insert multiple commands into a prepared statement')).toBe(true);
    expect(isMultiStatementRefusal('relation "acme_orders" does not exist')).toBe(false);
  });
});

describe('maskSql', () => {
  it('keeps length and offsets, blanking strings and comments', () => {
    const sql = "select 'x' /* c */ -- d\nfrom t";
    const masked = maskSql(sql);
    expect(masked).toHaveLength(sql.length);
    expect(masked).toBe(`select ${' '.repeat(16)}\nfrom t`);
  });

  it('keeps a one-word quoted identifier readable', () => {
    expect(maskSql('select "pg_sleep"(1)')).toContain('pg_sleep');
    expect(maskSql('select "a b"')).not.toContain('a b');
  });
});

describe('sideEffect', () => {
  it('lets a plain read through', () => {
    expect(sideEffect('select * from orders where id = 1')).toBeNull();
    expect(sideEffect("select 'pg_terminate_backend(1)' as said -- nextval(1)")).toBeNull();
    // A column that happens to be called sleep is not a call.
    expect(sideEffect('select sleep from acme_naps', 'mysql')).toBeNull();
  });

  it.each([
    'select pg_terminate_backend(123)',
    'SELECT PG_CANCEL_BACKEND (123)',
    'select pg_catalog.pg_terminate_backend(123)',
    'select "pg_terminate_backend"(123)',
    'select pg_terminate_backend/* gap */(123)',
    "select * from dblink('host=acme', 'select 1') as t(x int)",
    "select dblink_exec('host=acme', 'drop table t')",
    "select lo_export(1234, '/tmp/acme')",
    "select lo_import('/etc/passwd')",
    "select pg_read_file('/etc/passwd')",
    "select pg_read_binary_file('pg_hba.conf')",
    "select pg_ls_dir('.')",
    "select pg_file_write('acme', 'x', false)",
    "select set_config('statement_timeout', '0', false)",
    'select pg_advisory_lock(1)',
    'select pg_try_advisory_xact_lock(1)',
    "select nextval('acme_seq')",
    "select setval('acme_seq', 1)",
    "select query_to_xml('select pg_terminate_backend(1)', true, true, '')",
    'select pg_sleep(600)',
    'explain analyze select pg_sleep(600)',
    'select U&"pg\\005fsleep"(1)',
  ])('refuses %s', (sql) => {
    expect(sideEffect(sql)).not.toBeNull();
  });

  it.each([
    "select * from orders into outfile '/tmp/acme.csv'",
    "SELECT 1 INTO DUMPFILE '/tmp/acme'",
    'select sleep(10)',
    "select benchmark(100000000, md5('acme'))",
    "select get_lock('acme', 10)",
    'select `sleep`(10)',
  ])('refuses %s on MySQL', (sql) => {
    expect(sideEffect(sql, 'mysql')).not.toBeNull();
  });

  it('does not take a CTE named like a function for a call', () => {
    expect(sideEffect('with lo_export(a) as (select 1) select * from lo_export')).toBeNull();
    expect(sideEffect('with recursive sleep(n) as (values (1)) select * from sleep')).toBeNull();
    expect(sideEffect('with acme as (select 1), lo_export (a, b) as materialized (select 1, 2) select * from lo_export')).toBeNull();
    // A call with a column definition list in FROM is still the call.
    expect(sideEffect("select * from acme, dblink(conn, q) as (a int)")).not.toBeNull();
    expect(sideEffect('select f(x), lo_export(a) as y from t')).not.toBeNull();
    // And a real call inside the CTE body is still seen.
    expect(sideEffect("with lo_export(a) as (select lo_export(1, '/tmp/acme')) select 1")).not.toBeNull();
  });

  it("takes a qualified sleep for somebody's own function, but not pg_catalog's", () => {
    expect(sideEffect('select t.sleep (x) from acme t')).toBeNull();
    expect(sideEffect('select acme.sleep(1)', 'mysql')).toBeNull();
    expect(sideEffect('select pg_catalog.pg_sleep(1)')).not.toBeNull();
    expect(sideEffect('select pg_catalog . pg_sleep (1)')).not.toBeNull();
    expect(sideEffect('select "pg_catalog"."pg_sleep"(1)')).not.toBeNull();
    expect(sideEffect('select pg_catalog.pg_terminate_backend(1)')).not.toBeNull();
  });

  it('does not see a MySQL double-quoted string as a call', () => {
    expect(sideEffect('select "sleep(1)"', 'mysql')).toBeNull();
  });
});
