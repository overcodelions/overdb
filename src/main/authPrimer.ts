// Warming a MySQL server's login cache, so a service's first login through
// the proxy works.
//
// MySQL 8.4 and 9 accounts use caching_sha2_password. A login the server has
// seen since it started takes the fast path: a scramble, checked against
// what it remembers. The first login after a start is "full
// authentication", which wants the password itself — over TLS or a local
// socket, or else encrypted with the server's RSA key, which the client must
// first ask for. Connector/J with useSSL=false refuses to ask unless told
// allowPublicKeyRetrieval=true, and fails with "Public Key Retrieval is not
// allowed". Every branch copy starts empty, and so does your own server
// after a restart.
//
// The proxy cannot fix that in the stream: it forwards bytes and never reads
// them. So before it forwards, overdb logs in once itself, as each account
// it holds a password for — mysql2 asks for the key on its own — and the
// service's login that follows takes the fast path. Nothing in the service
// changes.
//
// Once per server per minute at most: a pool of fifty opening at once makes
// one login, not fifty, and a restart is caught within the minute. A start,
// a reset or a switch of target forgets what was warmed, so the next
// connection warms again.
//
// Electron-free and given everything it touches, so it can be tested with
// a clock and a login that are not real. It never logs a password; what it
// logs of a driver's error has any password taken out first.

import mysql from 'mysql2/promise';
import type { Upstream } from './proxy';
import type { ConnectSpec } from '../db/adapter';
import { tlsOptions, type TlsOptions } from '../db/tls';

/// A login to make. Held only for the length of one warming.
export interface Account {
  user: string;
  password: string;
  /// The TLS settings of the connection this account belongs to, so the
  /// warming login is encrypted — and verified — exactly as the connection
  /// itself would be. Absent means none were given, and then only a
  /// loopback upstream is warmed at all; see primerLoginOptions.
  tls?: Pick<ConnectSpec, 'ssl' | 'sslRootCert' | 'sslCert' | 'sslKey' | 'tlsServerName' | 'awsCaBundle'>;
}

export interface PrimerDeps {
  /// The accounts to log in as for this base's proxy, at this destination —
  /// none when the base is not MySQL. Main reads them from its own secret
  /// store; they never pass through IPC.
  accounts(source: string, to: Upstream): Promise<Account[]>;
  /// One login, closed straight after.
  login(to: Upstream, account: Account): Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /// How long a warmed server is taken to stay warm.
  ttlMs?: number;
  /// How long before a warming that failed is tried again: soon, but not at
  /// every connection of a pool, each waiting on a login that will not work.
  retryMs?: number;
}

export const PRIME_TTL_MS = 60_000;
export const PRIME_RETRY_MS = 5_000;

function keyOf(to: Upstream): string {
  return `${to.host}:${to.port}`;
}

/// A driver's message with every password it might quote taken out.
export function scrub(message: string, accounts: Account[]): string {
  let out = message;
  for (const a of accounts) if (a.password) out = out.split(a.password).join('…');
  return out;
}

export class AuthPrimer {
  private readonly done = new Map<string, { at: number; ok: boolean }>();
  private readonly flying = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly ttlMs: number;
  private readonly retryMs: number;

  constructor(private readonly deps: PrimerDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.ttlMs = deps.ttlMs ?? PRIME_TTL_MS;
    this.retryMs = deps.retryMs ?? PRIME_RETRY_MS;
  }

  /// Warm this destination for this base's proxy, unless it was warmed
  /// recently or is being warmed now — then join that. Never throws: a
  /// warming that fails leaves the service's login to succeed or fail on
  /// its own, as it would have without overdb.
  prime(source: string, to: Upstream): Promise<void> {
    const key = keyOf(to);
    const seen = this.done.get(key);
    if (seen && this.now() - seen.at < (seen.ok ? this.ttlMs : this.retryMs)) return Promise.resolve();
    const already = this.flying.get(key);
    if (already) return already;
    const run: Promise<void> = this.warm(source, to).then((ok) => {
      // Forgotten while it ran — the server restarted under it, say: what it
      // learned is about a server that is gone.
      if (this.flying.get(key) !== run) return;
      this.flying.delete(key);
      this.done.set(key, { at: this.now(), ok });
    });
    this.flying.set(key, run);
    return run;
  }

