// A connection's password must not leave a host in anything it says.
//
// Redaction used to be applied by hand, at one call site — the ping in
// conn:open — and the rest went out as the driver wrote them: a failed
// open's rejection, a reopen in ensureOpen, a statement's failure streamed
// to the window, the host's own fatal log. The supervisor now scrubs every
// message on its way out, and these hold it to that.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PASSWORD = 'p@ss word/1';

/// A host that fails every connect with a message quoting the DSN, and can
/// be told to emit anything else.
class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  postMessage(msg: { op: string; id: string }): void {
    if (msg.op === 'connect') {
      queueMicrotask(() =>
        this.emit('message', {
          kind: 'reply', id: msg.id, ok: true,
          value: { ok: false, error: `password authentication failed for postgres://app:${encodeURIComponent(PASSWORD)}@db.acme.test/shop` },
        }),
      );
    } else if (msg.op === 'ping') {
      queueMicrotask(() => this.emit('message', { kind: 'reply', id: msg.id, ok: false, error: `bad login ${PASSWORD}` }));
    }
  }
  kill(): void {
    queueMicrotask(() => this.emit('exit'));
  }
}

const forked: FakeProc[] = [];
vi.mock('electron', () => ({
  utilityProcess: {
    fork: () => {
      const proc = new FakeProc();
      forked.push(proc);
      return proc;
    },
  },
}));

import * as db from './dbSupervisor';

const SPEC = { engine: 'postgres', host: 'db.acme.test', user: 'app', password: PASSWORD, readOnly: true, statementTimeoutMs: null } as never;

describe('scrub', () => {
  it('removes the password as typed and percent-encoded', () => {
    expect(db.scrub(`a ${PASSWORD} b ${encodeURIComponent(PASSWORD)} c`, SPEC)).toBe('a •••••• b •••••• c');
  });

  it('leaves a password under six characters alone, as it would mangle ordinary text', () => {
    const short = { ...(SPEC as object), password: 'dev1' } as never;
    expect(db.scrub('connected to dev1-acme as dev1', short)).toBe('connected to dev1-acme as dev1');
    const six = { ...(SPEC as object), password: 'acme42' } as never;
    expect(db.scrub('bad login acme42', six)).toBe('bad login ••••••');
  });

  it('leaves text alone when there is no password', () => {
    expect(db.scrub('nothing to see', { engine: 'sqlite' } as never)).toBe('nothing to see');
    expect(db.scrub('nothing to see', undefined)).toBe('nothing to see');
  });
});

describe('what leaves a host', () => {
  beforeEach(async () => {
    for (const id of db.openConnectionIds()) await db.closeConnection(id);
    forked.length = 0;
  });
  afterEach(() => vi.restoreAllMocks());

  it('a failed open names no password', async () => {
    const ping = (await db.openConnection('a', SPEC)) as { ok: boolean; error: string };
    expect(ping.ok).toBe(false);
    expect(ping.error).toContain('••••••');
    expect(ping.error).not.toContain(encodeURIComponent(PASSWORD));
  });

  it('a rejected request names no password', async () => {
    // A host that connects, so the request reaches it.
    const ok = new FakeProc();
    ok.postMessage = function (msg: { op: string; id: string }) {
      if (msg.op === 'connect') queueMicrotask(() => this.emit('message', { kind: 'reply', id: msg.id, ok: true, value: { ok: true } }));
      else FakeProc.prototype.postMessage.call(this, msg);
    };
    const { utilityProcess } = await import('electron');
    vi.spyOn(utilityProcess, 'fork').mockReturnValueOnce(ok as never);
    await db.openConnection('b', SPEC);
    await expect(db.request('b', { op: 'ping' } as never)).rejects.toThrow('bad login ••••••');
  });

  it('a statement failure relayed to the window names no password', async () => {
    const seen: unknown[] = [];
    db.onHostEvent((e) => seen.push(e));
    const ok = new FakeProc();
    ok.postMessage = function (msg: { op: string; id: string }) {
      if (msg.op === 'connect') queueMicrotask(() => this.emit('message', { kind: 'reply', id: msg.id, ok: true, value: { ok: true } }));
    };
    const { utilityProcess } = await import('electron');
    vi.spyOn(utilityProcess, 'fork').mockReturnValueOnce(ok as never);
    await db.openConnection('c', SPEC);
    ok.emit('message', { kind: 'failed', runId: 'r1', message: `syntax error near ${PASSWORD}` });
    expect(seen).toEqual([{ kind: 'failed', runId: 'r1', message: 'syntax error near ••••••' }]);
  });

  it('the host own log lines name no password, even split across chunks', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => {
      written.push(String(s));
      return true;
    }) as never);
    await db.openConnection('d', SPEC);
    const proc = forked[forked.length - 1];
    const line = `[dbhost] fatal: Error: connect to ${PASSWORD} refused\n`;
    proc.stderr.write(line.slice(0, 30));
    proc.stderr.write(line.slice(30));
    await new Promise((r) => setImmediate(r));
    expect(written.join('')).toBe('[dbhost] fatal: Error: connect to •••••• refused\n');
  });

  it('a test connection names no password', async () => {
    const result = await db.probe(SPEC);
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain(encodeURIComponent(PASSWORD));
    expect(result.error).toContain('••••••');
  });
});

describe('takeLines', () => {
  it('holds an unfinished line until its newline', () => {
    expect(db.takeLines(`one ${PASSWORD}\ntwo`, SPEC)).toEqual({ lines: ['one ••••••'], pending: 'two' });
  });

  it('cuts a line that outgrows the cap, never through the password', () => {
    // Where the cut would fall is inside the password, so it moves to the
    // password's start, and the password is written whole next time, and
    // scrubbed.
    const head = 'x'.repeat(30);
    const tail = 'y'.repeat(10);
    const { lines, pending } = db.takeLines(`${head}${PASSWORD}${tail}`, SPEC, 20);
    expect(lines).toEqual([head]);
    expect(pending).toBe(`${PASSWORD}${tail}`);
    expect(db.takeLines(`${pending}\n`, SPEC, 20).lines).toEqual([`••••••${tail}`]);
  });

  it('does the same for the percent-encoded form', () => {
    const encoded = encodeURIComponent(PASSWORD);
    const { lines, pending } = db.takeLines(`${'a'.repeat(25)}${encoded}${'y'.repeat(10)}`, SPEC, 20);
    expect(lines).toEqual(['a'.repeat(25)]);
    expect(pending.startsWith(encoded)).toBe(true);
  });

  it('keeps what is held back bounded', () => {
    // Only a tail too short to hold the longest form of the password stays.
    let pending = '';
    for (let i = 0; i < 10; i += 1) pending = db.takeLines(pending + 'z'.repeat(50_000), SPEC).pending;
    expect(pending.length).toBeLessThanOrEqual(db.MAX_PENDING);
    expect(pending.length).toBeLessThan(encodeURIComponent(PASSWORD).length);
  });
});
