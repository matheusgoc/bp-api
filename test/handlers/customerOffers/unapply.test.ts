import type { Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../../src/lib/dynamo';

const requireRole = jest.fn();
jest.mock('../../../src/lib/access', () => ({
  requireRole: (...args: unknown[]) => requireRole(...args),
}));

import { handler } from '../../../src/handlers/customerOffers/unapply';
import { CustomerOfferState } from '../../../src/models/customerOffer';
import { SubscriptionStatus, UserRole } from '../../../src/models/user';
import { cancelled, customer, event, makeOpenOffer } from './fixtures';

const ddbMock = mockClient(ddb);
const context = { functionName: 'customer-offers-unapply', awsRequestId: 'test' } as Context;
const path = { id: 'p1', offerId: 'o1' };

describe('PATCH /places/{id}/offers/{offerId}/unapply', () => {
  beforeEach(() => {
    ddbMock.reset();
    requireRole.mockReset();
    requireRole.mockResolvedValue({ user: customer });
    ddbMock.on(GetCommand).resolves({ Item: makeOpenOffer() });
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it('deletes the open application and its marker, leaving any code to expire', async () => {
    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ id: 'a1', offerId: 'o1' });
    expect(requireRole).toHaveBeenCalledWith(expect.anything(), Object.values(UserRole));
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: 'USER#c1',
      SK: 'OPEN_OFFER#o1',
    });

    const items = ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems ?? [];
    expect(items).toHaveLength(2);
    const [open, application] = items;
    expect(open.Delete).toMatchObject({
      Key: { PK: 'USER#c1', SK: 'OPEN_OFFER#o1' },
      ConditionExpression: 'customerOfferId = :id',
      ExpressionAttributeValues: { ':id': 'a1' },
    });
    expect(application.Delete).toMatchObject({
      Key: { PK: 'USER#c1', SK: 'CUSTOMER_OFFER#a1' },
      ConditionExpression: '#status = :applied',
      ExpressionAttributeValues: { ':applied': CustomerOfferState.APPLIED },
    });
  });

  it('lets a customer withdraw without an active subscription', async () => {
    requireRole.mockResolvedValue({
      user: { ...customer, subscriptionStatus: SubscriptionStatus.PENDING },
    });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(200);
  });

  it.each([
    ['has no open application for the offer', undefined],
    ['applied for it under another place', makeOpenOffer({ placeId: 'p2' })],
  ])('returns 404 when the caller %s', async (_case, Item) => {
    ddbMock.on(GetCommand).resolves({ Item });

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error).toBe('Offer not applied');
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('returns 409 when the code was validated in the meantime', async () => {
    ddbMock.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed'));

    const result = await handler(event(path), context);

    expect(result.statusCode).toBe(409);
  });
});