  /// Forget one destination — it restarted, or was replaced — or, with
  /// none named, all of them.
  forget(to?: Upstream): void {
    if (!to) {
      this.done.clear();
      this.flying.clear();
      return;
    }
    this.done.delete(keyOf(to));
    this.flying.delete(keyOf(to));
  }

  private async warm(source: string, to: Upstream): Promise<boolean> {
    let accounts: Account[] = [];
    try {
      accounts = await this.deps.accounts(source, to);
    } catch (err) {
      this.log(`auth primer: no accounts to warm ${keyOf(to)} with: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    let ok = true;
    for (const a of accounts) {
      try {
        await this.deps.login(to, a);
      } catch (err) {
        ok = false;
        const said = err instanceof Error ? err.message : String(err);
        this.log(`auth primer: could not warm ${a.user} at ${keyOf(to)}: ${scrub(said, accounts)}`);
      }
    }
    return ok;
  }
}

/// 127.0.0.0/8, ::1 and localhost: the branch copies overdb runs itself.
export function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(h);
}

/// The TLS settings a warming at `to` uses: the connection's own when `to`
/// is the real server the proxy forwards to, none when it is a branch copy.
///
/// A branch is a MySQL overdb started on this machine, with no certificate
/// or a self-signed one, and the connection's verify-full (or its RDS CA,
/// or its tlsServerName) would fail every warming there. The real server is
/// told apart by being the proxy's configured server rather than by its
/// address: a real server through an SSH tunnel is on loopback too, and
/// still gets its TLS. Anything that is neither, an address that is not on
/// this machine, keeps the TLS, so a password never goes out in the clear
/// because of a guess here.
export function warmingTls(to: Upstream, server: Upstream, tls: Account['tls']): Account['tls'] | undefined {
  const real = to.host === server.host && to.port === server.port;
  return real || !isLoopback(to.host) ? tls : undefined;
}

/// How the warming login connects, or a throw saying why it will not.
///
/// The login sends a stored password. Over a plain socket to anything but
/// this machine that password crosses the network in a form an observer can
/// replay against the RSA exchange, or read outright — so a remote upstream
/// is warmed over the connection's own TLS settings, built by the same code
/// the adapter uses, or not warmed. A service's own login still works
/// without the warming; it is only slower to get its first one through.
export function primerLoginOptions(
  to: Upstream,
  account: Account,
): { host: string; port: number; user: string; password: string; connectTimeout: number; ssl?: TlsOptions } {
  const ssl = account.tls
    ? tlsOptions({ engine: 'mysql', host: to.host, port: to.port, readOnly: true, statementTimeoutMs: null, ...account.tls })
    : undefined;
  if (!ssl && !isLoopback(to.host)) {
    throw new Error(
      `not warming ${to.host}:${to.port} — it is not on this machine and the connection has TLS off, so the login would send the password unencrypted`,
    );
  }
  return {
    host: to.host,
    port: to.port,
    user: account.user,
    password: account.password,
    connectTimeout: 5_000,
    ...(ssl ? { ssl } : {}),
  };
}

/// The real login: mysql2, which asks for the server's key itself when the
/// connection is not encrypted, so the full authentication goes through and
/// the server remembers the account.
export async function mysqlLogin(to: Upstream, account: Account): Promise<void> {
  const conn = await mysql.createConnection(primerLoginOptions(to, account) as mysql.ConnectionOptions);
  // An error after the login — a server going away — is not this one's to report.
  conn.on('error', () => undefined);
  await conn.end().catch(() => conn.destroy());
}
