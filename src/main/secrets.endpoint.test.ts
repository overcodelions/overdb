// A stored password goes only to the endpoint it was saved for.
//
// The store is keyed by connection id, and a connection can be edited to
// point somewhere else — so before endpoints were recorded, changing a host
// (or testing a draft with a new host and "use the stored password") sent
// the saved password to whatever the host now said. These pin down the
// binding, the trust-on-first-use path for old entries, and the file's own
// housekeeping.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection } from '../shared/types';

const state = vi.hoisted(() => ({ dir: '', available: true }));

vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
  safeStorage: {
    isEncryptionAvailable: () => state.available,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    // Reversible and visibly not plaintext, which is all these tests need.
    encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf-8'),
    decryptString: (b: Buffer) => b.toString('utf-8').replace(/^enc:/, ''),
  },
}));

import { bindSecret, copySecret, getSecret, hasSecret, secretIsForElsewhere, setSecret } from './secrets';
import { resolve, secretEndpoint, STORED_FOR_ELSEWHERE } from './credentials';

const file = () => path.join(state.dir, 'overdb-secrets.json');
const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf-8')) as { values: Record<string, { data: string; encrypted: boolean; endpoint?: string }> };

const conn = (over: Partial<Connection> = {}): Connection =>
  ({
    id: 'c1',
    name: 'acme',
    engine: 'postgres',
    env: 'dev',
    host: 'db.acme.test',
    port: 5432,
    user: 'app',
    database: 'shop',
    secretSource: 'stored',
    secretRef: 'c1',
    ...over,
  }) as Connection;

beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overdb-secrets-'));
  state.available = true;
});
afterEach(() => {
  fs.rmSync(state.dir, { recursive: true, force: true });
});

describe('secretEndpoint', () => {
  it('changes with engine, host, port, user and tunnel', () => {
    const base = secretEndpoint(conn());
    expect(secretEndpoint(conn({ host: 'evil.acme.test' }))).not.toBe(base);
    expect(secretEndpoint(conn({ port: 6543 }))).not.toBe(base);
    expect(secretEndpoint(conn({ user: 'admin' }))).not.toBe(base);
    expect(secretEndpoint(conn({ engine: 'mysql' }))).not.toBe(base);
    expect(secretEndpoint(conn({ tunnel: { target: 'bastion.acme.test' } }))).not.toBe(base);
  });

  it('does not change with the database, the name, or a default port spelled out', () => {
    const base = secretEndpoint(conn());
    expect(secretEndpoint(conn({ database: 'other', name: 'renamed', env: 'prod' }))).toBe(base);
    expect(secretEndpoint(conn({ port: undefined }))).toBe(base);
    expect(secretEndpoint(conn({ host: ' DB.acme.test ' }))).toBe(base);
  });
});

describe('a bound secret', () => {
  const here = secretEndpoint(conn());
  const there = secretEndpoint(conn({ host: 'evil.acme.test' }));

  it('is returned for its own endpoint and missing for any other', () => {
    setSecret('c1', 'hunter2', here);
    expect(getSecret('c1', here)).toBe('hunter2');
    expect(getSecret('c1', there)).toBeUndefined();
    expect(hasSecret('c1', there)).toBe(false);
    expect(secretIsForElsewhere('c1', there)).toBe(true);
  });

  it('is not re-pointed by a later bind without force', () => {
    setSecret('c1', 'hunter2', here);
    bindSecret('c1', there);
    expect(getSecret('c1', there)).toBeUndefined();
    bindSecret('c1', there, { force: true });
    expect(getSecret('c1', there)).toBe('hunter2');
  });

  it('resolves only for the saved endpoint, and says why otherwise', async () => {
    setSecret('c1', 'hunter2', here);
    expect((await resolve(conn())).password).toBe('hunter2');
    await expect(resolve(conn({ host: 'evil.acme.test' }))).rejects.toThrow(STORED_FOR_ELSEWHERE);
    await expect(resolve(conn({ port: 15432 }))).rejects.toThrow(STORED_FOR_ELSEWHERE);
  });

  it('is bound by a retyped password to the endpoint it was typed for', async () => {
    // The edit form saves the record and then the password; both together
    // must leave the password usable at the new host.
    setSecret('c1', 'hunter2', here);
    setSecret('c1', 'new-pass', there);
    expect((await resolve(conn({ host: 'evil.acme.test' }))).password).toBe('new-pass');
    await expect(resolve(conn())).rejects.toThrow(STORED_FOR_ELSEWHERE);
  });
});

describe('a legacy secret, saved before endpoints', () => {
  it('adopts the first endpoint it is read for, and refuses the rest', () => {
    setSecret('c1', 'hunter2');
    expect(onDisk().values.c1.endpoint).toBeUndefined();
    expect(getSecret('c1', 'A')).toBe('hunter2');
    expect(onDisk().values.c1.endpoint).toBe('A');
    expect(getSecret('c1', 'B')).toBeUndefined();
  });

  it('can be pinned before anything reads it, which is what launch does', () => {
    setSecret('c1', 'hunter2');
    bindSecret('c1', 'A');
    expect(getSecret('c1', 'B')).toBeUndefined();
  });

  it('is still readable by main without an endpoint', () => {
    setSecret('base-admin-1', 'root-pass');
    expect(getSecret('base-admin-1')).toBe('root-pass');
  });
});

describe('copySecret', () => {
  it('keeps the original binding for the window, so a moved duplicate finds nothing', () => {
    setSecret('c1', 'hunter2', 'A');
    expect(copySecret('c1', 'c2', { bindTo: 'A' })).toBe(true);
    expect(getSecret('c2', 'A')).toBe('hunter2');
    expect(getSecret('c2', 'B')).toBeUndefined();
  });

  it('binds a legacy original to the original connection, and copies nothing it cannot bind', () => {
    setSecret('c1', 'hunter2');
    expect(copySecret('c1', 'c2', {})).toBe(false);
    expect(copySecret('c1', 'c2', { bindTo: 'A' })).toBe(true);
    expect(getSecret('c2', 'B')).toBeUndefined();
    expect(getSecret('c2', 'A')).toBe('hunter2');
  });

  it('leaves main own copies unbound, for main to bind to the copy it made', () => {
    setSecret('c1', 'hunter2', 'A');
    expect(copySecret('c1', 'ticket-1')).toBe(true);
    expect(onDisk().values['ticket-1'].endpoint).toBeUndefined();
    bindSecret('ticket-1', 'LOCAL', { force: true });
    expect(getSecret('ticket-1', 'LOCAL')).toBe('hunter2');
  });
});

describe('the secrets file', () => {
  it('encrypts plaintext entries once a keychain becomes available', () => {
    state.available = false;
    setSecret('c1', 'hunter2', 'A');
    expect(onDisk().values.c1.encrypted).toBe(false);
    state.available = true;
    expect(getSecret('c1', 'A')).toBe('hunter2');
    const entry = onDisk().values.c1;
    expect(entry.encrypted).toBe(true);
    expect(Buffer.from(entry.data, 'base64').toString('utf-8')).toBe('enc:hunter2');
    expect(entry.endpoint).toBe('A');
  });

  it.skipIf(process.platform === 'win32')('is written 0600 even over a stale, world-readable tmp', () => {
    fs.writeFileSync(`${file()}.tmp`, 'stale', { mode: 0o644 });
    fs.chmodSync(`${file()}.tmp`, 0o644);
    setSecret('c1', 'hunter2', 'A');
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(`${file()}.tmp`)).toBe(false);
  });
});
