import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { conditionFailedAt, ddb, TABLE_NAME } from '../../lib/dynamo';
import {
  badRequest,
  conflict,
  json,
  notFound,
  paymentRequired,
  serverError,
} from '../../lib/http';
import { loadPlacePartition } from '../../lib/placeReads';
import { logger } from '../../lib/powertools';
import {
  CustomerOfferItem,
  customerOfferKey,
  CustomerOfferState,
  generateOfferCode,
  hasLiveCode,
  isOfferRedeemable,
  OFFER_CODE_FREE_CONDITION,
  OfferCodeItem,
  offerCodeExpiry,
  offerCodeKey,
  toCustomerOfferModel,
} from '../../models/customerOffer';
import { OfferItem, offerKey } from '../../models/offer';
import { SubscriptionStatus, UserRole } from '../../models/user';

// draws per request: a number live elsewhere at the place, or a concurrent request for the same
// application winning the draw, each costs one
const MAX_CODE_ATTEMPTS = 5;

// strongly consistent: a code another request drew a moment ago must be seen, not drawn over
const readApplication = async (userId: string, id: string) =>
  (
    await ddb.send(
      new GetCommand({ TableName: TABLE_NAME, Key: customerOfferKey(userId, id), ConsistentRead: true }),
    )
  ).Item as CustomerOfferItem | undefined;

/**
 * Customer Offer Code
 * GET /profile/offers/{id} (Cognito-protected, any subscribed user)
 * 
 * Retrieves an customer applied offer with a genetated code to be validated by place's owner / admin
 * 
 * The code is generated on request, not on apply, and is valid for OFFER_CODE_TTL_MS (1 minute)
 * - while it's live the same code is returned
 * - once it expires the next request generates a new one which replaces it
 * 
 * it only has to be unefrique among the place's live codes
 * each reserved atomically under its own key, so concurrent requests never contend on a shared item
 * read from the caller's own partition, so no other user's application can be reached
 * 
 * @throws 402 (payment require) unless the caller's subscription is active; 
 * @throws 409 once used 
 * @throws 400 when the offer can't be used
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const id = event.pathParameters?.id;
  if (!id) return badRequest('PATH_PARAMETER_REQUIRED', 'id');

  try {
    const access = await requireRole(event, Object.values(UserRole));
    if ('response' in access) return access.response;
    const { user } = access;
    if (user.subscriptionStatus !== SubscriptionStatus.SUCCESS) return paymentRequired();

    let item = await readApplication(user.id, id);
    if (!item) return notFound('Offer not applied');
    if (item.status === CustomerOfferState.USED) return conflict('Offer already used');

    const [offerResult, { place, locations }] = await Promise.all([
      ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: offerKey(item.offerId) })),
      loadPlacePartition(item.placeId),
    ]);
    const offer = offerResult.Item as OfferItem | undefined;
    if (!place) return notFound('Place not found');
    if (!offer) return notFound('Offer not found');

    let now = new Date();
    const location = locations.find((candidate) => candidate.id === offer.locationId);
    if (!place.published || !isOfferRedeemable(offer, location, now)) {
      return badRequest('OFFER_NOT_AVAILABLE');
    }

    const respond = (current: CustomerOfferItem) =>
      json(200, {
        code: current.code,
        expiresAt: current.codeExpiresAt,
        offer: toCustomerOfferModel(current, offer, now, { place, location }),
      });

    for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
      if (hasLiveCode(item, now)) return respond(item);

      const code = generateOfferCode();
      const drawnAt = now.toISOString();
      const { expiresAt, ttl } = offerCodeExpiry(now);
      const reservation: OfferCodeItem = {
        ...offerCodeKey(item.placeId, code),
        code,
        placeId: item.placeId,
        offerId: item.offerId,
        userId: user.id,
        customerOfferId: id,
        expiresAt,
        ttl,
        usedAt: '',
        createdAt: drawnAt,
      };

      try {
        // positional: [code reservation, application]
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                // the number is free unless another live code at the place holds it
                Put: {
                  TableName: TABLE_NAME,
                  Item: reservation,
                  ConditionExpression: OFFER_CODE_FREE_CONDITION,
                  ExpressionAttributeValues: { ':now': drawnAt, ':empty': '' },
                },
              },
              {
                // replaces the expired code — unless a concurrent request already did
                // or the application was validated 
                // or withdrawn meanwhile
                Update: {
                  TableName: TABLE_NAME,
                  Key: customerOfferKey(user.id, id),
                  UpdateExpression: 'SET #code = :code, codeExpiresAt = :expiresAt, updatedAt = :now',
                  ConditionExpression: '#status = :applied AND #code = :previous',
                  ExpressionAttributeNames: { '#status': 'status', '#code': 'code' },
                  ExpressionAttributeValues: {
                    ':code': code,
                    ':expiresAt': expiresAt,
                    ':now': drawnAt,
                    ':applied': CustomerOfferState.APPLIED,
                    ':previous': item.code,
                  },
                },
              },
            ],
          }),
        );

        logger.info('Offer code drawn', { id, placeId: item.placeId, userId: user.id, attempt });
        return respond({ ...item, code, codeExpiresAt: expiresAt, updatedAt: drawnAt });
      } catch (error) {
        if (conditionFailedAt(error, 0)) {
          // another live code at the place holds this number — draw again
          logger.warn('Offer code collision, drawing a new one', { placeId: item.placeId, attempt });
        } else if (conditionFailedAt(error, 1)) {
          // the application changed: take over a code a concurrent request just drew
          const current = await readApplication(user.id, id);
          if (!current) return notFound('Offer not applied');
          if (current.status === CustomerOfferState.USED) return conflict('Offer already used');
          item = current;
        } else {
          throw error;
        }
        now = new Date();
      }
    }

    logger.error('No free offer code after the maximum attempts', {
      id,
      placeId: item.placeId,
      attempts: MAX_CODE_ATTEMPTS,
    });
    return serverError();
  } catch (error) {
    logger.error('Failed to get customer offer code', error as Error);
    return serverError();
  }
};
