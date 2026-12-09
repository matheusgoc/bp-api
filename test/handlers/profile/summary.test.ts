import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand, QueryCommand, QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE_NAME } from '../../../src/lib/dynamo';
import { forbidden } from '../../../src/lib/http';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/profile/summary';
import { OfferStatus } from '../../../src/models/offer';
import { PlaceItem, PlaceStatus } from '../../../src/models/place';
import { UserRole } from '../../../src/models/user';
import { FUTURE, makeLocation, makeOffer, makePlace, PAST } from '../offers/fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'profile-summary', awsRequestId: 'test' } as Context;
const event = { headers: {}, requestContext: {} } as unknown as APIGatewayProxyEvent;

const owner = { id: 'u1', role: UserRole.OWNER };
const admin = { id: 'admin', role: UserRole.ADMIN };

const place = (id: string, overrides: Partial<PlaceItem> = {}) =>
  makePlace({ PK: `PLACE#${id}`, id, ...overrides });

// the caller's (u1) ownership index item pointing at a place
const ownership = (placeId: string) => ({
  PK: 'USER#u1',
  SK: `PLACE#2024-01-01T00:00:00.000Z#${placeId}`,
  placeId,
  userId: 'u1',
});

// every Query is told apart by its :pk — the ownership items (USER#u1), the admin's catalog
// (PLACE), a place's offers (OFFER#PLACE#<id>) or its partition (PLACE#<id>)
const answerQueries = (items: Record<string, object[]>) =>
  ddbMock
    .on(QueryCommand)
    .callsFake((input: QueryCommandInput) => ({
      Items: items[String(input.ExpressionAttributeValues?.[':pk'])] ?? [],
    }));

// BatchGetCommand answers whatever keys it's asked for, from the given places
const answerBatchGets = (places: PlaceItem[]) =>
  ddbMock.on(BatchGetCommand).callsFake((input) => ({
    Responses: {
      [TABLE_NAME]: (input.RequestItems?.[TABLE_NAME]?.Keys ?? [])
        .map((key: Record<string, unknown>) => places.find((item) => item.PK === key.PK))
        .filter(Boolean),
    },
  }));

const queriedPks = () =>
  ddbMock
    .commandCalls(QueryCommand)
    .map((call) => call.args[0].input.ExpressionAttributeValues?.[':pk']);

