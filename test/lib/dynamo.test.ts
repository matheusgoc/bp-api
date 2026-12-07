import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand } from '@aws-sdk/lib-dynamodb';
import { batchGetAll, ddb, TABLE_NAME } from '../../src/lib/dynamo';

const ddbMock = mockClient(ddb);

describe('batchGetAll', () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it('re-sends unprocessed keys until every key is answered', async () => {
    const keys = [
      { PK: 'PLACE#1', SK: 'METADATA' },
      { PK: 'PLACE#2', SK: 'METADATA' },
    ];
    ddbMock
      .on(BatchGetCommand)
      .resolvesOnce({
        Responses: { [TABLE_NAME]: [{ id: '1' }] },
        UnprocessedKeys: { [TABLE_NAME]: { Keys: [keys[1]] } },
      })
      .resolvesOnce({ Responses: { [TABLE_NAME]: [{ id: '2' }] } });

    const items = await batchGetAll(keys);

    expect(items).toEqual([{ id: '1' }, { id: '2' }]);
    const calls = ddbMock.commandCalls(BatchGetCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1].args[0].input.RequestItems?.[TABLE_NAME].Keys).toEqual([keys[1]]);
  });

  it('splits more than 100 keys into batches of 100', async () => {
    const keys = Array.from({ length: 150 }, (_, i) => ({ PK: `OFFER#${i}`, SK: 'METADATA' }));
    ddbMock
      .on(BatchGetCommand)
      .resolvesOnce({ Responses: { [TABLE_NAME]: [{ id: 'first' }] } })
      .resolvesOnce({ Responses: { [TABLE_NAME]: [{ id: 'second' }] } });

    const items = await batchGetAll(keys);

    expect(items).toEqual([{ id: 'first' }, { id: 'second' }]);
    const calls = ddbMock.commandCalls(BatchGetCommand);
    expect(calls.map((call) => call.args[0].input.RequestItems?.[TABLE_NAME].Keys)).toEqual([
      keys.slice(0, 100),
      keys.slice(100),
    ]);
  });

  it('reads strongly consistent only when asked', async () => {
    const keys = [{ PK: 'PLACE#1', SK: 'METADATA' }];
    ddbMock.on(BatchGetCommand).resolves({ Responses: { [TABLE_NAME]: [{ id: '1' }] } });

    await batchGetAll(keys);
    await batchGetAll(keys, { consistentRead: true });

    const requests = ddbMock
      .commandCalls(BatchGetCommand)
      .map((call) => call.args[0].input.RequestItems?.[TABLE_NAME]);
    expect(requests[0]).toEqual({ Keys: keys });
    expect(requests[1]).toEqual({ Keys: keys, ConsistentRead: true });
  });
});
