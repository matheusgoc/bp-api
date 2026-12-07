import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { findUserByExternalId } from '../../lib/access';
import { resolveVerifiedExternalId } from '../../lib/caller';
import { batchGetAll } from '../../lib/dynamo';
import { badRequest, json, notFound, serverError } from '../../lib/http';
import { loadLiveOffers, loadPlacePartition } from '../../lib/placeReads';
import { logger } from '../../lib/powertools';
import { OpenOfferItem, openOfferKey } from '../../models/customerOffer';
import { toLocationModel } from '../../models/location';
import { OfferItem, toOfferModel } from '../../models/offer';
import { toPlaceModel } from '../../models/place';
import { UserItem } from '../../models/user';

// The signed-in caller's profile
// only looked up when a token is sent
// undefined when there's none, it's invalid, or the caller has no profile 
// never fails the public preview with a 401

/**
 * The signed-in caller's profile
 * only looked up when a token is sent
 * undefined when there's none, it's invalid, or the caller has no profile 
 * never fails the public preview with a 401
 */
const resolveCaller = async (event: APIGatewayProxyEvent): Promise<UserItem | undefined> => {
  if (!(event.headers?.Authorization ?? event.headers?.authorization)) return undefined;
  const externalId = await resolveVerifiedExternalId(event);
  return externalId ? findUserByExternalId(externalId) : undefined;
};

// Ids of the offers the caller has an open application for, among the place's live ones
const loadAppliedOfferIds = async (userId: string, offers: OfferItem[]): Promise<Set<string>> => {
  const open = offers.length
    ? ((await batchGetAll(offers.map((offer) => openOfferKey(userId, offer.id)))) as unknown as OpenOfferItem[])
    : [];
  return new Set(open.map((item) => item.offerId));
};



/**
 * Places Preview
 * GET /places/{id}[?deleted=true]
 * 
 * soft-deleted locations are only included with ?deleted=true 
 * 
 * visible offers (active, started, not expired) 
 * are listed at the top level when they're place-level
 * or nested under their location otherwise
 * 
 * public
 * with a valid token each offer comes with `applied` attribute 
 * — whether the caller has applied for it
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  const id = event.pathParameters?.id;
  if (!id) return badRequest('PATH_PARAMETER_REQUIRED', 'id');

  const includeDeleted = event.queryStringParameters?.deleted === 'true';

  try {
    const now = new Date();
    const [{ place, locations }, offers, caller] = await Promise.all([
      loadPlacePartition(id),
      loadLiveOffers(id, now),
      resolveCaller(event),
    ]);
    if (!place) return notFound('Place not found');

    const applied = caller ? await loadAppliedOfferIds(caller.id, offers) : undefined;

    const offersAt = (locationId: string) =>
      offers
        .filter((offer) => offer.locationId === locationId)
        .map((offer) => ({ ...toOfferModel(offer, now), applied: applied?.has(offer.id) }));

    const locationModels = locations
      .filter((location) => includeDeleted || !location.deleted)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((location) => toLocationModel(location, offersAt(location.id)));

    return json(200, toPlaceModel(place, { locations: locationModels, offers: offersAt('') }));
  } catch (error) {
    logger.error('Failed to preview place', error as Error);
    return serverError();
  }
};
