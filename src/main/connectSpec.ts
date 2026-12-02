// A `Connection` plus a credential, as the `ConnectSpec` a connection host
// is handed. Split out of credentials.ts so that `node dist/mcp/headless.js`
// — which has no keychain, no 1Password and no tunnels, and so cannot use
// credentials.ts — still builds exactly the spec the app builds.
//
// Electron-free: src/db/noElectron.test.ts walks the headless entry's
// imports and reaches this file.

import fs from 'node:fs';
import path from 'node:path';
import type { Connection } from '../shared/types';
import type { ConnectSpec } from '../db/adapter';

/// The file electron-builder's `extraResources` puts next to the app.
const RDS_BUNDLE = 'rds-global-bundle.pem';

/// Where Amazon's RDS CA bundle is on this machine, or undefined when this
/// build did not ship one.
///
/// Resolved here, in main, and handed to the connection host as a path in
/// the spec: the host may be plain node (`overdb serve --mcp`), where
/// neither `process.resourcesPath` nor anything else Electron knows is
/// there to ask. Packaged, the bundle sits in the app's resources folder;
/// in a dev checkout, and for the headless entry run from one, it is the
/// repo's own resources/ two levels above dist/main. Checked for existence
/// so a missing file costs the bundle, not the connection.
export function rdsCaBundlePath(
  resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
  here: string = __dirname,
): string | undefined {
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, RDS_BUNDLE)] : []),
    path.join(here, '..', '..', 'resources', RDS_BUNDLE),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

export function defaultPort(conn: Connection): number {
  return conn.engine === 'mysql' ? 3306 : 5432;
}

export function specFor(
  conn: Connection,
  credential: { password?: string; user?: string },
  opts: { readOnly?: boolean } = {},
): ConnectSpec {
  const spec: ConnectSpec = {
    engine: conn.engine,
    host: conn.host,
    port: conn.port,
    // MySQL has no schema/database distinction, so a connection's
    // defaultSchema IS its database — but the form lets you set one
    // without the other, and `defaultSchema` below only reaches postgres,
    // as searchPath. A mysql connection saved with an empty database and a
    // defaultSchema therefore came up on no database at all: every
    // unqualified statement failed with "No database selected" while the
    // picker showed the schema you had chosen. Same engine mapping as the
    // supervisor's applyChosenSchema — postgres gets a search path,
    // dynamodb a region, everything else a database.
    database: conn.engine === 'mysql' ? conn.database || conn.defaultSchema : conn.database,
    // Redshift's IAM path issues a temporary user as well as a password,
    // and it is not the one in the form: `IAM:alice`, not `alice`. Using
    // the typed name there fails with a message about the password.
    user: credential.user ?? conn.user,
    password: credential.password,
    ssl: conn.ssl,
    ...(conn.tlsServerName ? { tlsServerName: conn.tlsServerName } : {}),
    // Every spec carries it; src/db/tls.ts trusts it only for an RDS or
    // Redshift host that has no CA file of its own.
    awsCaBundle: rdsCaBundlePath(),
    sslRootCert: conn.sslRootCert,
    sslCert: conn.sslCert,
    sslKey: conn.sslKey,
    file: conn.file,
    region: conn.region,
    profile: conn.awsProfile,
    tableFilter: conn.tableFilter,
    searchPath: conn.defaultSchema ? [conn.defaultSchema] : undefined,
    readOnly: opts.readOnly ?? true,
    statementTimeoutMs: statementTimeoutFor(conn),
  };

  // An IAM token is a bearer credential with a fifteen-minute life, sitting
  // in the password field. Sending one over a plaintext socket hands it to
  // anyone on the path. This is not a preference, so it is not a checkbox:
  // the connection is encrypted or the token is not sent.
  //
  // The floor is `require`, not verify-full. A saved IAM connection that
  // works today may be MySQL through an SSH tunnel, a CNAME or bare IP in
  // front of the instance, or a China-region host, and verifying the name
  // would break every one of them on upgrade. New IAM connections start at
  // verify-full from the form's defaults; a mode the user chose, `require`
  // or stricter, is left exactly as they set it. `prefer` is not a mode
  // here, but an imported record can still carry it, and it means plaintext
  // is acceptable, so it is upgraded too.
  if (conn.secretSource === 'aws-iam' && (!spec.ssl || spec.ssl === 'disable' || (spec.ssl as string) === 'prefer')) {
    spec.ssl = 'require';
  }

  return spec;
}

/// Timeouts follow the environment, a small place the env-first model pays
/// off: a runaway query on your laptop is an annoyance, and on prod it is
/// an incident.
export function statementTimeoutFor(conn: Connection): number | null {
  switch (conn.env) {
    case 'local':
      return null;
    case 'prod':
      return 30_000;
    default:
      return 60_000;
  }
}
