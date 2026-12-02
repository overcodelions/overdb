// Credential storage, kept deliberately separate from the app store.
//
// `Store.load()` is handed to the renderer wholesale, so it must be
// physically incapable of carrying a password. Secrets live in their own
// file, encrypted with the OS keychain via Electron's safeStorage, and are
// read only here in main — never returned over IPC. A `Connection` carries
// a `secretRef` key; the value never leaves this module except into a
// ConnectSpec bound for the connection host.
//
// Each value also remembers the ENDPOINT it was saved for (see
// `secretEndpoint` in credentials.ts). The key alone is a connection id,
// and a connection can be edited to point somewhere else — so without the
// endpoint, changing a host and pressing Connect sent the saved password to
// whatever the host now said. A value asked for on behalf of a different
// endpoint is treated as missing, and the user types it again.

import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';

interface SecretEntry {
  data: string;
  encrypted: boolean;
  /// The endpoint this value was saved for. Absent on entries written
  /// before endpoints were recorded, and on internal copies made for a new
  /// endpoint (see copySecret): those adopt the first endpoint that asks.
  endpoint?: string;
}

interface SecretFile {
  /// ref -> base64 ciphertext (or base64 plaintext when the platform has
  /// no keychain; `encrypted` records which, so we never guess on read).
  values: Record<string, SecretEntry>;
}

function secretsPath(): string {
  return path.join(app.getPath('userData'), 'overdb-secrets.json');
}

function read(): SecretFile {
  try {
    return JSON.parse(fs.readFileSync(secretsPath(), 'utf-8')) as SecretFile;
  } catch {
    return { values: {} };
  }
}

/// `read`, with any plaintext entry encrypted now that it can be.
///
/// Linux reports no usable keychain until the secret service is up, and a
/// value stored in that window was kept as base64. Without this it stayed
/// that way for good, even after every later write was encrypted.
function load(): SecretFile {
  const file = read();
  if (!isEncryptionAvailable()) return file;
  let changed = false;
  for (const entry of Object.values(file.values)) {
    if (entry.encrypted) continue;
    const plain = Buffer.from(entry.data, 'base64').toString('utf-8');
    entry.data = safeStorage.encryptString(plain).toString('base64');
    entry.encrypted = true;
    changed = true;
  }
  if (changed) write(file);
  return file;
}

function write(file: SecretFile): void {
  const p = secretsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  // `mode` only applies when the file is created. A tmp left behind by a
  // crash keeps whatever permissions it had, so it is removed first and
  // the new one is created exclusively — 0600 or not at all.
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(file), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, p);
}

export function isEncryptionAvailable(): boolean {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  } catch {
    return false;
  }
}

/// Linux `basic_text` reports "available" while encrypting with a constant
/// key — it is not protection, and the UI must be able to say so.
export function secretsBackend(): string {
  try {
    if (process.platform !== 'linux') return process.platform === 'darwin' ? 'keychain' : 'dpapi';
    return safeStorage.getSelectedStorageBackend?.() ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/// `endpoint` is what the value is for. Without one the entry is unbound
/// and adopts the first endpoint it is read for — only main's own
/// bookkeeping (a base's superuser password) should store one that way.
export function setSecret(ref: string, value: string, endpoint?: string): void {
  const file = load();
  if (isEncryptionAvailable()) {
    file.values[ref] = { data: safeStorage.encryptString(value).toString('base64'), encrypted: true };
  } else {
    // Disclosed in the UI rather than silently pretending. Base64 is
    // obfuscation, not protection, and the settings sheet says so.
    file.values[ref] = { data: Buffer.from(value, 'utf-8').toString('base64'), encrypted: false };
  }
  if (endpoint) file.values[ref].endpoint = endpoint;
  write(file);
}

/// Record which endpoint a stored value is for.
///
/// Without `force`, only an unbound entry is bound: that is how a value
/// saved before endpoints existed, or copied for a branch, is pinned to the
/// connection as it stands. `force` re-points a bound one, and is for main
/// alone, when main itself moved the connection (a branch restarting on a
/// new port) — never for anything the window asked.
export function bindSecret(ref: string, endpoint: string, opts: { force?: boolean } = {}): void {
  const file = load();
  const entry = file.values[ref];
  if (!entry || entry.endpoint === endpoint) return;
  if (entry.endpoint && !opts.force) return;
  entry.endpoint = endpoint;
  write(file);
}

/// Copy a stored credential from one ref to another, for duplicating a
/// connection. The ciphertext is moved as-is: nothing is decrypted, and no
/// value passes through the caller — which is what lets a duplicate keep
/// its password even though the renderer asking for it cannot read one.
///
/// With `bindTo` (the window's duplicate), the copy stays bound to the
/// endpoint the original was saved for — falling back to `bindTo`, the
/// original connection's endpoint, for a value saved before endpoints were
/// recorded. So a duplicate pointed at a different server finds no password
/// there and asks for one, rather than carrying this one to it. Nothing is
/// copied when the endpoint cannot be known.
///
/// Without it (main's own branch and proxy connections, which point at a
/// local copy of the server on purpose), the copy is unbound, and main
/// binds it to the connection it has just made.
export function copySecret(fromRef: string, toRef: string, opts?: { bindTo?: string }): boolean {
  const file = load();
  const entry = file.values[fromRef];
  if (!entry) return false;
  const { endpoint, ...value } = entry;
  if (opts) {
    const bound = endpoint ?? opts.bindTo;
    if (!bound) return false;
    file.values[toRef] = { ...value, endpoint: bound };
  } else {
    file.values[toRef] = { ...value };
  }
  write(file);
  return true;
}

export function deleteSecret(ref: string): void {
  const file = load();
  delete file.values[ref];
  write(file);
}

/// Main-process only. There is deliberately no IPC channel that reaches
/// this — see src/main/secretsNeverCrossIpc.test.ts.
///
/// With `endpoint`, a value saved for a different endpoint comes back as
/// undefined: as far as that endpoint is concerned there is no password.
/// An unbound value adopts the endpoint here (trust on first use). Without
/// `endpoint` the value is returned as-is, for main's own bookkeeping refs.
export function getSecret(ref: string, endpoint?: string): string | undefined {
  const file = load();
  const entry = file.values[ref];
  if (!entry) return undefined;
  if (endpoint !== undefined) {
    if (entry.endpoint === undefined) {
      entry.endpoint = endpoint;
      write(file);
    } else if (entry.endpoint !== endpoint) {
      return undefined;
    }
  }
  const buf = Buffer.from(entry.data, 'base64');
  return entry.encrypted ? safeStorage.decryptString(buf) : buf.toString('utf-8');
}

/// With `endpoint`, whether there is a value this endpoint may use. Never
/// binds anything: asking is not using.
export function hasSecret(ref: string, endpoint?: string): boolean {
  const entry = load().values[ref];
  if (!entry) return false;
  return endpoint === undefined || entry.endpoint === undefined || entry.endpoint === endpoint;
}

/// True when a value exists but was saved for some other endpoint — the
/// case worth a sentence of its own, because the user did nothing to lose
/// the password except change where the connection points.
export function secretIsForElsewhere(ref: string, endpoint: string): boolean {
  const entry = load().values[ref];
  return !!entry?.endpoint && entry.endpoint !== endpoint;
}
