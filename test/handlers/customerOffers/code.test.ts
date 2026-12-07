import type { Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../../src/lib/dynamo';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/customerOffers/code';
import {
  CustomerOfferState,
  OFFER_CODE_FREE_CONDITION,
  OFFER_CODE_TTL_MS,
} from '../../../src/models/customerOffer';
import { OfferStatus } from '../../../src/models/offer';
import { SubscriptionStatus } from '../../../src/models/user';
import {
  cancelled,
  customer,
  event,
  FUTURE,
  liveCode,
  makeCustomerOffer,
  makeLocation,
  makeOffer,
  makePlace,
  PAST,
  partitionQuery,
} from './fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'customer-offers-code', awsRequestId: 'test' } as Context;

const applicationKey = { PK: 'USER#c1', SK: 'CUSTOMER_OFFER#a1' };
const offerKey = { PK: 'OFFER#o1', SK: 'METADATA' };

const application = (overrides = {}) => makeCustomerOffer({ locationId: 'l1', ...overrides });
const transactItems = (call = 0) =>
  ddbMock.commandCalls(TransactWriteCommand)[call].args[0].input.TransactItems ?? [];
const request = () => handler(event({ id: 'a1' }), context);

describe('GET /profile/offers/{id}', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
    requireRole.mockResolvedValue({ user: customer });
    ddbMock.on(GetCommand, { Key: applicationKey }).resolves({ Item: application(liveCode) });
    ddbMock.on(GetCommand, { Key: offerKey }).resolves({ Item: makeOffer({ locationId: 'l1' }) });
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(), makeLocation()] });
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it('returns the live code, its expiry and the offer, without drawing a new one', async () => {
    const result = await request();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      code: '123456',
      expiresAt: FUTURE,
      offer: {
        id: 'a1',
        offerId: 'o1',
        title: '10% off on pizzas',
        discount: 10,
        status: OfferStatus.ACTIVE,
        place: { id: 'p1', name: 'Pizzaria do Bairro', logo: 'https://example.com/logo.png' },
        location: { id: 'l1', name: 'Centro', city: 'Belo Horizonte', state: 'MG' },
        appliedAt: '2024-02-01T00:00:00.000Z',
      },
    });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    // read from the caller's own partition, strongly consistent
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      Key: applicationKey,
      ConsistentRead: true,
    });
  });

  it('draws a code valid for one minute when the application has none', async () => {
    ddbMock.on(GetCommand, { Key: applicationKey }).resolves({ Item: application() });

    const before = Date.now();
    const result = await request();

    expect(result.statusCode).toBe(200);
    const { code, expiresAt } = JSON.parse(result.body);
    expect(code).toMatch(/^\d{6}$/);
    const ttlMs = Date.parse(expiresAt) - before;
    expect(ttlMs).toBeGreaterThanOrEqual(OFFER_CODE_TTL_MS);
    expect(ttlMs).toBeLessThan(OFFER_CODE_TTL_MS + 5_000);

    const [reservation, update] = transactItems();
    expect(reservation.Put).toMatchObject({
      ConditionExpression: OFFER_CODE_FREE_CONDITION,
      ExpressionAttributeValues: { ':empty': '' },
      Item: {
        PK: `OFFER_CODE#p1#${code}`,
        SK: 'METADATA',
        code,
        placeId: 'p1',
        offerId: 'o1',
        userId: 'c1',
        customerOfferId: 'a1',
        expiresAt,
        ttl: Math.ceil(Date.parse(expiresAt) / 1000),
        usedAt: '',
      },
    });
    expect(update.Update).toMatchObject({
      Key: applicationKey,
      UpdateExpression: 'SET #code = :code, codeExpiresAt = :expiresAt, updatedAt = :now',
      ConditionExpression: '#status = :applied AND #code = :previous',
      ExpressionAttributeValues: {
        ':code': code,
        ':expiresAt': expiresAt,
        ':applied': CustomerOfferState.APPLIED,
        ':previous': '',
      },
    });
  });

  it('replaces an expired code with a new one', async () => {
    ddbMock
      .on(GetCommand, { Key: applicationKey })
      .resolves({ Item: application({ code: '654321', codeExpiresAt: PAST }) });

    const result = await request();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).expiresAt).not.toBe(PAST);
    expect(transactItems()[1].Update?.ExpressionAttributeValues?.[':previous']).toBe('654321');
  });

  it('draws again when the number is live elsewhere at the place', async () => {
    ddbMock.on(GetCommand, { Key: applicationKey }).resolves({ Item: application() });
    ddbMock
      .on(TransactWriteCommand)
      .rejectsOnce(cancelled('ConditionalCheckFailed', 'None'))
      .resolves({});

    const result = await request();

    expect(result.statusCode).toBe(200);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
  });

  it('returns the code a concurrent request for the same application just drew', async () => {
    ddbMock
      .on(GetCommand, { Key: applicationKey })
      .resolvesOnce({ Item: application() })
      .resolves({ Item: application({ code: '777777', codeExpiresAt: FUTURE }) });
    ddbMock.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed'));

    const result = await request();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ code: '777777', expiresAt: FUTURE });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('returns 409 when the code was validated while drawing a new one', async () => {
    ddbMock
      .on(GetCommand, { Key: applicationKey })
      .resolvesOnce({ Item: application() })
      .resolves({ Item: application({ status: CustomerOfferState.USED }) });
    ddbMock.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed'));

    const result = await request();

    expect(result.statusCode).toBe(409);
  });

  it('gives up after five draws without a free number', async () => {
    ddbMock.on(GetCommand, { Key: applicationKey }).resolves({ Item: application() });
    ddbMock.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'None'));

    const result = await request();

    expect(result.statusCode).toBe(500);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(5);
  });

  it('returns 409 once the application is used', async () => {
    ddbMock
      .on(GetCommand, { Key: applicationKey })
      .resolves({ Item: application({ ...liveCode, status: CustomerOfferState.USED }) });

    const result = await request();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error).toBe('Offer already used');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['the place is unpublished', { published: false }, {}, [makeLocation()]],
    ['the offer is canceled', {}, { status: OfferStatus.CANCELED as const }, [makeLocation()]],
    ['the offer has expired', {}, { end: PAST }, [makeLocation()]],
    ['its location is soft-deleted', {}, {}, [makeLocation({ deleted: true })]],
  ])('returns 400 OFFER_NOT_AVAILABLE when %s', async (_case, place, offer, locations) => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(place), ...locations] });
    ddbMock.on(GetCommand, { Key: offerKey }).resolves({ Item: makeOffer({ locationId: 'l1', ...offer }) });

    const result = await request();

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('OFFER_NOT_AVAILABLE');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('returns 402 when the subscription is not active', async () => {
    requireRole.mockResolvedValue({ user: { ...customer, subscriptionStatus: SubscriptionStatus.PENDING } });

    const result = await request();

    expect(result.statusCode).toBe(402);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('returns 404 when the caller has no such application', async () => {
    ddbMock.on(GetCommand, { Key: applicationKey }).resolves({});

    const result = await request();

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe('Offer not applied');
  });
});
