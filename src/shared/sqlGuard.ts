// Splitting SQL into statements, and classifying what each one does.
//
// READ THIS BEFORE RELYING ON IT FOR SAFETY: classification here is a UX
// affordance, not a security boundary. Its job is to let overdb say "that's
// a write — arm it?" instead of surfacing a raw driver error. The ACTUAL
// read-only guarantee comes from the server: `BEGIN READ ONLY` on Postgres,
// `START TRANSACTION READ ONLY` on MySQL, and SQLite's readOnly open flag.
// If this file and the server ever disagree, the server is right.
//
// The splitter, by contrast, does have to be correct — running half a
// string literal as a statement would be a genuine bug — so it is a real
// character scanner rather than `sql.split(';')`, which breaks on the first
// semicolon inside a string, a comment, or a Postgres dollar-quoted body.

import type { Engine } from './types';

export interface Statement {
  sql: string;
  /// Offset into the original text, so an error can be pointed at the
  /// statement that caused it rather than at the top of the editor.
  start: number;
  end: number;
}

export type StatementKind = 'read' | 'write' | 'ddl' | 'txn' | 'unknown';

/// A character that can continue an identifier. Postgres only opens a
/// dollar quote on a `$` that does NOT follow one of these: `a$b$` is an
/// identifier, and reading its `$b$` as an opening quote would hide every
/// semicolon up to the next `$b$` — which is how `select 1 as a$b$; drop
/// table t; select $b$ $b$` used to pass for a single statement.
const IDENT_CHAR = /[\p{L}\p{N}_$]/u;

/// A plain word inside quotes: `"pg_terminate_backend"` is still a call to
/// pg_terminate_backend, so maskSql keeps a quoted identifier's text when it
/// is one word and blanks it otherwise.
const PLAIN_WORD = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/// The statement with every string literal and comment blanked to spaces.
///
/// Same length as the input, so an offset found in the mask is an offset in
/// the original — which is what lets the splitter find terminators here and
/// slice the real text there. Newlines survive the blanking so a line in the
/// mask is the same line in the editor.
///
/// This is the single scanner for "what is code and what is data": the
/// splitter reads semicolons out of it, and sideEffect reads function names.
/// Two scanners would disagree about some corner of the quoting rules, and
/// that disagreement is exactly where a hidden statement goes.
export function maskSql(sql: string, engine: Engine = 'postgres'): string {
  return scanSql(sql, engine, ' ');
}

