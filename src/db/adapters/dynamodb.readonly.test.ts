import { describe, expect, it } from 'vitest';
import { DynamoAdapter } from './dynamodb';

/// A client that records every ExecuteStatement it is sent and answers it
/// with nothing. The describe is refused, so the adapter works without a
/// key schema — the case where it knows least.
function recordingClient() {
  const executed: Array<Record<string, unknown>> = [];
  return {
    executed,
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      if (name === 'ExecuteStatementCommand') {
        executed.push(command.input);
        return { Items: [] };
      }
      if (name === 'ListTablesCommand') return { TableNames: ['acme_orders'] };
      throw new Error(`not in this test: ${name}`);
    },
  };
}

function adapterOn(client: unknown, readOnly: boolean): DynamoAdapter {
  const adapter = new DynamoAdapter();
  Object.assign(adapter as unknown as Record<string, unknown>, {
    client,
    spec: { engine: 'dynamodb', readOnly, statementTimeoutMs: null },
  });
  return adapter;
}

describe('DynamoDB on a read-only connection', () => {
  it('refuses a write disguised by a comment, without sending it', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client, true);
    const disguised = `/*--*/UPDATE "acme_orders" SET a = '\n*/ select' WHERE pk = 'k'`;
    await expect(adapter.stream(disguised)).rejects.toThrow(/read-only/);
    expect(client.executed).toEqual([]);
  });

  it('runs a read with a comment, sending the statement it classified', async () => {
    // `-- note` above a SELECT is how people keep their queries; refusing
    // it broke them. What goes to AWS is the comment-free text the check
    // read, so the two cannot disagree.
    const client = recordingClient();
    const adapter = adapterOn(client, true);
    await adapter.stream(`-- acme note\nSELECT * FROM "acme_orders" /* why */ WHERE pk = '--k'`, [], { maxRows: 5 });
    expect(client.executed).toHaveLength(1);
    expect(client.executed[0]).toMatchObject({ Limit: 5 });
    expect(client.executed[0].Statement).not.toMatch(/acme note|why/);
    expect(client.executed[0].Statement).toContain(`pk = '--k'`);
  });

  it('refuses a write behind a leading comment', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client, true);
    await expect(adapter.stream(`-- just a note\nDELETE FROM "acme_orders" WHERE pk = 'k'`)).rejects.toThrow(/DELETE/);
    expect(client.executed).toEqual([]);
  });

  it('sends a Limit with every read, so a misread write fails at AWS', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client, true);
    await adapter.stream(`SELECT * FROM "acme_orders" WHERE pk = 'k'`, [], { maxRows: 50 });
    expect(client.executed[0]).toMatchObject({ Limit: 50 });
  });

  it('sends no Limit with an armed write, which the API would reject', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client, true);
    await adapter.stream(`UPDATE "acme_orders" SET a = 1 WHERE pk = 'k'`, [], { write: true });
    expect(client.executed[0].Limit).toBeUndefined();
  });

  it('leaves a comment alone on a read-write connection', async () => {
    const client = recordingClient();
    const adapter = adapterOn(client, false);
    await adapter.stream(`SELECT * FROM "acme_orders" -- fine here`, [], { maxRows: 10 });
    expect(client.executed[0]).toMatchObject({ Limit: 10 });
  });
});
