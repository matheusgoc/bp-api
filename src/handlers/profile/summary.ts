import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { requireRole } from '../../lib/access';
import { batchGetAll, queryAll } from '../../lib/dynamo';
import { json, serverError } from '../../lib/http';
import { loadPlaceOffers, loadPlacePartition } from '../../lib/placeReads';
import { logger } from '../../lib/powertools';
import { isOfferVisible } from '../../models/offer';
import {
  canManagePlace,
  PLACE_OWNERSHIP_SK_PREFIX,
  PlaceItem,
  PlaceOwnershipItem,
} from '../../models/place';
import { ProfileSummaryModel, summarizeOffers, summarizePlaces } from '../../models/summary';
import { UserItem, UserRole } from '../../models/user';

// Every place in the catalog — GSI2PK is always 'PLACE'
const loadAllPlaces = async (): Promise<PlaceItem[]> =>
  (await queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': 'PLACE' },
  })) as unknown as PlaceItem[];

// The places the owner manages — found through their ownership index items, then kept only
// while the place's own ownerBy still lists them (the source of truth)
const loadOwnedPlaces = async (owner: UserItem): Promise<PlaceItem[]> => {
  const ownerships = (await queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': `USER#${owner.id}`, ':prefix': PLACE_OWNERSHIP_SK_PREFIX },
  })) as unknown as PlaceOwnershipItem[];
  if (!ownerships.length) return [];

  const places = (await batchGetAll(
    ownerships.map((ownership) => ({ PK: `PLACE#${ownership.placeId}`, SK: 'METADATA' })),
  )) as unknown as PlaceItem[];

  return places.filter((place) => canManagePlace(owner, place));
};

/**
 * Profile Summary
 *
 * GET /profile/summary (Cognito-protected, owner/admin only)
 * How many places and offers the caller has: an owner's are the places whose ownerBy lists
 * them, an admin's the whole catalog. Offers are summed across those places.
 * - places: active = published, inactive = not published, reviewing = under review, published or not
 * - offers: active = visible to customers (active, started, not expired, location not deleted),
 *   inactive = the rest
 * Counted on every request from the existing items (no counter), so the cost grows with
 * the caller's places and their offer history — the whole catalog for an admin
 */
export const handler = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  logger.addContext(context);

  try {
    const access = await requireRole(event, [UserRole.OWNER, UserRole.ADMIN]);
    if ('response' in access) return access.response;
    const { user } = access;

    const places =
      user.role === UserRole.ADMIN ? await loadAllPlaces() : await loadOwnedPlaces(user);

    const now = new Date();
    // one GSI2 Query per place, in parallel
    const offersByPlace = await Promise.all(places.map((place) => loadPlaceOffers(place.id)));

    // a deleted location only matters for an offer that would otherwise be visible, so the
    // partition (for its locations) is only read for places that have one
    const partitions = await Promise.all(
      places
        .filter((_, index) =>
          offersByPlace[index].some((offer) => offer.locationId && isOfferVisible(offer, now)),
        )
        .map((place) => loadPlacePartition(place.id)),
    );
    // location ids are UUIDs, so one set serves every place
    const deletedLocationIds = new Set(
      partitions.flatMap(({ locations }) =>
        locations.filter((location) => location.deleted).map((location) => location.id),
      ),
    );

    const summary: ProfileSummaryModel = {
      places: summarizePlaces(places),
      offers: summarizeOffers(offersByPlace.flat(), deletedLocationIds, now),
    };

    logger.info('Profile summary', { userId: user.id, role: user.role, ...summary });
    return json(200, summary);
  } catch (error) {
    logger.error('Failed to summarize profile', error as Error);
    return serverError();
  }
};
