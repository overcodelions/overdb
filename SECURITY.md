# Security Policy

## Reporting a vulnerability

If you find a security issue in overdb, please report it privately:

- **GitHub:** open a [private security advisory](https://github.com/overcodelions/overdb/security/advisories/new) on this repository.

Please include enough detail to reproduce. overdb is a desktop client that holds database credentials and connects directly to databases you point it at, so reports about **credential exfiltration**, **connections to unintended hosts**, **unintended writes to a read-only or unarmed connection**, path-escape, and command-injection are especially welcome.

We'll acknowledge within a few days and keep you posted while we work on a fix.

## Out of scope

- Bugs in `claude`, `codex`, `gemini`, `op`, or other third-party CLIs overdb shells out to — please report those upstream.
- Bugs in the `pg`, `mysql2`, or `node:sqlite` drivers themselves — likewise upstream.
- Issues that require an attacker to already have local code execution as the user running overdb.

## How overdb handles credentials

- Passwords are encrypted with the OS keychain via Electron's `safeStorage` and stored separately from the rest of the app state. Where no keychain is available the fallback is disclosed in the UI, not silent.
- **The renderer cannot read a secret.** There is a channel to set one and no channel to get one; a connection record holds a key, never a password. This is enforced by a test that fails the build if any IPC return type, or any event main pushes to the window, mentions a credential.
- Passwords are resolved in the main process and handed straight to that connection's own child process. They never go to the renderer.
- A stored password is bound to the endpoint it was saved for: engine, host, port and user. Change any of them and overdb asks for the password again rather than sending the old one to a new server. Changing the environment, host, port or database also switches writes and agent exposure off for that connection, so a record pointed somewhere new starts read-only.
- 1Password references (`op://…`) are stored as references and resolved at connect time, so the secret is never copied into overdb's store.
- Driver errors are scrubbed against known credential values before they are logged or shown, because Postgres and MySQL both echo connection parameters into error text.
- Hosted connection records (the headless MCP server) can only read environment variables named `OVERDB_SECRET_*` or listed in `OVERDB_ALLOWED_SECRET_ENV`. A record cannot name `AWS_SECRET_ACCESS_KEY` or any other variable in the server's environment and have it sent to a host of its choosing.
- Local database copies get a random admin password before their first start; none is left on a default or empty password.

## What overdb sends where

- Every query runs directly against the database you selected, from an isolated child process. No data leaves your machine through overdb itself.
- AI features pipe a prompt to whichever CLI you select, on stdin. One-shot calls run the CLI with no tools at all; the schema investigation gets only read-only file tools, confined to the repositories you chose. That CLI inherits your shell environment (so any `*_API_KEY` / `*_TOKEN` vars in your shell are visible to it) and sends the prompt according to that tool's own terms and configuration.
- Prompts can include your question, recent AI conversation, schema identifiers/types/constraints, editor or failed SQL, server error text, and query-plan statistics. Query result rows and bound parameter values are not intentionally included. SQL literals and values echoed in server errors are not redacted, so review sensitive SQL before invoking an AI action.

## Network

- Aurora, Redshift and CockroachDB connections default to `verify-full`: encrypted, and the server's certificate checked against its host name. The Amazon RDS CA bundle ships with the app, so that works without any setup.
- `require` encrypts but does not authenticate the server. Anyone able to intercept the connection can present their own certificate. Use `verify-full` wherever the server's CA is available.

## Updates

- macOS builds update themselves in the background; Squirrel.Mac refuses an update that is not signed with the same Developer ID.
- On Windows and Linux, updates are announced, not installed automatically: the builds are not signed yet, so nothing could verify an update before running it. The app links to the release page instead.

## Read-only boundaries

- Postgres and MySQL use read-only transactions, and SQLite uses the driver's read-only mode.
- A read-only transaction stops writes to tables, not every side effect. `pg_terminate_backend`, `dblink`, `lo_export`, advisory locks and similar functions all run inside one. The agent `query` tool refuses a list of them, but a list is not a boundary. **The durable protection is a read-only database role**: give overdb, and above all any connection exposed to an agent, a user that can only `SELECT`.
- EXPLAIN runs a single statement only, inside a read-only transaction.
- DynamoDB has no server-side read-only session. overdb blocks non-`SELECT` PartiQL locally and fails closed on unknown statements, but the durable protection is a read-only IAM policy on the credentials.

## Known limitations

- `ELECTRON_RUN_AS_NODE` stays enabled, because the background helper starts the app binary as plain Node. Code that can set that variable can already run as you, which is out of scope above.
