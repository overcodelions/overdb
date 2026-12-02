// Turns a stored `Connection` (which holds no password) into a
// `ConnectSpec` (which does). Main-process only: the result goes straight
// into the connection host's first message and never crosses ipcMain.
//
// Every credential source converges here, and the shape of each is the
// same: the connection stores a REFERENCE — a keychain key, a variable
// name, an `op://` path, an argv, an IAM identity — and the value is
// produced at connect time and dropped. Only 'stored' keeps a copy, and it
// keeps it in the OS keychain rather than in the settings file.

import type { Connection, SecretSource } from '../shared/types';
import type { ConnectSpec } from '../db/adapter';
import { getSecret, secretIsForElsewhere } from './secrets';
import { readOpSecret } from './credentialImport/onePassword';
import { runSecretCommand } from './credentialImport/command';
import { readEnvFileVar } from './credentialImport/envFile';
import { awsIamToken } from './credentialImport/awsIam';
import { openTunnel } from './tunnel';
import { defaultPort, specFor } from './connectSpec';

/// Read-only is the default and the safe direction. Callers opt out only
/// through an explicit, expiring arm (v0.2).
export async function resolve(
  conn: Connection,
  opts: { readOnly?: boolean } = {},
): Promise<ConnectSpec> {
  const credential = await resolveCredential(conn);
  return specFor(conn, credential, opts);
}

/// `resolve`, plus the SSH tunnel if this connection has one.
///
/// Ordering is load-bearing twice over. The credential is minted against
/// the REAL hostname — an IAM token signed for 127.0.0.1 is signed for the
/// wrong endpoint — and TLS is verified against the real hostname too, via
/// `tlsServerName`, so a tunnel does not force anyone down to `require`.
///
/// `key` is what the tunnel's lifetime is tied to: a connection id for a
/// real session, something throwaway for a test.
export async function resolveWithTunnel(
  conn: Connection,
  key: string,
  opts: { readOnly?: boolean } = {},
): Promise<ConnectSpec> {
  const spec = await resolve(conn, opts);
  if (!conn.tunnel?.target?.trim() || !conn.host) return spec;

  const endpoint = await openTunnel(key, conn.tunnel, {
    host: conn.host,
    port: conn.port ?? defaultPort(conn),
  });
  spec.tlsServerName = conn.tunnel.remoteHost?.trim() || conn.host;
  spec.host = endpoint.host;
  spec.port = endpoint.port;
  return spec;
}

/// What a stored password is FOR: the server, the account, and the route
/// to it. A password saved for one endpoint is never sent to another — see
/// src/main/secrets.ts.
///
/// The database is left out on purpose: a password belongs to an account
/// on a server, and moving between databases on the same server should not
/// cost you retyping it. The tunnel is in, because `localhost` behind one
/// bastion is a different machine from `localhost` behind another.
export function secretEndpoint(conn: Connection): string {
  const tunnel = conn.tunnel?.target?.trim()
    ? [conn.tunnel.target.trim(), conn.tunnel.port ?? null, conn.tunnel.remoteHost?.trim() || null, conn.tunnel.remotePort ?? null]
    : null;
  return JSON.stringify([
    conn.engine,
    (conn.host ?? '').trim().toLowerCase(),
    Number(conn.port ?? defaultPort(conn)),
    conn.user ?? '',
    tunnel,
  ]);
}

export const STORED_FOR_ELSEWHERE =
  'The saved password was saved for a different server, port, user or tunnel, so it is not sent to this one. Type the password again to use it here.';

export interface ResolvedCredential {
  password?: string;
  /// Only ever set by a source that ISSUES an identity rather than
  /// authenticating the one you typed.
  user?: string;
}

async function resolveCredential(conn: Connection): Promise<ResolvedCredential> {
  // Older records predate secretSource; a stored ref means 'stored'.
  const source: SecretSource = conn.secretSource ?? (conn.secretRef ? 'stored' : 'none');
  switch (source) {
    case 'none':
      return {};
    case 'stored': {
      if (!conn.secretRef) return {};
      const endpoint = secretEndpoint(conn);
      // Refused rather than sent without a password: a bare "authentication
      // failed" from the new server would read as a wrong password, when
      // the truth is that overdb would not hand this one to it.
      if (secretIsForElsewhere(conn.secretRef, endpoint)) throw new Error(STORED_FOR_ELSEWHERE);
      return { password: getSecret(conn.secretRef, endpoint) };
    }
    case 'env': {
      const fromProcess = conn.secretEnvVar ? process.env[conn.secretEnvVar] : undefined;
      if (fromProcess) return { password: fromProcess };
      // The fallback that makes this source usable from the Dock.
      if (conn.secretEnvVar && conn.secretEnvFile) {
        const file = readEnvFileVar(conn.secretEnvFile, conn.secretEnvVar);
        if (!file.ok) throw new Error(`Environment: ${file.error}`);
        return { password: file.value };
      }
      return { password: undefined };
    }
    case 'op': {
      if (!conn.secretCommand) return {};
      const result = await readOpSecret(conn.secretCommand);
      if (!result.ok) throw new Error(`1Password: ${result.error}`);
      return { password: result.value };
    }
    case 'command': {
      if (!conn.secretArgv?.length) return {};
      const result = await runSecretCommand(conn.secretArgv);
      if (!result.ok) throw new Error(`Command: ${result.error}`);
      return { password: result.value };
    }
    case 'aws-iam': {
      if (!conn.host) throw new Error('AWS IAM: this connection has no host to sign a token for.');
      const result = await awsIamToken({
        host: conn.host,
        port: conn.port ?? defaultPort(conn),
        user: conn.user,
        database: conn.database,
        region: conn.region,
        profile: conn.awsProfile,
      });
      if (!result.ok) throw new Error(result.error);
      return { password: result.password, user: result.user };
    }
  }
}
