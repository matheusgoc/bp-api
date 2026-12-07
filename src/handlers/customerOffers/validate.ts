import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { batchGetAll, conditionFailedAt, ddb, TABLE_NAME } from '../../lib/dynamo';
import { badRequest, conflict, forbidden, json, notFound, serverError } from '../../lib/http';
import { loadPlacePartition } from '../../lib/placeReads';
import { logger } from '../../lib/powertools';
import {
  CustomerOfferItem,
  customerOfferKey,
  CustomerOfferState,
  isOfferRedeemable,
  OFFER_CODE_PATTERN,
  OfferCodeItem,
  offerCodeKey,
  openOfferKey,
  toCustomerOfferModel,
} from '../../models/customerOffer';
import { OfferItem, offerKey } from '../../models/offer';
import { canManagePlace, PLACE_ACCESS_DENIED } from '../../models/place';
import { SubscriptionStatus, UserItem, UserRole } from '../../models/user';

interface ValidateDto {
  code?: unknown;
}

type Key = { PK: string; SK: string };

const CODE_NOT_FOUND = 'Code not found or expired';

/**
 * Validate Offer Code
 * PATCH /places/{id}/codes/validate (Cognito-protected, place owner/admin only)
 * Body { code } — the 6-digit code a customer shows (QR or typed). 
 * 
 * Only a live code is accepted:
 * generated at this place in the last minute (OFFER_CODE_TTL_MS), not yet validated, and still its application's current one
 * 
 * marks the application used and closes it, so the customer can apply for the offer again
 * returns the offer and the customer's name
 * 
 * @throw 404 (not found) when the code is unknown, expired or replaced, 409 when it was already used
 * @throw 400 (bad request) when the offer can't be used anymore or the place is unpublished or the customer's subscription isn't active
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const placeId = event.pathParameters?.id;
  if (!placeId) return badRequest('PATH_PARAMETER_REQUIRED', 'id');

  let dto: ValidateDto;
  try {
    dto = JSON.parse(event.body ?? '{}');
  } catch {
    return badRequest('INVALID_JSON');
  }
  if (typeof dto !== 'object' || dto === null) return badRequest('INVALID_BODY', 'must be a JSON object');

  if (dto.code === undefined || dto.code === null || dto.code === '') {
    return badRequest('FIELD_REQUIRED', 'code');
  }
  const code = typeof dto.code === 'string' ? dto.code.trim() : '';
  if (!OFFER_CODE_PATTERN.test(code)) return badRequest('FIELD_INVALID', 'code', 'must be a 6-digit code');

  try {
    const access = await requireRole(event, [UserRole.OWNER, UserRole.ADMIN]);
    if ('response' in access) return access.response;
    const { user } = access;

    // strongly consistent: a code drawn a second ago must be found
    const [{ place, locations }, codeResult] = await Promise.all([
      loadPlacePartition(placeId),
      ddb.send(
        new GetCommand({ TableName: TABLE_NAME, Key: offerCodeKey(placeId, code), ConsistentRead: true }),
      ),
    ]);
    if (!place) return notFound('Place not found');
    if (!canManagePlace(user, place)) return forbidden(PLACE_ACCESS_DENIED);

    const now = new Date();
    const reservation = codeResult.Item as OfferCodeItem | undefined;
    // an expired reservation may linger until DynamoDB TTL removes it
    if (!reservation || Date.parse(reservation.expiresAt) <= now.getTime()) {
      return notFound(CODE_NOT_FOUND);
    }
    if (reservation.usedAt) return conflict('Code already used');

    const applicationKey = customerOfferKey(reservation.userId, reservation.customerOfferId);
    const customerKey = { PK: `USER#${reservation.userId}`, SK: 'METADATA' };
    const fetched = await batchGetAll([applicationKey, offerKey(reservation.offerId), customerKey], {
      consistentRead: true,
    });
    const find = <T>(key: Key) =>
      fetched.find((candidate) => candidate.PK === key.PK && candidate.SK === key.SK) as T | undefined;

    const item = find<CustomerOfferItem>(applicationKey);
    const offer = find<OfferItem>(offerKey(reservation.offerId));
    const customer = find<UserItem>(customerKey);

    // withdrawn, or the customer's code was replaced by a newer one
    if (!item || item.code !== code) return notFound(CODE_NOT_FOUND);
    if (item.status === CustomerOfferState.USED) return conflict('Code already used');
    if (!offer) return notFound('Offer not found');

    const location = locations.find((location) => location.id === offer.locationId);
    if (!place.published || !isOfferRedeemable(offer, location, now)) {
      return badRequest('OFFER_NOT_AVAILABLE');
    }
    if (customer?.subscriptionStatus !== SubscriptionStatus.SUCCESS) {
      return badRequest('CUSTOMER_NOT_SUBSCRIBED');
    }

    const usedAt = now.toISOString();

    // positional: [application, open marker, code reservation]
    // closing the open marker lets the customer apply for the offer again; marking the reservation
    // used frees its number for new draws and makes a re-scan within the minute a 409
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE_NAME,
              Key: applicationKey,
              UpdateExpression:
                'SET #status = :used, usedAt = :usedAt, usedBy = :usedBy, updatedAt = :usedAt',
              ConditionExpression: '#status = :applied AND #code = :code',
              ExpressionAttributeNames: { '#status': 'status', '#code': 'code' },
              ExpressionAttributeValues: {
                ':used': CustomerOfferState.USED,
                ':applied': CustomerOfferState.APPLIED,
                ':usedAt': usedAt,
                ':usedBy': user.id,
                ':code': code,
              },
            },
          },
          {
            Delete: {
              TableName: TABLE_NAME,
              Key: openOfferKey(item.userId, item.offerId),
              ConditionExpression: 'customerOfferId = :id',
              ExpressionAttributeValues: { ':id': item.id },
            },
          },
          {
            // still live: not expired nor validated since it was read
            Update: {
              TableName: TABLE_NAME,
              Key: offerCodeKey(placeId, code),
              UpdateExpression: 'SET usedAt = :usedAt',
              ConditionExpression: 'customerOfferId = :id AND expiresAt > :usedAt AND usedAt = :empty',
              ExpressionAttributeValues: { ':id': item.id, ':usedAt': usedAt, ':empty': '' },
            },
          },
        ],
      }),
    );

    const used: CustomerOfferItem = {
      ...item,
      status: CustomerOfferState.USED,
      usedAt,
      usedBy: user.id,
      updatedAt: usedAt,
    };

    logger.info('Offer code validated', { placeId, id: item.id, offerId: item.offerId, usedBy: user.id });
    return json(200, {
      code,
      customer: { id: customer.id, name: customer.name },
      offer: toCustomerOfferModel(used, offer, now, { place, location }),
    });
  } catch (error) {
    // validated, withdrawn, replaced or expired at the same time
    if ([0, 1, 2].some((index) => conditionFailedAt(error, index))) {
      return conflict('Code already used or expired');
    }
    logger.error('Failed to validate offer code', error as Error);
    return serverError();
  }
};
