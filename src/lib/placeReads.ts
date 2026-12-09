import { queryAll } from './dynamo';
import { LOCATION_SK_PREFIX, LocationItem } from '../models/location';
import { activeOffersKey, isOfferVisible, OfferItem, placeOffersKey } from '../models/offer';
import { PlaceItem } from '../models/place';

/**
 * A place's whole partition
 * METADATA item plus every LOCATION# item in one paginated Query
 */
export const loadPlacePartition = async (
  placeId: string,
): Promise<{ place?: PlaceItem; locations: LocationItem[] }> => {
  const items = await queryAll({
    KeyConditionExpression: 'PK = :pk',
    ExpressionAttributeValues: { ':pk': `PLACE#${placeId}` },
  });

  return {
    place: items.find((item) => item.SK === 'METADATA') as PlaceItem | undefined,
    locations: items.filter((item) =>
      String(item.SK).startsWith(LOCATION_SK_PREFIX),
    ) as unknown as LocationItem[],
  };
};



/**
 * Load visible place's offers
 * 
 * The place's offers visible on previews and the listing teaser - place-level and per location (newest first) 
 * - GSI1 holds only active offers, keyed by end,
 * - GSI1SK > now never reads canceled or expired ones 
 * - isOfferVisible then drops the ones that haven't started yet
 */
export const loadLiveOffers = async (placeId: string, now: Date): Promise<OfferItem[]> => {
  const items = (await queryAll({
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK > :now',
    ExpressionAttributeValues: { ':pk': activeOffersKey(placeId), ':now': now.toISOString() },
  })) as unknown as OfferItem[];

  return items
    .filter((item) => isOfferVisible(item, now))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
};

/**
 * Load all place's offers
 *
 * Every offer the place ever had, whatever its status, through the always-present GSI2
 * offers are never deleted, so this grows with the place's offer history
 */
export const loadPlaceOffers = async (placeId: string): Promise<OfferItem[]> =>
  (await queryAll({
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk',
    ExpressionAttributeValues: { ':pk': placeOffersKey(placeId) },
  })) as unknown as OfferItem[];

export const ACTIVE_OFFERS_PREVIEW_SIZE = 3;

/**
 * Load active offer titles
 * 
 * titles of the place's visible offers
 * place-level and location ones together, newest first - capped for the listing's teaser
 * offers of soft-deleted locations are skipped as on the place preview, which is why the partition is read too
 */
export const loadActiveOfferTitles = async (placeId: string, now: Date): Promise<string[]> => {
  const [{ locations }, offers] = await Promise.all([
    loadPlacePartition(placeId),
    loadLiveOffers(placeId, now),
  ]);

  // a place-level offer's locationId is '', never in the set
  const deleted = new Set(locations.filter((location) => location.deleted).map((location) => location.id));

  return offers
    .filter((offer) => !deleted.has(offer.locationId))
    .slice(0, ACTIVE_OFFERS_PREVIEW_SIZE)
    .map((offer) => offer.title);
};
