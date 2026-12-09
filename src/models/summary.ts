import { isOfferVisible, OfferItem } from './offer';
import { PlaceItem, PlaceStatus } from './place';

export interface CountSummary {
  total: number;
  active: number;
  inactive: number;
}

/**
 * GET /profile/summary — an owner's places and offers at a glance (an admin's: the whole catalog)
 * Counted on every request from the existing items, never from a maintained counter
 */
export interface ProfileSummaryModel {
  // reviewing: places under review, published or not
  places: CountSummary & { reviewing: number };
  offers: CountSummary;
}

// active = published, inactive = not published
export const summarizePlaces = (
  places: Pick<PlaceItem, 'published' | 'status'>[],
): ProfileSummaryModel['places'] => {
  const active = places.filter((place) => place.published).length;
  return {
    total: places.length,
    active,
    inactive: places.length - active,
    reviewing: places.filter((place) => place.status === PlaceStatus.REVIEWING).length,
  };
};

// active = what customers see: visible (active, started, not expired) and not under a
// soft-deleted location; everything else (canceled, expired, not yet started, deleted
// location) is inactive — a place-level offer's locationId is '', never in the set
export const summarizeOffers = (
  offers: Pick<OfferItem, 'status' | 'start' | 'end' | 'locationId'>[],
  deletedLocationIds: Set<string>,
  now: Date,
): CountSummary => {
  const active = offers.filter(
    (offer) => isOfferVisible(offer, now) && !deletedLocationIds.has(offer.locationId),
  ).length;
  return { total: offers.length, active, inactive: offers.length - active };
};
