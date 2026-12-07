import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE_NAME } from '../../../src/lib/dynamo';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/customerOffers/list';
import { CustomerOfferState } from '../../../src/models/customerOffer';
import { OfferStatus } from '../../../src/models/offer';
import { UserRole } from '../../../src/models/user';
import {
  customer,
  makeCustomerOffer,
  makeLocation,
  makeOffer,
  makePlace,
  PAST,
} from './fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'customer-offers-list', awsRequestId: 'test' } as Context;
const event = (query?: Record<string, string>) =>
  ({ queryStringParameters: query ?? null, headers: {}, requestContext: {} }) as unknown as APIGatewayProxyEvent;

const encodeCursor = (filter: string, key: Record<string, unknown>) =>
  Buffer.from(JSON.stringify({ filter, key })).toString('base64url');

const used = makeCustomerOffer({
  SK: 'CUSTOMER_OFFER#a2',
  id: 'a2',
  offerId: 'o2',
  locationId: 'l1',
  status: CustomerOfferState.USED,
  usedAt: '2024-03-02T00:00:00.000Z',
  usedBy: 'u1',
  createdAt: '2024-03-01T00:00:00.000Z',
});
const open = makeCustomerOffer();

describe('GET /profile/offers', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
    requireRole.mockResolvedValue({ user: customer });
    ddbMock.on(QueryCommand).resolves({ Items: [used, open] });
    ddbMock.on(BatchGetCommand).resolves({
      Responses: {
        [TABLE_NAME]: [
          makeOffer(),
          makeOffer({ PK: 'OFFER#o2', id: 'o2', locationId: 'l1', title: 'Free dessert' }),
          makePlace(),
          makeLocation(),
        ],
      },
    });
  });

  it("lists the caller's applications newest first, with their offers, places and locations", async () => {
    const result = await handler(event(), context);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data).toEqual([
      {
        id: 'a2',
        offerId: 'o2',
        title: 'Free dessert',
        discount: 10,
        status: 'used',
        place: { id: 'p1', name: 'Pizzaria do Bairro', logo: 'https://example.com/logo.png' },
        location: { id: 'l1', name: 'Centro', city: 'Belo Horizonte', state: 'MG' },
        appliedAt: '2024-03-01T00:00:00.000Z',
        usedAt: '2024-03-02T00:00:00.000Z',
      },
      {
        id: 'a1',
        offerId: 'o1',
        title: '10% off on pizzas',
        discount: 10,
        status: OfferStatus.ACTIVE,
        place: { id: 'p1', name: 'Pizzaria do Bairro', logo: 'https://example.com/logo.png' },
        appliedAt: '2024-02-01T00:00:00.000Z',
      },
    ]);
    expect(body.meta).toEqual({ take: 20, hasPreviousPage: false, hasNextPage: false, nextCursor: null });

    expect(requireRole).toHaveBeenCalledWith(expect.anything(), Object.values(UserRole));
    const query = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(query).toMatchObject({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': 'CUSTOMER_OFFER#USER#c1' },
      ScanIndexForward: false,
      Limit: 20,
    });

    // one batched read of the distinct offers, places and locations
    const batches = ddbMock.commandCalls(BatchGetCommand);
    expect(batches).toHaveLength(1);
    expect(batches[0].args[0].input.RequestItems?.[TABLE_NAME].Keys).toEqual([
      { PK: 'OFFER#o2', SK: 'METADATA' },
      { PK: 'PLACE#p1', SK: 'METADATA' },
      { PK: 'PLACE#p1', SK: 'LOCATION#l1' },
      { PK: 'OFFER#o1', SK: 'METADATA' },
    ]);
  });

  it.each([
    ['expired', makeOffer({ end: PAST }), [], OfferStatus.EXPIRED],
    ['canceled', makeOffer({ status: OfferStatus.CANCELED }), [], OfferStatus.CANCELED],
    [
      'canceled when its location is soft-deleted',
      makeOffer({ locationId: 'l1' }),
      [makeLocation({ deleted: true })],
      OfferStatus.CANCELED,
    ],
  ])('shows an open application as %s', async (_case, offer, locations, status) => {
    ddbMock.on(QueryCommand).resolves({
      Items: [makeCustomerOffer({ locationId: offer.locationId })],
    });
    ddbMock.on(BatchGetCommand).resolves({ Responses: { [TABLE_NAME]: [offer, makePlace(), ...locations] } });

    const result = await handler(event(), context);

    expect(JSON.parse(result.body).data[0].status).toBe(status);
  });

  it('skips an application whose offer is missing', async () => {
    ddbMock.on(BatchGetCommand).resolves({ Responses: { [TABLE_NAME]: [makeOffer(), makePlace()] } });

    const result = await handler(event(), context);

    expect(JSON.parse(result.body).data.map((item: { id: string }) => item.id)).toEqual(['a1']);
  });

  it('returns an empty page without the batched read', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await handler(event(), context);

    expect(JSON.parse(result.body).data).toEqual([]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it("issues a cursor tied to the caller's list, and resumes from it", async () => {
    const lastKey = { PK: 'USER#c1', SK: 'CUSTOMER_OFFER#a1', GSI2PK: 'CUSTOMER_OFFER#USER#c1', GSI2SK: 'x' };
    ddbMock.on(QueryCommand).resolves({ Items: [open], LastEvaluatedKey: lastKey });

    const first = JSON.parse((await handler(event({ take: '1' }), context)).body);
    expect(first.meta).toMatchObject({ take: 1, hasNextPage: true });
    const decoded = JSON.parse(Buffer.from(first.meta.nextCursor, 'base64url').toString('utf8'));
    expect(decoded).toEqual({ filter: 'CUSTOMER_OFFER#USER#c1', key: lastKey });

    const second = JSON.parse(
      (await handler(event({ take: '1', cursor: first.meta.nextCursor }), context)).body,
    );
    expect(second.meta.hasPreviousPage).toBe(true);
    expect(ddbMock.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey).toEqual(lastKey);
  });

  it("rejects a cursor issued for another user's list", async () => {
    const cursor = encodeCursor('CUSTOMER_OFFER#USER#c2', { PK: 'USER#c2' });

    const result = await handler(event({ cursor }), context);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('INVALID_CURSOR');
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it('rejects an invalid take', async () => {
    const result = await handler(event({ take: '0' }), context);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'PARAMETER_INVALID', field: 'take' });
  });
});
