import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE_NAME } from '../../../src/lib/dynamo';

const verify = jest.fn();
jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: () => ({ verify }) },
}));

const findUserByExternalId = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  findUserByExternalId: (...args: unknown[]) => findUserByExternalId(...args),
}));

import { handler } from '../../../src/handlers/places/preview';
import { OfferStatus } from '../../../src/models/offer';
import { PlaceItem, PlaceStatus } from '../../../src/models/place';
import { makeLocation } from '../locations/fixtures';
import { FUTURE, liveOffersQuery, makeOffer, PAST, partitionQuery } from '../offers/fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'places-preview', awsRequestId: 'test' } as Context;
const event = (id: string, query?: Record<string, string>, authorization?: string) =>
  ({
    pathParameters: { id },
    queryStringParameters: query ?? null,
    headers: authorization ? { Authorization: authorization } : {},
  }) as unknown as APIGatewayProxyEvent;

const draftItem: PlaceItem = {
  PK: 'PLACE#1',
  SK: 'METADATA',
  GSI1SK: '2024-01-01T00:00:00.000Z',
  GSI2PK: 'PLACE',
  GSI2SK: '2024-01-01T00:00:00.000Z',
  id: '1',
  name: 'X',
  description: '',
  category: 'cat-1',
  photo: 'p',
  logo: '',
  draftPhoto: '',
  draftLogo: '',
  website: '',
  status: PlaceStatus.DRAFT,
  reason: '',
  published: false,
  ownerBy: ['u1'],
  createdAt: '2024-01-01T00:00:00.000Z',
  createdBy: 'user-1',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

const ids = (items: { id: string }[]) => items.map((item) => item.id);

describe('GET /places/{id}', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(QueryCommand, liveOffersQuery).resolves({ Items: [] });
  });

  it('returns pending draft images for the management view, and omits them when there are none', async () => {
    const drafts = {
      draftPhoto: 'http://localhost:9000/bp-api-local/places/1/photo-draft.jpg',
      draftLogo: 'http://localhost:9000/bp-api-local/places/1/logo-draft.png',
    };
    ddbMock
      .on(QueryCommand, partitionQuery)
      .resolvesOnce({ Items: [{ ...draftItem, ...drafts }] })
      .resolvesOnce({ Items: [draftItem] });

    const pending = JSON.parse((await handler(event('1'), context)).body);
    expect(pending).toMatchObject(drafts);

    const none = JSON.parse((await handler(event('1'), context)).body);
    expect(none.draftPhoto).toBeUndefined();
    expect(none.draftLogo).toBeUndefined();
  });

  it('returns a place regardless of published/status, with empty locations and offers', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [draftItem] });

    const result = await handler(event('1'), context);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.status).toBe(PlaceStatus.DRAFT);
    expect(body.locations).toEqual([]);
    expect(body.offers).toEqual([]);
    expect(
      ddbMock.commandCalls(QueryCommand, partitionQuery)[0].args[0].input.ExpressionAttributeValues,
    ).toEqual({ ':pk': 'PLACE#1' });
  });

  it('includes active locations sorted by createdAt and hides soft-deleted ones', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({
      Items: [
        makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#b', id: 'b', createdAt: '2024-02-01T00:00:00.000Z' }),
        makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#c', id: 'c', deleted: true }),
        makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#a', id: 'a', createdAt: '2024-01-15T00:00:00.000Z' }),
        draftItem,
      ],
    });

    const result = await handler(event('1'), context);

    const { locations } = JSON.parse(result.body);
    expect(locations.map((l: { id: string }) => l.id)).toEqual(['a', 'b']);
    expect(locations[0].deleted).toBeUndefined();
  });

  it('includes soft-deleted locations flagged as deleted with ?deleted=true', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({
      Items: [draftItem, makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#c', id: 'c', deleted: true })],
    });

    const result = await handler(event('1', { deleted: 'true' }), context);

    const { locations } = JSON.parse(result.body);
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ id: 'c', deleted: true });
  });

  it('follows pagination across the place partition', async () => {
    ddbMock
      .on(QueryCommand, partitionQuery)
      .resolvesOnce({ Items: [draftItem], LastEvaluatedKey: { PK: 'PLACE#1', SK: 'METADATA' } })
      .resolvesOnce({ Items: [makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#a', id: 'a' })] });

    const result = await handler(event('1'), context);

    expect(ddbMock.commandCalls(QueryCommand, partitionQuery)).toHaveLength(2);
    expect(JSON.parse(result.body).locations).toHaveLength(1);
  });

  it('lists visible place offers at the top level and location offers under their location', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({
      Items: [draftItem, makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#a', id: 'a' })],
    });
    ddbMock.on(QueryCommand, liveOffersQuery).resolves({
      Items: [
        makeOffer({ id: 'place-old', createdAt: '2024-01-01T00:00:00.000Z' }),
        makeOffer({ id: 'place-new', createdAt: '2024-03-01T00:00:00.000Z', end: FUTURE }),
        makeOffer({ id: 'location', locationId: 'a' }),
        makeOffer({ id: 'not-started', start: FUTURE }),
        makeOffer({ id: 'expired', end: PAST }),
        makeOffer({ id: 'canceled', status: OfferStatus.CANCELED }),
      ],
    });

    const result = await handler(event('1'), context);

    const body = JSON.parse(result.body);
    expect(ids(body.offers)).toEqual(['place-new', 'place-old']);
    expect(ids(body.locations[0].offers)).toEqual(['location']);
    // the parent already carries the place/location — nested offers omit them
    expect(body.offers[0].place).toBeUndefined();
    expect(body.locations[0].offers[0].location).toBeUndefined();
  });

  it('queries GSI1 for the live offers of the place', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [draftItem] });

    await handler(event('1'), context);

    const input = ddbMock.commandCalls(QueryCommand, liveOffersQuery)[0].args[0].input;
    expect(input.KeyConditionExpression).toBe('GSI1PK = :pk AND GSI1SK > :now');
    expect(input.ExpressionAttributeValues).toEqual({
      ':pk': 'OFFER#ACTIVE#PLACE#1',
      ':now': expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
  });

  describe('applied flag', () => {
    beforeEach(() => {
      verify.mockReset();
      findUserByExternalId.mockReset();
      ddbMock.on(QueryCommand, partitionQuery).resolves({
        Items: [draftItem, makeLocation({ PK: 'PLACE#1', SK: 'LOCATION#a', id: 'a' })],
      });
      ddbMock.on(QueryCommand, liveOffersQuery).resolves({
        Items: [
          makeOffer({ id: 'place-applied' }),
          makeOffer({ id: 'place-open' }),
          makeOffer({ id: 'location-applied', locationId: 'a' }),
        ],
      });
      ddbMock.on(BatchGetCommand).resolves({
        Responses: {
          [TABLE_NAME]: [
            { PK: 'USER#c1', SK: 'OPEN_OFFER#place-applied', offerId: 'place-applied' },
            { PK: 'USER#c1', SK: 'OPEN_OFFER#location-applied', offerId: 'location-applied' },
          ],
        },
      });
    });

    it('flags the offers the signed-in caller has an open application for', async () => {
      verify.mockResolvedValue({ sub: 'sub-c1' });
      findUserByExternalId.mockResolvedValue({ id: 'c1' });

      const result = await handler(event('1', undefined, 'Bearer token'), context);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.offers.map((o: { id: string; applied: boolean }) => [o.id, o.applied])).toEqual([
        ['place-applied', true],
        ['place-open', false],
      ]);
      expect(body.locations[0].offers[0]).toMatchObject({ id: 'location-applied', applied: true });

      expect(verify).toHaveBeenCalledWith('token');
      expect(findUserByExternalId).toHaveBeenCalledWith('sub-c1');
      expect(ddbMock.commandCalls(BatchGetCommand)[0].args[0].input.RequestItems?.[TABLE_NAME].Keys).toEqual([
        { PK: 'USER#c1', SK: 'OPEN_OFFER#place-applied' },
        { PK: 'USER#c1', SK: 'OPEN_OFFER#place-open' },
        { PK: 'USER#c1', SK: 'OPEN_OFFER#location-applied' },
      ]);
    });

    it('leaves the flag out for an anonymous caller', async () => {
      const result = await handler(event('1'), context);

      const body = JSON.parse(result.body);
      expect(body.offers[0]).not.toHaveProperty('applied');
      expect(verify).not.toHaveBeenCalled();
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });

    it('treats an invalid token as anonymous instead of failing', async () => {
      verify.mockRejectedValue(new Error('expired'));

      const result = await handler(event('1', undefined, 'Bearer expired'), context);

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body).offers[0]).not.toHaveProperty('applied');
      expect(findUserByExternalId).not.toHaveBeenCalled();
    });

    it('treats a caller without a profile as anonymous', async () => {
      verify.mockResolvedValue({ sub: 'sub-x' });
      findUserByExternalId.mockResolvedValue(undefined);

      const result = await handler(event('1', undefined, 'Bearer token'), context);

      expect(JSON.parse(result.body).offers[0]).not.toHaveProperty('applied');
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });
  });

  it('returns 404 when the place METADATA item is missing', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [] });

    const result = await handler(event('missing'), context);
    expect(result.statusCode).toBe(404);
  });
});