describe('GET /profile/summary', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
  });

  it("sums the owner's places and their offers across places", async () => {
    requireRole.mockResolvedValue({ user: owner });
    const p1 = place('p1', { published: true, status: PlaceStatus.REVIEWING });
    const p2 = place('p2', { published: false, status: PlaceStatus.DRAFT });
    const p3 = place('p3', { published: false, status: PlaceStatus.REVIEWING });
    answerQueries({
      'USER#u1': [ownership('p1'), ownership('p2'), ownership('p3')],
      'OFFER#PLACE#p1': [
        makeOffer({ id: 'a' }),
        makeOffer({ id: 'b', status: OfferStatus.CANCELED }),
        makeOffer({ id: 'c', end: PAST }), // expired
      ],
      'OFFER#PLACE#p2': [
        makeOffer({ id: 'd', placeId: 'p2', start: PAST, end: FUTURE }),
        makeOffer({ id: 'e', placeId: 'p2', start: FUTURE }), // not started yet
      ],
    });
    answerBatchGets([p1, p2, p3]);

    const result = await handler(event, context);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      places: { total: 3, active: 1, inactive: 2, reviewing: 2 },
      offers: { total: 5, active: 2, inactive: 3 },
    });
    expect(requireRole).toHaveBeenCalledWith(event, [UserRole.OWNER, UserRole.ADMIN]);
    // only place-level offers, so no partition is read
    expect(queriedPks().sort()).toEqual([
      'OFFER#PLACE#p1',
      'OFFER#PLACE#p2',
      'OFFER#PLACE#p3',
      'USER#u1',
    ]);
  });

  it('skips missing places and places whose ownerBy no longer lists the owner', async () => {
    requireRole.mockResolvedValue({ user: owner });
    const p1 = place('p1');
    const stale = place('p2', { ownerBy: ['someone-else'] });
    answerQueries({
      'USER#u1': [ownership('p1'), ownership('p2'), ownership('gone')],
      'OFFER#PLACE#p1': [makeOffer()],
      'OFFER#PLACE#p2': [makeOffer({ placeId: 'p2' })],
    });
    answerBatchGets([p1, stale]);

    const result = await handler(event, context);

    expect(JSON.parse(result.body)).toEqual({
      places: { total: 1, active: 1, inactive: 0, reviewing: 0 },
      offers: { total: 1, active: 1, inactive: 0 },
    });
    expect(queriedPks()).not.toContain('OFFER#PLACE#p2');
    expect(queriedPks()).not.toContain('OFFER#PLACE#gone');

    const keys = ddbMock.commandCalls(BatchGetCommand)[0].args[0].input.RequestItems![TABLE_NAME]
      .Keys;
    expect(keys).toEqual([
      { PK: 'PLACE#p1', SK: 'METADATA' },
      { PK: 'PLACE#p2', SK: 'METADATA' },
      { PK: 'PLACE#gone', SK: 'METADATA' },
    ]);
  });

  it('counts a visible offer of a soft-deleted location as inactive, reading only the partitions needed', async () => {
    requireRole.mockResolvedValue({ user: owner });
    const p1 = place('p1');
    const p2 = place('p2');
    const p3 = place('p3');
    answerQueries({
      'USER#u1': [ownership('p1'), ownership('p2'), ownership('p3')],
      'OFFER#PLACE#p1': [
        makeOffer({ id: 'a', locationId: 'l1' }), // live location
        makeOffer({ id: 'b', locationId: 'l2' }), // deleted location
      ],
      'PLACE#p1': [
        p1,
        makeLocation({ SK: 'LOCATION#l1', id: 'l1' }),
        makeLocation({ SK: 'LOCATION#l2', id: 'l2', deleted: true }),
      ],
      // a location offer that's canceled anyway: no partition needed
      'OFFER#PLACE#p2': [
        makeOffer({ id: 'c', placeId: 'p2', locationId: 'l3', status: OfferStatus.CANCELED }),
      ],
      'OFFER#PLACE#p3': [makeOffer({ id: 'd', placeId: 'p3' })],
    });
    answerBatchGets([p1, p2, p3]);

    const result = await handler(event, context);

    expect(JSON.parse(result.body).offers).toEqual({ total: 4, active: 2, inactive: 2 });
    const partitionPks = queriedPks().filter((pk) => String(pk).startsWith('PLACE#'));
    expect(partitionPks).toEqual(['PLACE#p1']);
  });

  it('summarizes the whole catalog for an admin, owned or not', async () => {
    requireRole.mockResolvedValue({ user: admin });
    answerQueries({
      PLACE: [
        place('p1', { ownerBy: ['u1'] }),
        place('p2', { published: false, ownerBy: [] }),
      ],
      'OFFER#PLACE#p1': [makeOffer()],
      'OFFER#PLACE#p2': [makeOffer({ placeId: 'p2', status: OfferStatus.CANCELED })],
    });

    const result = await handler(event, context);

    expect(JSON.parse(result.body)).toEqual({
      places: { total: 2, active: 1, inactive: 1, reviewing: 0 },
      offers: { total: 2, active: 1, inactive: 1 },
    });
    const catalogQuery = ddbMock
      .commandCalls(QueryCommand)
      .find((call) => call.args[0].input.ExpressionAttributeValues?.[':pk'] === 'PLACE');
    expect(catalogQuery?.args[0].input).toMatchObject({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
    });
    expect(queriedPks().sort()).toEqual(['OFFER#PLACE#p1', 'OFFER#PLACE#p2', 'PLACE']);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it('is all zeros for an owner with no places', async () => {
    requireRole.mockResolvedValue({ user: owner });
    answerQueries({});

    const result = await handler(event, context);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      places: { total: 0, active: 0, inactive: 0, reviewing: 0 },
      offers: { total: 0, active: 0, inactive: 0 },
    });
    expect(queriedPks()).toEqual(['USER#u1']);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it('passes through the role check response', async () => {
    requireRole.mockResolvedValue({ response: forbidden() });

    const result = await handler(event, context);

    expect(result.statusCode).toBe(403);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it('returns 500 when DynamoDB fails', async () => {
    requireRole.mockResolvedValue({ user: owner });
    ddbMock.on(QueryCommand).rejects(new Error('boom'));

    const result = await handler(event, context);

    expect(result.statusCode).toBe(500);
  });
});
