import { randomUUID } from 'crypto';
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireRole } from '../../lib/access';
import { conditionFailedAt, ddb, TABLE_NAME } from '../../lib/dynamo';
import { badRequest, conflict, json, notFound, paymentRequired, serverError } from '../../lib/http';
import { loadPlacePartition } from '../../lib/placeReads';
import { logger } from '../../lib/powertools';
import {
  CustomerOfferItem,
  customerOfferKey,
  customerOffersKey,
  CustomerOfferState,
  isOfferRedeemable,
  OpenOfferItem,
  openOfferKey,
  toCustomerOfferModel,
} from '../../models/customerOffer';
import { OfferItem, offerKey } from '../../models/offer';
import { SubscriptionStatus, UserRole } from '../../models/user';

/**
 * Apply for Offer
 * PATCH /places/{id}/offers/{offerId}/apply (Cognito-protected, any subscribed user)
 * 
 * one open application per customer per offer
 * once it's used the customer can apply again
 * 
 * @throws 402 (payment require) unless the caller's subscription is active.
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
    if (user.subscriptionStatus !== SubscriptionStatus.SUCCESS) return paymentRequired();

    const [offerResult, { place, locations }] = await Promise.all([
      ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: offerKey(offerId) })),
      loadPlacePartition(placeId),
    ]);
    if (!place) return notFound('Place not found');

    const offer = offerResult.Item as OfferItem | undefined;
    if (!offer || offer.placeId !== placeId) return notFound('Offer not found');

    const location = locations.find((location) => location.id === offer.locationId);

    const now = new Date();
    if (!place.published || !isOfferRedeemable(offer, location, now)) {
      return badRequest('OFFER_NOT_AVAILABLE');
    }

    const id = randomUUID();
    const createdAt = now.toISOString();

    const item: CustomerOfferItem = {
      ...customerOfferKey(user.id, id),
      GSI2PK: customerOffersKey(user.id),
      GSI2SK: createdAt,
      id,
      userId: user.id,
      offerId,
      placeId,
      locationId: offer.locationId,
      code: '',
      codeExpiresAt: '',
      status: CustomerOfferState.APPLIED,
      usedAt: '',
      usedBy: '',
      createdAt,
      updatedAt: createdAt,
    };
    const open: OpenOfferItem = {
      ...openOfferKey(user.id, offerId),
      customerOfferId: id,
      offerId,
      placeId,
      createdAt,
    };

    // positional: [open marker, application]
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE_NAME,
              Item: open,
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          { Put: { TableName: TABLE_NAME, Item: item } },
        ],
      }),
    );

    logger.info('Offer applied', { placeId, offerId, id, userId: user.id });
    return json(201, toCustomerOfferModel(item, offer, now, { place, location }));
  } catch (error) {
    if (conditionFailedAt(error, 0)) return conflict('Offer already applied');
    logger.error('Failed to apply for offer', error as Error);
    return serverError();
  }
};
