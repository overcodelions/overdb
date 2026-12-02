// overdb runs external programs, and never a shell.
//
// Three features now spawn something: the 1Password CLI, the credential
// command, and `ssh` for a tunnel. All three take their arguments from a
// connection record — a file that can be hand-edited, synced between
// machines, or filled in by an import. The moment any of them goes through
// `sh -c`, that file becomes arbitrary code execution, and the difference
// is one option object nobody would notice in review.
//
// So it is asserted rather than remembered. This reads the source and fails
// on the shape of the mistake, not on its effect: a `shell` option that is
// anything but a literal `false`, the exec family, a shell binary handed a
// `-c`, a way of reaching child_process that hides which function is called,
// and a stored command that has quietly become a string again.
//
// It reads src/ and the .js/.mjs build scripts under scripts/. Test files are
// left out on purpose: they spawn fixtures, and they are not shipped.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const SCRIPTS = path.join(ROOT, 'scripts');

/// Files with a function of their own that is called `exec`, and why that is
/// not child_process. Keyed by path from the repo root.
const OWN_EXEC: Record<string, string> = {
  'src/db/adapters/mysql.ts': 'a local exec(conn, sql) helper that runs SQL over a mysql2 connection',
};

/// Comments out, strings and regex literals kept. This file's own subject
/// matter is discussed in prose all over the codebase — including in the
/// module written to avoid it — and a scanner that cannot tell an
/// explanation from an instruction fails on the documentation rather than on
/// the defect. It has to know where strings are for the opposite reason: a
/// `//` inside 'http://…' or a template is not a comment, and treating it as
/// one would blank out the rest of a line that may hold the very call this
/// file is looking for.
///
/// Quoted strings and regex literals cannot span a line, so each one ends at
/// a newline whatever happens. That bounds the damage when an apostrophe in
/// JSX text or a `</tag>` is mistaken for the start of one.
function code(text: string): string {
  let out = '';
  let i = 0;
  // One entry per open template literal; the number is the brace depth of
  // the `${…}` currently being read inside it, or -1 when reading the
  // template's text.
  const templates: number[] = [];
  let lastSignificant = '';
  const regexCanStart = () => lastSignificant === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant);
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    const inTemplateText = templates.length > 0 && templates[templates.length - 1] === -1;
    if (inTemplateText) {
      if (ch === '\\') {
        out += text.slice(i, i + 2);
        i += 2;
      } else if (ch === '`') {
        templates.pop();
        out += ch;
        lastSignificant = ch;
        i += 1;
      } else if (ch === '$' && next === '{') {
        templates[templates.length - 1] = 0;
        out += '${';
        lastSignificant = '{';
        i += 2;
      } else {
        out += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || (ch === '/' && regexCanStart())) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') j += 2;
        else if (ch === '/' && text[j] === '[') { inClass = true; j += 1; }
        else if (ch === '/' && text[j] === ']') { inClass = false; j += 1; }
        else if (text[j] === ch && !inClass) { j += 1; break; }
        else j += 1;
      }
      out += text.slice(i, j);
      lastSignificant = ch;
      i = j;
      continue;
    }
    if (ch === '`') {
      templates.push(-1);
      out += ch;
      i += 1;
      continue;
    }
    if (templates.length > 0) {
      if (ch === '{') templates[templates.length - 1] += 1;
      else if (ch === '}') {
        if (templates[templates.length - 1] === 0) templates[templates.length - 1] = -1;
        else templates[templates.length - 1] -= 1;
      }
    }
    if (!/\s/.test(ch)) lastSignificant = /[\w$]/.test(ch) ? 'w' : ch;
    out += ch;
    i += 1;
  }
  return out;
}

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string, pattern: RegExp) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full, pattern);
      } else if (pattern.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
        out.push({ file: path.relative(ROOT, full).split(path.sep).join('/'), text: code(fs.readFileSync(full, 'utf-8')) });
      }
    }
  };
  walk(SRC, /\.tsx?$/);
  walk(SCRIPTS, /\.[cm]?js$/);
  return out;
}

