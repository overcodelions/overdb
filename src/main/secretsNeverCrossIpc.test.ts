// No IPC channel may hand a credential to the renderer.
//
// The design intent is that the renderer's relationship to secrets is
// WRITE-ONLY: `conn:setSecret` exists, and nothing returns one. That is
// easy to state and easy to erode — someone adds a "test connection"
// channel that echoes the resolved ConnectSpec back for debugging, and the
// property is quietly gone.
//
// So it is asserted rather than documented. This parses IPCInvokeMap and
// fails if any RETURN type mentions a credential-shaped name. Argument
// types are deliberately not checked: passing a password IN is the whole
// point of conn:setSecret.
//
// Main also talks to the renderer without being asked: every
// MainToRendererEvent is pushed down `main:event`, and an event payload is a
// return type by another name. A `conn:state` that grew the resolved spec
// "for the status tooltip" would leak exactly as a getter would, so the
// event union is held to the same rule.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANNELS } from './ipcInvokeMapKeys';

const ROOT = path.resolve(__dirname, '..', '..');
const FORBIDDEN = /password|secret|token|credential|connectionString|ConnectSpec/i;
/// `hasPassword` / `hasSecret` are the sanctioned shape: a boolean saying a
/// value exists, never the value itself. Strip them before testing FORBIDDEN
/// so the presence flag this whole file exists to require doesn't trip the
/// check meant to catch the value it replaces. Matched against the FULL
/// declaration (name AND `: boolean`), not just the identifier — stripping
/// the name alone would leave `: string;` behind and pass a channel that
/// renamed an actual password to `hasPassword: string`.
const ALLOWED_FLAG = /\bhas(Password|Secret)\s*\??\s*:\s*boolean/g;

function typesSource(): string {
  return fs.readFileSync(path.join(ROOT, 'src', 'shared', 'types.ts'), 'utf-8');
}

function invokeMapBody(): string {
  const src = typesSource();
  const start = src.indexOf('export interface IPCInvokeMap');
  if (start < 0) throw new Error('IPCInvokeMap not found');
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced braces in IPCInvokeMap');
}

/// Each entry is `'channel': (args) => Return;`. The return type can span
/// multiple lines (an inline object, a generic), so this brace-matches
/// rather than looking at one line at a time — a line-by-line reader checks
/// only the first line of a multi-line return type, which for an object
/// literal is bare `{`.
function returnTypes(): Array<{ channel: string; returns: string }> {
  const body = invokeMapBody();
  const out: Array<{ channel: string; returns: string }> = [];
  const entryRe = /['"]([^'"]+)['"]\s*:\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(body))) {
    const channel = m[1];
    // Walk forward from the args list's opening paren to its matching
    // close, tracking `()`/`{}`/`<>` depth, then find the `=>` right after.
    let i = entryRe.lastIndex - 1;
    let depth = 0;
    let arrowAt = -1;
    for (; i < body.length; i++) {
      const ch = body[i];
      if (ch === '(' || ch === '{' || ch === '<') depth += 1;
      else if (ch === ')' || ch === '}' || ch === '>') depth -= 1;
      if (depth === 0 && ch === '=' && body[i + 1] === '>') {
        arrowAt = i;
        break;
      }
    }
    if (arrowAt < 0) continue;
    // Capture the return type forward from the arrow, tracking the same
    // depth, until a `;` at depth 0 — the entry terminator.
    let d = 0;
    let end = -1;
    for (let j = arrowAt + 2; j < body.length; j++) {
      const ch = body[j];
      if (ch === '{' || ch === '(' || ch === '<') d += 1;
      else if (ch === '}' || ch === ')' || ch === '>') d -= 1;
      else if (ch === ';' && d === 0) {
        end = j;
        break;
      }
    }
    if (end < 0) continue;
    out.push({ channel, returns: body.slice(arrowAt + 2, end).trim() });
    entryRe.lastIndex = end;
  }
  return out;
}

/// The members of `export type MainToRendererEvent = | {…} | {…};`, each
/// as written, with comments taken out so the prose between members cannot
/// trip FORBIDDEN on its own. Split on `|` at depth 0 only — a member's own
/// fields may hold unions (`'open' | 'closed'`).
function eventMembers(): Array<{ kind: string; payload: string }> {
  const src = typesSource();
  const start = src.indexOf('export type MainToRendererEvent');
  if (start < 0) throw new Error('MainToRendererEvent not found');
  // Comments out first: the prose between members uses `<`, `>` and `;`
  // freely, and any of those would throw off the depth count below.
  const rest = src
    .slice(src.indexOf('=', start) + 1)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
  let depth = 0;
  let end = -1;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '{' || ch === '(' || ch === '<' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === '>' || ch === ']') depth -= 1;
    else if (ch === ';' && depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('unterminated MainToRendererEvent');
  const body = rest.slice(0, end);
  const members: string[] = [];
  let current = '';
  depth = 0;
  for (const ch of body) {
    if (ch === '{' || ch === '(' || ch === '<' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === '>' || ch === ']') depth -= 1;
    if (ch === '|' && depth === 0) {
      if (current.trim()) members.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) members.push(current.trim());
  return members.map((payload) => ({
    kind: /kind\s*:\s*['"]([^'"]+)['"]/.exec(payload)?.[1] ?? payload,
    payload,
  }));
}

describe('the IPC seam and credentials', () => {
  it('no channel returns anything credential-shaped', () => {
    const offenders = returnTypes()
      .filter((e) => FORBIDDEN.test(e.returns.replace(ALLOWED_FLAG, '')))
      .map((e) => `${e.channel} => ${e.returns}`);
    expect(
      offenders,
      'These IPC channels return a credential-shaped type:\n  ' +
        offenders.join('\n  ') +
        '\nSecrets are resolved in main and posted straight to the connection host. ' +
        'The renderer must never be able to read one back.',
    ).toEqual([]);
  });

  it('no event main pushes to the renderer carries anything credential-shaped', () => {
    // `kind` is taken out before the check: it names the event, and an event
    // about a secret being saved is fine so long as it does not carry it.
    const offenders = eventMembers()
      .filter((e) =>
        FORBIDDEN.test(e.payload.replace(ALLOWED_FLAG, '').replace(/kind\s*:\s*['"][^'"]*['"]/, '')),
      )
      .map((e) => `${e.kind}: ${e.payload.replace(/\s+/g, ' ')}`);
    expect(
      offenders,
      'These MainToRendererEvent payloads carry a credential-shaped field:\n  ' +
        offenders.join('\n  ') +
        '\nEvents are pushed to the renderer unasked; a secret in one is as readable as a getter.',
    ).toEqual([]);
  });

  it('the event parser actually found the union', () => {
    const kinds = eventMembers().map((e) => e.kind);
    expect(kinds.length).toBeGreaterThan(5);
    expect(kinds).toContain('conn:state');
    expect(kinds).toContain('update:available');
  });

  it('there is a setter and no getter', () => {
    const channels = returnTypes().map((e) => e.channel);
    expect(channels).toContain('conn:setSecret');
    expect(channels.filter((c) => /^conn:(get|read|reveal)Secret$/.test(c))).toEqual([]);
  });

  it('the parser actually found the map', () => {
    expect(returnTypes().length).toBeGreaterThan(10);
  });

  it('the parser sees every channel the contract test sees', () => {
    expect(returnTypes().map((e) => e.channel).sort()).toEqual(Object.keys(CHANNELS).sort());
  });
});