/// maskSql's scanner. `literal` is what a string, a dollar-quoted body or a
/// quoted name is blanked WITH: a space for maskSql, and a mark for the
/// splitter, which has to tell a fragment that is only a comment (nothing
/// to run) from one that is only a string (something to run) — both are
/// all spaces in maskSql's output.
function scanSql(sql: string, engine: Engine, literal: string): string {
  const mysql = engine === 'mysql';
  let out = '';
  let i = 0;
  const blank = (from: number, to: number) => {
    out += sql.slice(from, to).replace(/[^\n]/g, ' ');
  };
  const fill = (from: number, to: number) => {
    out += sql.slice(from, to).replace(/[^\n]/g, literal);
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comments. MySQL also treats `#` as one, and requires `-- ` (with
    // a space) — but treating a bare `--` as a comment everywhere is the
    // safer error, since the alternative is executing comment text.
    if ((ch === '-' && next === '-') || (mysql && ch === '#')) {
      const from = i;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      blank(from, i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const from = i;
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(i + 2, sql.length);
      blank(from, i);
      continue;
    }

    // Single-quoted string. Every dialect escapes a quote by doubling it.
    // MySQL also honours backslash escapes everywhere, and Postgres inside
    // an E'' string — where `E'\''` is one quote character, and reading it
    // as the end of the string would put the rest of the text outside it.
    if (ch === "'") {
      const escapes =
        mysql || (/[eE]/.test(sql[i - 1] ?? '') && !IDENT_CHAR.test(sql[i - 2] ?? ''));
      const from = i;
      i += 1;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      i = Math.min(i, sql.length);
      fill(from, i);
      continue;
    }

    // Double quotes are identifiers in Postgres/SQLite and strings in
    // MySQL's default mode; backticks are MySQL identifiers. Either way the
    // close is the next undoubled quote.
    if (ch === '"' || ch === '`') {
      const from = i;
      let closed = false;
      i += 1;
      while (i < sql.length) {
        if (ch === '"' && mysql && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      i = Math.min(i, sql.length);
      const body = closed ? sql.slice(from + 1, i - 1) : '';
      const identifier = !(mysql && ch === '"');
      if (identifier && PLAIN_WORD.test(body)) out += ` ${body} `;
      else fill(from, i);
      continue;
    }

    // Postgres dollar quoting: $$ … $$ or $tag$ … $tag$. A function body
    // is full of semicolons, and this is the only thing that keeps them
    // from being read as terminators. Never after an identifier character;
    // see IDENT_CHAR.
    if (ch === '$' && !mysql && !IDENT_CHAR.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const marker = tag[0];
        const close = sql.indexOf(marker, i + marker.length);
        const end = close < 0 ? sql.length : close + marker.length;
        fill(i, end);
        i = end;
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

/// Split on semicolons that are actually statement terminators.
///
/// A fragment is a statement only if it has code in it: emptiness is read
/// from the mask, with comments blanked and literals marked, so the comment
/// after `select 1; -- c` and the nothing in `select 1;;` are not counted
/// as statements of their own, while a fragment that is only a string is.
export function splitStatements(sql: string, engine: Engine = 'postgres'): Statement[] {
  const out: Statement[] = [];
  const masked = scanSql(sql, engine, '\u0000');
  let start = 0;

  const push = (end: number) => {
    const raw = sql.slice(start, end);
    if (!masked.slice(start, end).trim()) return;
    // Offsets bound the TRIMMED text. Whitespace between statements belongs
    // to neither of them, and including it means replacing a statement eats
    // the newline that separated it from the last — which silently welds two
    // statements onto one line.
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    out.push({ sql: raw.trim(), start: start + lead, end: end - trail });
  };

  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== ';') continue;
    push(i);
    start = i + 1;
  }

  push(sql.length);
  return out;
}

/// The words every refusal from singleStatement carries. The refusal
/// crosses from the connection host to main as a message, not as an error
/// object, so this text is what main recognises it by; see
/// isMultiStatementRefusal.
export const MULTI_STATEMENT_REFUSAL = 'and EXPLAIN takes one';

/// Whether an EXPLAIN failed because it was handed several statements: our
/// own refusal above, Postgres declining several in one prepared statement,
/// or a driver's own wording for the same.
export function isMultiStatementRefusal(message: string): boolean {
  return (
    message.includes(MULTI_STATEMENT_REFUSAL) ||
    /cannot insert multiple commands into a prepared statement|multiple statements|more than one statement|multi-?statement/i.test(message)
  );
}

/// The one statement in `sql`, or a throw saying there was not exactly one.
///
/// For the paths that splice user text into a statement of their own —
/// EXPLAIN is the one that matters — where "the rest of the text" would
/// otherwise run as statements nobody looked at.
export function singleStatement(sql: string, engine: Engine = 'postgres'): string {
  const statements = splitStatements(sql, engine);
  if (statements.length === 0) throw new Error('There is no statement to explain.');
  if (statements.length > 1) {
    throw new Error(
      `That is ${statements.length} statements, ${MULTI_STATEMENT_REFUSAL}. Put the cursor in the one you want and explain that.`,
    );
  }
  return statements[0].sql;
}

/// Calls that do something a read-only transaction does not stop.
///
/// `BEGIN READ ONLY` refuses writes to tables. It does not refuse ending
/// someone else's session, reading a file off the server, reaching another
/// database over dblink, taking an advisory lock, advancing a sequence, or
/// changing a setting — every one of which is a SELECT. The agent path
/// (src/mcp/tools.ts) is the one that runs a stranger's SQL, so it refuses
/// these by name before anything is sent.
///
/// By name is a list, and a list has an end: a user-defined function that
/// does any of this from inside is invisible here. What this buys is that
/// the built-in ways to do it are not one SELECT away.
const SIDE_EFFECTS: Array<{ re: RegExp; what: string }> = [
  { re: /\bpg_(?:terminate|cancel)_backend\s*\(/i, what: 'ends or interrupts another session' },
  { re: /\bdblink\w*\s*\(/i, what: 'opens a connection to another database' },
  { re: /\blo_(?:import|export|unlink|creat|create|put|from_bytea|truncate\w*)\s*\(/i, what: 'reads or writes a large object or a server file' },
  { re: /\bpg_(?:read_file|read_binary_file|ls_\w+|stat_file|file_\w+)\s*\(/i, what: "touches the server's filesystem" },
  { re: /\bset_config\s*\(/i, what: 'changes a server setting' },
  { re: /\bpg_(?:try_)?advisory\w*\s*\(/i, what: 'takes or releases an advisory lock' },
  { re: /\b(?:nextval|setval)\s*\(/i, what: 'advances or resets a sequence' },
  { re: /\bquery_to_xml\w*\s*\(/i, what: 'runs a statement held in a string' },
  { re: /\bpg_(?:reload_conf|rotate_logfile|switch_wal|promote|create_restore_point)\s*\(/i, what: 'acts on the server itself' },
  // Bare, or pg_catalog's own: `t.sleep (x)` is somebody's function in
  // somebody's schema, not the built-in.
  { re: /(?:(?<![.\w$])|(?<=\bpg_catalog\s*\.\s*))(?:pg_sleep\w*|sleep|benchmark)\s*\(/i, what: 'holds the connection busy on purpose' },
  { re: /\b(?:get_lock|release_lock|release_all_locks)\s*\(/i, what: 'takes or releases a named lock' },
  { re: /\binto\s+(?:outfile|dumpfile)\b/i, what: "writes a file on the server" },
  { re: /\bload_extension\s*\(/i, what: 'loads native code into the database' },
];

/// A WITH-list entry's name and column list: `with lo_export(a) as (select
/// …)` names a CTE, and the `(a)` after it is its columns, not arguments.
/// Only directly after WITH (or WITH RECURSIVE) or a comma, with plain
/// names in the parentheses, and only when AS opens a statement: a call in
/// a FROM list with a column definition, `dblink(…) as (a int)`, is still
/// the call it is.
const CTE_HEAD = /(\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_][\w$]*)(\s*\(\s*[A-Za-z_][\w$]*(?:\s*,\s*[A-Za-z_][\w$]*)*\s*\)\s*as\s*(?:not\s+)?(?:materialized\s*)?\(\s*(?:select|values|with|table|insert|update|delete)\b)/gi;

/// What this statement does beyond reading, or null when nothing on the
/// list above is in it. Matched against code only — a function name inside
/// a string or a comment is text, not a call, and nor is a CTE's name.
export function sideEffect(sql: string, engine: Engine = 'postgres'): string | null {
  const code = maskSql(sql, engine).replace(CTE_HEAD, (_m, lead: string, name: string, rest: string) => lead + ' '.repeat(name.length) + rest);
  // U&"…" spells an identifier in escapes, so `U&"pg\005fsleep"` is a call
  // no name check can see. Nobody needs it to read a table.
  const unicode = /\bu&/gi;
  let m: RegExpExecArray | null;
  while ((m = unicode.exec(code))) {
    if (sql[m.index + 2] === '"') return 'spells an identifier in Unicode escapes';
  }
  for (const { re, what } of SIDE_EFFECTS) if (re.test(code)) return what;
  return null;
}

/// Where a REPLACEMENT for a statement has to end.
///
/// `splitStatements` bounds the trimmed text, so `end` stops before the
/// terminating semicolon — correct, because the semicolon separates
/// statements rather than belonging to one. But everything that swaps a
/// statement for another one (a translation, a refine) writes its own
/// terminator, and overwriting only [start, end) leaves the old semicolon
/// stranded on a line by itself. This is the span to overwrite instead.
export function replaceEnd(sql: string, end: number): number {
  let i = end;
  while (i < sql.length && /\s/.test(sql[i])) i += 1;
  return sql[i] === ';' ? i + 1 : end;
}

/// Strip comments and leading whitespace so classification sees the first
/// real keyword rather than a banner comment.
function firstKeyword(sql: string): string {
  let i = 0;
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i])) i += 1;
    if (sql[i] === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (sql[i] === '#') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
  return m ? m[0].toLowerCase() : '';
}

const READ = new Set(['select', 'show', 'describe', 'desc', 'explain', 'analyze', 'pragma', 'values', 'table']);
const WRITE = new Set(['insert', 'update', 'delete', 'replace', 'merge', 'upsert', 'copy', 'load', 'call', 'do']);
const DDL = new Set(['create', 'alter', 'drop', 'truncate', 'rename', 'comment', 'grant', 'revoke', 'vacuum', 'reindex']);
const TXN = new Set(['begin', 'commit', 'rollback', 'start', 'savepoint', 'set', 'use', 'lock', 'unlock']);

export function classify(sql: string): StatementKind {
  const head = firstKeyword(sql);
  if (!head) return 'unknown';

  // A CTE is only a read if its body is. `WITH x AS (DELETE … RETURNING *)
  // SELECT …` opens with `with` and mutates, which is precisely the case a
  // naive first-keyword check gets wrong.
  if (head === 'with') {
    return /\b(insert|update|delete|merge)\b/i.test(stripStrings(sql)) ? 'write' : 'read';
  }

  // `SELECT … FOR UPDATE` takes row locks; calling it a plain read would
  // let it through a read-only gate that should have questioned it.
  if (head === 'select') {
    return /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(stripStrings(sql))
      ? 'write'
      : 'read';
  }

  if (READ.has(head)) return 'read';
  if (WRITE.has(head)) return 'write';
  if (DDL.has(head)) return 'ddl';
  if (TXN.has(head)) return 'txn';
  return 'unknown';
}

/// Blank out string bodies so a keyword mentioned inside a literal — an
/// error message containing the word "delete", say — can't be mistaken for
/// the statement doing one.
function stripStrings(sql: string): string {
  return sql
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""')
    .replace(/`[^`]*`/g, '``');
}

/// True when the batch contains anything the server would refuse inside a
/// read-only transaction. Drives the "arm writes?" prompt, nothing more.
export function needsWriteAccess(statements: Statement[]): boolean {
  return statements.some((s) => {
    const kind = classify(s.sql);
    return kind === 'write' || kind === 'ddl';
  });
}

/// The statement the cursor sits in. Offsets are already tracked by the
/// splitter, so this is a lookup — and it is what makes Run mean "run what
/// I am looking at" rather than "run everything in the file", which is the
/// behaviour every other client has and the one that avoids nasty surprises
/// when a buffer holds a scratch query above a real one.
export function statementAt(statements: Statement[], offset: number): Statement | undefined {
  if (statements.length === 0) return undefined;
  for (const s of statements) {
    // `end` sits just past the trimmed text, and a cursor resting there —
    // or on the terminating semicolon — still belongs to this statement.
    if (offset >= s.start && offset <= s.end + 1) return s;
  }
  // In the whitespace between statements: belong to the one just above,
  // which is where the cursor was typing.
  let best: Statement | undefined;
  for (const s of statements) if (s.start <= offset) best = s;
  return best ?? statements[0];
}


/// How much damage a statement can do, which is a different question from
/// whether it writes. `DELETE` and `UPDATE` are both writes, and only one of
/// them can lose you something you cannot get back — so the progress bar
/// colours by this, not by `classify`.
export type Severity = 'destructive' | 'mutating' | 'read';

const DESTRUCTIVE = new Set(['delete', 'drop', 'truncate']);
const MUTATING = new Set([
  'update', 'insert', 'replace', 'merge', 'upsert',
  'alter', 'create', 'rename', 'grant', 'revoke', 'call',
]);

export function severity(sql: string): Severity {
  const head = firstKeyword(sql);
  if (!head) return 'read';

  // A data-modifying CTE opens with `with` and can carry any of these, so
  // the body decides — the same reasoning classify() uses.
  if (head === 'with') {
    const body = stripStrings(sql);
    if (/\b(delete|truncate|drop)\b/i.test(body)) return 'destructive';
    if (/\b(insert|update|merge)\b/i.test(body)) return 'mutating';
    return 'read';
  }

  if (DESTRUCTIVE.has(head)) return 'destructive';
  if (MUTATING.has(head)) return 'mutating';
  // `SELECT … FOR UPDATE` takes locks but changes nothing, so it stays a
  // read here even though classify() calls it a write.
  return 'read';
}

/// The past-tense verb for "N rows ___", so a finished write reports what it
/// did rather than the useless "0 rows" a write always returns.
///
/// Falls back to "affected" whenever the verb is not obvious — a CALL, a
/// data-modifying CTE, a dialect we did not enumerate. "3 rows affected" is
/// vague but never wrong, and guessing "deleted" for a procedure that
/// inserted would be worse than vague.
export function affectedVerb(sql: string): string {
  switch (firstKeyword(sql)) {
    case 'delete':
      return 'deleted';
    case 'update':
      return 'updated';
    case 'insert':
      return 'inserted';
    case 'replace':
      return 'replaced';
    case 'truncate':
      return 'truncated';
    default:
      return 'affected';
  }
}
