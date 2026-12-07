import type { Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../../src/lib/dynamo';
import { forbidden } from '../../../src/lib/http';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/customerOffers/apply';
import { CustomerOfferState } from '../../../src/models/customerOffer';
import { OfferStatus } from '../../../src/models/offer';
import { SubscriptionStatus, UserRole } from '../../../src/models/user';
import {
  cancelled,
  customer,
  event,
  FUTURE,
  makeLocation,
  makeOffer,
  makePlace,
  PAST,
  partitionQuery,
} from './fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'customer-offers-apply', awsRequestId: 'test' } as Context;
const path = { id: 'p1', offerId: 'o1' };

const transactItems = (call = 0) =>
  ddbMock.commandCalls(TransactWriteCommand)[call].args[0].input.TransactItems ?? [];

describe('PATCH /places/{id}/offers/{offerId}/apply', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
    requireRole.mockResolvedValue({ user: customer });
    ddbMock.on(GetCommand).resolves({ Item: makeOffer() });
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(), makeLocation()] });
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it('creates an open application, with no code until the customer asks for one', async () => {
    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body).toMatchObject({
      offerId: 'o1',
      title: '10% off on pizzas',
      status: OfferStatus.ACTIVE,
      place: { id: 'p1', name: 'Pizzaria do Bairro', logo: 'https://example.com/logo.png' },
    });
    expect(body.id).toBeDefined();
    expect(body.appliedAt).toBeDefined();
    expect(body.code).toBeUndefined();
    expect(body.location).toBeUndefined();

    // any role may apply — the gate is the subscription
    expect(requireRole).toHaveBeenCalledWith(expect.anything(), Object.values(UserRole));
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: 'OFFER#o1',
      SK: 'METADATA',
    });

    const items = transactItems();
    expect(items).toHaveLength(2);
    const [open, application] = items;
    expect(open.Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(PK)',
      Item: { PK: 'USER#c1', SK: 'OPEN_OFFER#o1', customerOfferId: body.id, offerId: 'o1', placeId: 'p1' },
    });
    expect(application.Put?.ConditionExpression).toBeUndefined();
    expect(application.Put?.Item).toMatchObject({
      PK: 'USER#c1',
      SK: `CUSTOMER_OFFER#${body.id}`,
      GSI2PK: 'CUSTOMER_OFFER#USER#c1',
      GSI2SK: body.appliedAt,
      id: body.id,
      userId: 'c1',
      offerId: 'o1',
      placeId: 'p1',
      locationId: '',
      code: '',
      codeExpiresAt: '',
      status: CustomerOfferState.APPLIED,
      usedAt: '',
      usedBy: '',
    });
    expect(open.Put?.Item).not.toHaveProperty('code');
  });

  it('links a location offer to its location', async () => {
    ddbMock.on(GetCommand).resolves({ Item: makeOffer({ locationId: 'l1' }) });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(201);
    expect(JSON.parse(result.body).location).toEqual({
      id: 'l1',
      name: 'Centro',
      city: 'Belo Horizonte',
      state: 'MG',
    });
    expect(transactItems()[1].Put?.Item?.locationId).toBe('l1');
  });

  it.each([SubscriptionStatus.PENDING, SubscriptionStatus.NOT_APPLIED])(
    'returns 402 when the subscription is %s',
    async (subscriptionStatus) => {
      requireRole.mockResolvedValue({ user: { ...customer, subscriptionStatus } });

      const result = await handler(event(path), context);

      expect(result.statusCode).toBe(402);
      expect(ddbMock.calls()).toHaveLength(0);
    },
  );

  it('passes through the role check response', async () => {
    requireRole.mockResolvedValue({ response: forbidden('Profile not found') });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(403);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('returns 404 when the place does not exist', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [] });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe('Place not found');
  });

  it.each([
    ['is missing', undefined],
    ['belongs to another place', makeOffer({ placeId: 'p2' })],
  ])('returns 404 when the offer %s', async (_case, Item) => {
    ddbMock.on(GetCommand).resolves({ Item });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe('Offer not found');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['the place is unpublished', { published: false }, {}, [makeLocation()]],
    ['the offer is canceled', {}, { status: OfferStatus.CANCELED as const }, [makeLocation()]],
    ['the offer has expired', {}, { end: PAST }, [makeLocation()]],
    ['the offer has not started', {}, { start: FUTURE }, [makeLocation()]],
    ['its location is soft-deleted', {}, { locationId: 'l1' }, [makeLocation({ deleted: true })]],
    ['its location is missing', {}, { locationId: 'l1' }, []],
  ])('returns 400 OFFER_NOT_AVAILABLE when %s', async (_case, place, offer, locations) => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(place), ...locations] });
    ddbMock.on(GetCommand).resolves({ Item: makeOffer(offer) });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('OFFER_NOT_AVAILABLE');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('returns 409 when the caller already has an open application for the offer', async () => {
    ddbMock.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'None'));

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error).toBe('Offer already applied');
  });

  it('returns 400 when a path parameter is missing', async () => {
    const result = await handler(event({ id: 'p1' }), context);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'PATH_PARAMETER_REQUIRED', field: 'offerId' });
  });
});
