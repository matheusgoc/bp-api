import type { Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, TABLE_NAME } from '../../../src/lib/dynamo';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/customerOffers/validate';
import { CustomerOfferState } from '../../../src/models/customerOffer';
import { OfferStatus } from '../../../src/models/offer';
import { PLACE_ACCESS_DENIED } from '../../../src/models/place';
import { SubscriptionStatus, UserRole } from '../../../src/models/user';
import {
  cancelled,
  event,
  liveCode,
  makeCustomerOffer,
  makeLocation,
  makeOffer,
  makeOfferCode,
  makePlace,
  makeUser,
  owner,
  PAST,
  partitionQuery,
} from './fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'customer-offers-validate', awsRequestId: 'test' } as Context;
const validate = (body: unknown = { code: '123456' }) => handler(event({ id: 'p1' }, body), context);

const batchResponse = (items: object[]) => ({ Responses: { [TABLE_NAME]: items } });
// the application holding the code being validated
const application = (overrides = {}) => makeCustomerOffer({ ...liveCode, ...overrides });

const CODE_NOT_FOUND = 'Code not found or expired';

describe('PATCH /places/{id}/codes/validate', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
    requireRole.mockResolvedValue({ user: owner });
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(), makeLocation()] });
    ddbMock.on(GetCommand).resolves({ Item: makeOfferCode() });
    ddbMock.on(BatchGetCommand).resolves(batchResponse([application(), makeOffer(), makeUser()]));
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it('marks the application and the code used, closes it, and returns the offer and the customer', async () => {
    const result = await validate();

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body).toMatchObject({
      code: '123456',
      customer: { id: 'c1', name: 'Maria' },
      offer: {
        id: 'a1',
        offerId: 'o1',
        title: '10% off on pizzas',
        status: 'used',
        place: { id: 'p1', name: 'Pizzaria do Bairro' },
      },
    });
    expect(body.offer.usedAt).toBeDefined();

    expect(requireRole).toHaveBeenCalledWith(expect.anything(), [UserRole.OWNER, UserRole.ADMIN]);
    // both reads are strongly consistent, so a code drawn a second ago is found
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      Key: { PK: 'OFFER_CODE#p1#123456', SK: 'METADATA' },
      ConsistentRead: true,
    });
    expect(ddbMock.commandCalls(BatchGetCommand)[0].args[0].input.RequestItems?.[TABLE_NAME]).toEqual({
      Keys: [
        { PK: 'USER#c1', SK: 'CUSTOMER_OFFER#a1' },
        { PK: 'OFFER#o1', SK: 'METADATA' },
        { PK: 'USER#c1', SK: 'METADATA' },
      ],
      ConsistentRead: true,
    });

    const items = ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems ?? [];
    expect(items).toHaveLength(3);
    const [applicationUpdate, open, reservation] = items;
    expect(applicationUpdate.Update).toMatchObject({
      Key: { PK: 'USER#c1', SK: 'CUSTOMER_OFFER#a1' },
      ConditionExpression: '#status = :applied AND #code = :code',
      ExpressionAttributeValues: {
        ':used': CustomerOfferState.USED,
        ':applied': CustomerOfferState.APPLIED,
        ':usedAt': body.offer.usedAt,
        ':usedBy': 'u1',
        ':code': '123456',
      },
    });
    // closing the open marker lets the customer apply again
    expect(open.Delete).toMatchObject({
      Key: { PK: 'USER#c1', SK: 'OPEN_OFFER#o1' },
      ConditionExpression: 'customerOfferId = :id',
      ExpressionAttributeValues: { ':id': 'a1' },
    });
    // marking the code used frees its number and makes a re-scan a 409
    expect(reservation.Update).toMatchObject({
      Key: { PK: 'OFFER_CODE#p1#123456', SK: 'METADATA' },
      UpdateExpression: 'SET usedAt = :usedAt',
      ConditionExpression: 'customerOfferId = :id AND expiresAt > :usedAt AND usedAt = :empty',
      ExpressionAttributeValues: { ':id': 'a1', ':usedAt': body.offer.usedAt, ':empty': '' },
    });
  });

  it('accepts a code with surrounding spaces', async () => {
    const result = await validate({ code: ' 123456 ' });

    expect(result.statusCode).toBe(200);
  });

  it('returns 400 when the code is missing', async () => {
    const result = await validate({});

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'FIELD_REQUIRED', field: 'code' });
  });

  it.each(['12345', '1234567', 'abcdef', 123456])('returns 400 for the code %p', async (code) => {
    const result = await validate({ code });

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'FIELD_INVALID', field: 'code' });
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('returns 403 when the caller does not own the place', async () => {
    requireRole.mockResolvedValue({ user: { id: 'u2', role: UserRole.OWNER } });

    const result = await validate();

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body).error).toBe(PLACE_ACCESS_DENIED);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('returns 404 when the place does not exist', async () => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [] });

    const result = await validate();

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe('Place not found');
  });

  it.each([
    ['was never drawn at the place', undefined],
    ['has expired', makeOfferCode({ expiresAt: PAST })],
  ])('returns 404 when the code %s', async (_case, Item) => {
    ddbMock.on(GetCommand).resolves({ Item });

    const result = await validate();

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe(CODE_NOT_FOUND);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['was withdrawn', [makeOffer(), makeUser()]],
    ['has a newer code', [application({ code: '654321' }), makeOffer(), makeUser()]],
  ])('returns 404 when the application %s', async (_case, items) => {
    ddbMock.on(BatchGetCommand).resolves(batchResponse(items));

    const result = await validate();

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe(CODE_NOT_FOUND);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['the code', [makeOfferCode({ usedAt: PAST })], [application(), makeOffer(), makeUser()]],
    ['the application', [makeOfferCode()], [application({ status: CustomerOfferState.USED }), makeOffer(), makeUser()]],
  ])('returns 409 when %s was already used', async (_case, [reservation], items) => {
    ddbMock.on(GetCommand).resolves({ Item: reservation });
    ddbMock.on(BatchGetCommand).resolves(batchResponse(items));

    const result = await validate();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error).toBe('Code already used');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['the offer is canceled', {}, makeOffer({ status: OfferStatus.CANCELED }), [makeLocation()]],
    ['the offer has expired', {}, makeOffer({ end: PAST }), [makeLocation()]],
    ['its location is soft-deleted', {}, makeOffer({ locationId: 'l1' }), [makeLocation({ deleted: true })]],
    ['the place is unpublished', { published: false }, makeOffer(), [makeLocation()]],
  ])('returns 400 OFFER_NOT_AVAILABLE when %s', async (_case, place, offer, locations) => {
    ddbMock.on(QueryCommand, partitionQuery).resolves({ Items: [makePlace(place), ...locations] });
    ddbMock.on(BatchGetCommand).resolves(batchResponse([application(), offer, makeUser()]));

    const result = await validate();

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('OFFER_NOT_AVAILABLE');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("returns 400 CUSTOMER_NOT_SUBSCRIBED when the customer's subscription isn't active", async () => {
    ddbMock.on(BatchGetCommand).resolves(
      batchResponse([
        application(),
        makeOffer(),
        makeUser({ subscriptionStatus: SubscriptionStatus.PENDING }),
      ]),
    );

    const result = await validate();

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('CUSTOMER_NOT_SUBSCRIBED');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it.each([
    ['validated at the same time', cancelled('ConditionalCheckFailed', 'None', 'ConditionalCheckFailed')],
    ['withdrawn at the same time', cancelled('ConditionalCheckFailed', 'ConditionalCheckFailed', 'None')],
    ['expired while validating', cancelled('None', 'None', 'ConditionalCheckFailed')],
  ])('returns 409 when the code is %s', async (_case, error) => {
    ddbMock.on(TransactWriteCommand).rejects(error);

    const result = await validate();

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error).toBe('Code already used or expired');
  });
});
