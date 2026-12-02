// Writes and agent access are turned on through conn:setWrites and
// conn:setMcpExposed, which make you type a prod connection's name. The
// window also saves whole connection records through store:saveConnections,
// and that used to persist whatever flags the record carried — so a
// writes-on dev connection retagged as prod, or pointed at another host,
// kept its writes without anyone typing anything. settleArms is the rule
// that closes that.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Connection } from '../shared/types';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { armTargetChanged, settleArms } from './store';

const conn = (over: Partial<Connection> = {}): Connection =>
  ({
    id: 'c1',
    name: 'acme dev',
    engine: 'postgres',
    env: 'dev',
    host: 'dev.acme.test',
    port: 5432,
    database: 'shop',
    ...over,
  }) as Connection;

const armed = conn({ writesEnabled: true, mcpExposed: true });

describe('settleArms', () => {
  it('takes the flags from the stored record, never the incoming one', () => {
    const [off] = settleArms([conn()], [conn({ writesEnabled: true, mcpExposed: true })]);
    expect(off.writesEnabled).toBeUndefined();
    expect(off.mcpExposed).toBeUndefined();

    // Nor can a stale list from the window turn them off behind
    // conn:setWrites' back.
    const [on] = settleArms([armed], [conn({ writesEnabled: false, name: 'renamed' })]);
    expect(on.writesEnabled).toBe(true);
    expect(on.mcpExposed).toBe(true);
    expect(on.name).toBe('renamed');
  });

  it('drops both when the connection is retagged as prod', () => {
    const [next] = settleArms([armed], [{ ...armed, env: 'prod' }]);
    expect(next.writesEnabled).toBeUndefined();
    expect(next.mcpExposed).toBeUndefined();
  });

  it.each([
    ['host', { host: 'prod.acme.test' }],
    ['port', { port: 6543 }],
    ['database', { database: 'billing' }],
    ['engine', { engine: 'mysql' as const }],
    ['tunnel', { tunnel: { target: 'bastion.acme.test' } }],
  ])('drops both when the %s changes', (_what, change) => {
    const [next] = settleArms([armed], [{ ...armed, ...change }]);
    expect(next.writesEnabled).toBeUndefined();
    expect(next.mcpExposed).toBeUndefined();
  });

  it('keeps them across edits that do not move the connection', () => {
    const [next] = settleArms([armed], [{ ...armed, name: 'acme', color: 'red', pinned: true, hiddenSchemas: ['tmp'] }]);
    expect(next.writesEnabled).toBe(true);
    expect(next.mcpExposed).toBe(true);
  });

  it('starts a new connection with both off', () => {
    const [next] = settleArms([], [conn({ id: 'new', writesEnabled: true, mcpExposed: true })]);
    expect(next.writesEnabled).toBeUndefined();
    expect(next.mcpExposed).toBeUndefined();
  });

  it('lets main vouch for a new branch, writes and all — but never agents, and never prod', () => {
    const branch = conn({ id: 'b1', env: 'local', host: '127.0.0.1', port: 55001, writesEnabled: true, mcpExposed: true });
    const [made] = settleArms([], [branch], new Set(['b1']));
    expect(made.writesEnabled).toBe(true);
    expect(made.mcpExposed).toBeUndefined();
    const [prod] = settleArms([], [{ ...branch, env: 'prod' }], new Set(['b1']));
    expect(prod.writesEnabled).toBeUndefined();
  });

  it('keeps a vouched branch armed when it restarts on another port, and only then', () => {
    const before = conn({ id: 'b1', env: 'local', host: '127.0.0.1', port: 55001, writesEnabled: true });
    const [moved] = settleArms([before], [{ ...before, port: 55002 }], new Set(['b1']));
    expect(moved.writesEnabled).toBe(true);
    const [retagged] = settleArms([before], [{ ...before, port: 55002, env: 'prod' }], new Set(['b1']));
    expect(retagged.writesEnabled).toBeUndefined();
    const [unvouched] = settleArms([before], [{ ...before, port: 55002 }]);
    expect(unvouched.writesEnabled).toBeUndefined();
  });

  it('removes connections the window removed, and keeps the order it sent', () => {
    const a = conn({ id: 'a' });
    const b = conn({ id: 'b' });
    expect(settleArms([a, b], [b]).map((c) => c.id)).toEqual(['b']);
  });
});

describe('armTargetChanged', () => {
  it('ignores case and surrounding space in the host', () => {
    expect(armTargetChanged(conn(), conn({ host: ' DEV.acme.test ' }))).toBe(false);
  });
});

describe('store:saveConnections', () => {
  it('saves only what settleArms returns', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'index.ts'), 'utf-8');
    const start = src.indexOf("ipcMain.handle('store:saveConnections'");
    const handler = src.slice(start, src.indexOf("ipcMain.handle('store:saveGroups'"));
    expect(handler).toMatch(/const connections = settleArms\(stored, incoming, vouched\)/);
    expect(handler).toContain('Store.saveConnections(connections)');
    expect(handler).not.toContain('Store.saveConnections(incoming)');
  });

  it('loads the store fresh and saves it with nothing awaited in between', () => {
    // An await between the two lets an overlapping save, or a
    // conn:setWrites, land in the gap and be overwritten with a stale list.
    const src = fs.readFileSync(path.resolve(__dirname, 'index.ts'), 'utf-8');
    const start = src.indexOf("ipcMain.handle('store:saveConnections'");
    const handler = src.slice(start, src.indexOf("ipcMain.handle('store:saveGroups'"));
    const load = handler.indexOf('const stored = Store.load().connections');
    const save = handler.indexOf('Store.saveConnections(connections)');
    expect(load).toBeGreaterThan(-1);
    expect(save).toBeGreaterThan(load);
    expect(handler.slice(load, save)).not.toMatch(/\bawait\b/);
    // The branch records, the one awaited read, come before the load.
    expect(handler.indexOf('await baselines.tickets()')).toBeLessThan(load);
  });
});
