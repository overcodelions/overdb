import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { rdsCaBundlePath, specFor } from './connectSpec';
import type { Connection } from '../shared/types';

const acme: Connection = {
  id: 'c1',
  name: 'acme-prod',
  engine: 'postgres',
  host: 'acme.cluster-abc123.us-east-1.rds.amazonaws.com',
  port: 5432,
  user: 'app',
} as Connection;

describe('specFor and TLS', () => {
  it('upgrades an IAM connection with TLS off to require, as it always has', () => {
    // Not verify-full: a saved connection through a tunnel, a CNAME or a
    // China-region host would stop working on upgrade.
    expect(specFor({ ...acme, secretSource: 'aws-iam' }, { password: 'token' }).ssl).toBe('require');
    expect(specFor({ ...acme, secretSource: 'aws-iam', ssl: 'disable' }, { password: 'token' }).ssl).toBe('require');
    const prefer = { ...acme, secretSource: 'aws-iam', ssl: 'prefer' } as unknown as Connection;
    expect(specFor(prefer, { password: 'token' }).ssl).toBe('require');
  });

  it('leaves a mode the user chose alone', () => {
    expect(specFor({ ...acme, secretSource: 'aws-iam', ssl: 'require' }, { password: 'token' }).ssl).toBe('require');
    expect(specFor({ ...acme, secretSource: 'aws-iam', ssl: 'verify-ca' }, { password: 'token' }).ssl).toBe('verify-ca');
    expect(specFor({ ...acme, secretSource: 'aws-iam', ssl: 'verify-full' }, { password: 'token' }).ssl).toBe('verify-full');
    expect(specFor({ ...acme, ssl: 'verify-ca' }, {}).ssl).toBe('verify-ca');
  });

  it('does not invent a mode for a saved connection with none', () => {
    // The defaults seed the form; they are never applied after the fact.
    expect(specFor(acme, {}).ssl).toBeUndefined();
  });

  it('finds the bundle in this checkout', () => {
    // Run from src/main, so the repo's resources/ is two levels up — the
    // same shape as dist/main in a dev build.
    const found = rdsCaBundlePath(undefined, __dirname);
    expect(found).toBeDefined();
    expect(fs.readFileSync(found!, 'utf-8')).toContain('BEGIN CERTIFICATE');
  });
});

describe('rdsCaBundlePath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overdb-rds-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('prefers the packaged resources folder', () => {
    fs.writeFileSync(path.join(dir, 'rds-global-bundle.pem'), 'x');
    expect(rdsCaBundlePath(dir, '/nowhere/dist/main')).toBe(path.join(dir, 'rds-global-bundle.pem'));
  });

  it('is undefined when no build shipped one', () => {
    expect(rdsCaBundlePath(path.join(dir, 'missing'), '/nowhere/dist/main')).toBeUndefined();
  });
});
