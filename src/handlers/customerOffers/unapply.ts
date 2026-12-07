import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { conditionFailedAt, ddb, TABLE_NAME } from '../../lib/dynamo';
import { badRequest, conflict, json, notFound, serverError } from '../../lib/http';
import { logger } from '../../lib/powertools';
import {
  customerOfferKey,
  CustomerOfferState,
  OpenOfferItem,
  openOfferKey,
} from '../../models/customerOffer';
import { UserRole } from '../../models/user';

/**
 * Unapply for Offer
 * PATCH /places/{id}/offers/{offerId}/unapply (Cognito-protected, any user)
 * 
 * Withdraws the caller's open application for the offer
 * deletes it with its open marker
 * 
 * A code it may hold is left to expire and validate rejects it meanwhile since its application is gone
 * Used applications stay in the history and can't be withdrawn.
 * No subscription gate, so a customer can always withdraw.
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const placeId = event.pathParameters?.id;
  const offerId = event.pathParameters?.offerId;
  if (!placeId) return badRequest('PATH_PARAMETER_REQUIRED', 'id');
  if (!offerId) return badRequest('PATH_PARAMETER_REQUIRED', 'offerId');

  try {
    const access = await requireRole(event, Object.values(UserRole));
    if ('response' in access) return access.response;
    const { user } = access;

    const result = await ddb.send(
      new GetCommand({ TableName: TABLE_NAME, Key: openOfferKey(user.id, offerId) }),
    );
    const open = result.Item as OpenOfferItem | undefined;
    if (!open || open.placeId !== placeId) return notFound('Offer not applied');

    // positional: [open marker, application]
    // the conditions fail if the place owner validated the code in the meantime
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: TABLE_NAME,
              Key: openOfferKey(user.id, offerId),
              ConditionExpression: 'customerOfferId = :id',
              ExpressionAttributeValues: { ':id': open.customerOfferId },
            },
          },
          {
            Delete: {
              TableName: TABLE_NAME,
              Key: customerOfferKey(user.id, open.customerOfferId),
              ConditionExpression: '#status = :applied',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':applied': CustomerOfferState.APPLIED },
            },
          },
        ],
      }),
    );

    logger.info('Offer unapplied', { placeId, offerId, id: open.customerOfferId, userId: user.id });
    return json(200, { id: open.customerOfferId, offerId });
  } catch (error) {
    if (conditionFailedAt(error, 0) || conditionFailedAt(error, 1)) {
      return conflict('Offer application changed, try again');
    }
    logger.error('Failed to unapply for offer', error as Error);
    return serverError();
  }
};