const CHILD_PROCESS = String.raw`['"\`](?:node:)?child_process['"\`]`;
/// Functions that take an argv and use no shell unless told to. execFile is
/// here because it is spawn with buffering; its `shell` option is caught by
/// the shell rule like spawn's.
const ARGV_FUNCTIONS = ['spawn', 'spawnSync', 'fork', 'execFile', 'execFileSync', 'ChildProcess'];
const SHELLS = String.raw`(?:[^'"\`]*[\\/])?(?:sh|bash|zsh|dash|ksh|fish|cmd|powershell|pwsh)(?:\.exe)?`;
const SHELL_FLAG = String.raw`['"\`](?:-[a-z]*c|/c|-command)['"\`]`;

/// Each finding is `<file>: <what>`. The rules are run against fixtures
/// below as well as the tree, so a rule that silently stops matching fails.
function findings(file: string, text: string): string[] {
  const out: string[] = [];

  // A `shell` option set to anything but a literal false, including the
  // `{ shell }` shorthand. Import lists and destructuring patterns are taken
  // out first: `import { shell } from 'electron'` is the right way to open
  // a link and has nothing to do with spawn.
  const objects = text
    .replace(/\bimport\s+(?:type\s+)?\{[^}]*\}/g, ' ')
    .replace(/\b(?:const|let|var)\s*\{[^}]*\}\s*=/g, ' ');
  for (const m of objects.matchAll(/\bshell\s*\??\s*:\s*([^,}\n]*)/g)) {
    if (m[1].trim() !== 'false') out.push(`${file}: shell: ${m[1].trim()}`);
  }
  for (const _ of objects.matchAll(/[{,]\s*shell\s*[,}]/g)) out.push(`${file}: { shell }`);

  // Only named imports, so every call site says which function it is. A
  // namespace, default, require or dynamic import lets `cp[name](...)` or
  // `cp.exec(...)` through without naming anything this file can check.
  const namespaced = new RegExp(
    String.raw`import\s+\*\s+as\s+\w+\s+from\s*${CHILD_PROCESS}` +
      String.raw`|import\s+[\w$]+\s*(?:,\s*\{[^}]*\})?\s*from\s*${CHILD_PROCESS}` +
      String.raw`|import\s*\(\s*${CHILD_PROCESS}\s*\)` +
      String.raw`|require\s*\(\s*${CHILD_PROCESS}\s*\)`,
    'g',
  );
  for (const m of text.matchAll(namespaced)) {
    // `const { spawn } = require('child_process')` names its function and is
    // checked below like an import; anything else reaching the module is not.
    const before = text.slice(Math.max(0, m.index! - 200), m.index!);
    if (/^require/.test(m[0]) && /(?:const|let|var)\s*\{[^}]*\}\s*=\s*$/.test(before)) continue;
    out.push(`${file}: ${m[0].replace(/\s+/g, ' ')}`);
  }

  const named = new RegExp(
    String.raw`import\s*(?:type\s+)?\{([^}]*)\}\s*from\s*${CHILD_PROCESS}` +
      String.raw`|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*${CHILD_PROCESS}\s*\)`,
    'g',
  );
  for (const m of text.matchAll(named)) {
    const list = m[1] ?? m[2];
    const names = list.split(',').map((x) => x.trim().replace(/^type\s+/, '').split(/\s+as\s+|\s*:\s*/)[0].trim());
    for (const name of names) {
      if (name && !ARGV_FUNCTIONS.includes(name)) out.push(`${file}: imports ${name}`);
    }
  }

  // exec and execSync ARE the shell — they run their argument through
  // /bin/sh by definition, with no option to say otherwise. Called bare
  // under any import, this catches them.
  for (const m of text.matchAll(/(?<![\w$.])(exec|execSync)\s*\(/g)) {
    if (m[1] === 'exec' && OWN_EXEC[file]) continue;
    out.push(`${file}: ${m[1]}(`);
  }

  // `shell: false` with a shell as the program is the same mistake one step
  // removed: spawn('sh', ['-c', cmd]). Also the form where the program is a
  // variable, spawn(process.env.SHELL, ['-c', cmd]), by its first argument.
  // A literal program that is not a shell may take a -c of its own: ssh's
  // is the cipher.
  const callee = String.raw`\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*`;
  const viaShell = new RegExp(callee + String.raw`['"\`]${SHELLS}['"\`]\s*,\s*\[([^\]]*)\]`, 'gi');
  for (const m of text.matchAll(viaShell)) {
    if (new RegExp(SHELL_FLAG, 'i').test(m[1])) out.push(`${file}: ${m[0].replace(/\s+/g, ' ')}`);
  }
  const leadingFlag = new RegExp(callee + String.raw`[^,()'"\`][^,()]*,\s*\[\s*${SHELL_FLAG}`, 'gi');
  for (const m of text.matchAll(leadingFlag)) out.push(`${file}: ${m[0].replace(/\s+/g, ' ')}`);

  return out;
}

describe('the scanner', () => {
  it('strips comments but not a // inside a string, template or regex', () => {
    const src = [
      `const u = 'http://acme.example'; spawn('sh', ['-c', x]); // a comment`,
      'const t = `//${a ? `//` : "//"}`; exec(y);',
      'const r = /\\/\\//; execSync(z); /* gone */',
      `const q = "it's"; shell: true // gone too`,
    ].join('\n');
    const out = code(src);
    expect(out).toContain(`spawn('sh', ['-c', x]);`);
    expect(out).toContain('exec(y);');
    expect(out).toContain('execSync(z);');
    expect(out).toContain('shell: true');
    expect(out).not.toContain('a comment');
    expect(out).not.toContain('gone');
  });

  it('catches every shape of the mistake', () => {
    const cases = [
      `import * as cp from 'node:child_process';`,
      `import cp from 'child_process';`,
      `import cp, { spawn } from 'node:child_process';`,
      `const cp = require('child_process');`,
      `const { exec } = require('node:child_process');`,
      `const mod = await import('node:child_process');`,
      `import { exec } from 'node:child_process';`,
      `import { execSync as run } from 'child_process';`,
      `execSync('ls');`,
      `spawn(bin, args, { shell: true });`,
      `spawn(bin, args, { shell: '/bin/bash' });`,
      `spawn(bin, args, { shell: useShell });`,
      `spawn(bin, args, { cwd, shell });`,
      `spawn('sh', ['-c', cmd]);`,
      `spawn('/bin/bash', ['-lc', cmd]);`,
      `execFile('cmd.exe', ['/c', cmd]);`,
      `spawnSync('powershell', ['-NoProfile', '-Command', cmd]);`,
      `spawn(process.env.SHELL, ['-c', cmd]);`,
    ];
    for (const c of cases) expect(findings('acme.ts', code(c)), c).not.toEqual([]);
  });

  it('leaves the sanctioned shapes alone', () => {
    const cases = [
      `import { spawn, type ChildProcess } from 'node:child_process';`,
      `import { execFileSync } from 'node:child_process';`,
      `import { Menu, shell, type MenuItemConstructorOptions } from 'electron';`,
      `spawn(bin, args, { shell: false });`,
      `spawn('/usr/bin/ssh', ['-c', 'aes256-gcm@openssh.com', host]);`,
      `const m = /x/.exec(s); db.exec('BEGIN');`,
    ];
    for (const c of cases) expect(findings('acme.ts', code(c)), c).toEqual([]);
  });
});

describe('external programs', () => {
  it('are never run through a shell', () => {
    const offenders = sources().flatMap((s) => findings(s.file, s.text));
    expect(
      offenders,
      'These spawn through a shell, or reach child_process in a way that could. Every command ' +
        'overdb runs comes from a connection record, so a shell there turns an editable config ' +
        'into remote code execution. Import spawn, spawnSync, fork, execFile or execFileSync by ' +
        'name and pass an argv:\n  ' +
        offenders.join('\n  '),
    ).toEqual([]);
  });

  it('the allowlist still names real files', () => {
    for (const file of Object.keys(OWN_EXEC)) {
      expect(fs.existsSync(path.join(ROOT, file)), file).toBe(true);
    }
  });

  it('the scan reaches both src and scripts', () => {
    const files = sources().map((s) => s.file);
    expect(files.some((f) => f.startsWith('src/main/'))).toBe(true);
    expect(files.some((f) => f.startsWith('scripts/') && f.endsWith('.mjs'))).toBe(true);
  });

  it('take their arguments as argv, in the stored shape too', () => {
    // A `secretArgv: string` would typecheck at every call site and quietly
    // reintroduce the split-a-string-somewhere problem this design avoids.
    const types = fs.readFileSync(path.join(SRC, 'shared', 'types.ts'), 'utf-8');
    expect(types).toMatch(/secretArgv\?:\s*string\[\]/);
  });
});
