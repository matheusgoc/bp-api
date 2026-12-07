import { randomInt } from 'crypto';
import type { LocationItem } from './location';
import { isOfferVisible, OfferItem, OfferModel, offerStatus, OfferStatus, toOfferModel } from './offer';
import type { PlaceItem } from './place';

// stored on the application: applied until the place owner validates its code
export enum CustomerOfferState {
  APPLIED = 'applied',
  USED = 'used',
}

// what the customer sees: the offer's own (derived) status, or used once validated
export type CustomerOfferStatus = OfferStatus | 'used';

// Customer's offer application for an offer
export interface CustomerOfferModel extends Omit<OfferModel, 'id' | 'status' | 'applied'> {
  // the application's id (GET /profile/offers/{id})
  // an offer applied for
  // used and applied for again is two applications
  id: string;
  offerId: string;
  status: CustomerOfferStatus;
  appliedAt: string;
  usedAt?: string;
}

/**
 * The application — PK=USER#<userId>, SK=CUSTOMER_OFFER#<id>.
 * 
 * In the customer's own partition, so a customer can only ever read their own
 * 
 * GSI2PK/GSI2SK are always present 
 * power the customer's newest-first list (history included)
 * 
 * code/codeExpiresAt hold the current code as empty ''
 * until the customer first asks for one (GET /profile/offers/{id})
 * 
 * once expired they're dead, and the next request replaces them
 * usedAt/usedBy are empty '' until the place owner validates the code
 */
export interface CustomerOfferItem {
  PK: string;
  SK: string;
  GSI2PK: string;
  GSI2SK: string;
  id: string;
  userId: string;
  offerId: string;
  placeId: string;
  locationId: string;
  code: string;
  codeExpiresAt: string;
  status: CustomerOfferState;
  usedAt: string;
  usedBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Open application marker — PK=USER#<userId>, SK=OPEN_OFFER#<offerId>
 * 
 * At most one per customer per offer: written with attribute_not_exists on apply, deleted on
 * validate (so the customer can apply again) and on unapply. Lets unapply find the application by
 * offer id, and backs the `applied` flag on GET /places/{id}.
 */
export interface OpenOfferItem {
  PK: string;
  SK: string;
  customerOfferId: string;
  offerId: string;
  placeId: string;
  createdAt: string;
}

/**
 * Code reservation — PK=OFFER_CODE#<placeId>#<code>, SK=METADATA
 * 
 * Makes a live code unique within the place, and is how the place owner's validate finds the application, with a strongly consistent read
 * Live for OFFER_CODE_TTL_MS, until expiresAt, unless validated first (usedAt)
 * Once expired or used it's free: a new draw of the same number overwrites it (OFFER_CODE_FREE_CONDITION)
 * so a place only ever competes for numbers with the codes drawn there in the last minute
 * 
 * The only item carrying `ttl`, so DynamoDB TTL removes dead reservations (lazily) and nothing else
 */
export interface OfferCodeItem {
  PK: string;
  SK: 'METADATA';
  code: string;
  placeId: string;
  offerId: string;
  userId: string;
  customerOfferId: string;
  expiresAt: string;
  // epoch seconds — DynamoDB TTL cleanup only; conditions compare expiresAt
  ttl: number;
  usedAt: string;
  createdAt: string;
}

// how long a drawn code can be validated
export const OFFER_CODE_TTL_MS = 60_000;

// a reservation the number can be drawn into: never drawn, expired, or already validated
// (values :now — ISO — and :empty — '')
export const OFFER_CODE_FREE_CONDITION = 'attribute_not_exists(PK) OR expiresAt <= :now OR usedAt <> :empty';

// expiresAt (ISO, for conditions) and ttl (epoch seconds, for DynamoDB TTL) of a code drawn now
export const offerCodeExpiry = (now: Date): { expiresAt: string; ttl: number } => {
  const expires = now.getTime() + OFFER_CODE_TTL_MS;
  return { expiresAt: new Date(expires).toISOString(), ttl: Math.ceil(expires / 1000) };
};

// whether the application holds a code that can still be validated
export const hasLiveCode = (
  item: Pick<CustomerOfferItem, 'code' | 'codeExpiresAt'>,
  now: Date,
): boolean => !!item.code && !!item.codeExpiresAt && Date.parse(item.codeExpiresAt) > now.getTime();

export const customerOfferKey = (userId: string, id: string) => ({
  PK: `USER#${userId}`,
  SK: `CUSTOMER_OFFER#${id}`,
});

export const openOfferKey = (userId: string, offerId: string) => ({
  PK: `USER#${userId}`,
  SK: `OPEN_OFFER#${offerId}`,
});

export const offerCodeKey = (placeId: string, code: string) => ({
  PK: `OFFER_CODE#${placeId}#${code}`,
  SK: 'METADATA' as const,
});

// GSI2PK — every application of the customer
export const customerOffersKey = (userId: string): string => `CUSTOMER_OFFER#USER#${userId}`;

export const OFFER_CODE_PATTERN = /^\d{6}$/;

// 6 random digits — short enough to type when the QR code can't be scanned
export const generateOfferCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

// The offer's location, when it has one, must still exist and not be soft-deleted
const locationUsable = (offer: Pick<OfferItem, 'locationId'>, location?: LocationItem): boolean =>
  !offer.locationId || (!!location && !location.deleted);

// an offer a customer can apply for
//get a code for, or have its code validated visible (active, started, not expired) and not of a soft-deleted location
// the handlers also require a published place
export const isOfferRedeemable = (
  offer: Pick<OfferItem, 'status' | 'start' | 'end' | 'locationId'>,
  location: LocationItem | undefined,
  now: Date,
): boolean => isOfferVisible(offer, now) && locationUsable(offer, location);

// used once validated; an offer of a soft-deleted location can't be used anymore, so it shows as canceled
// otherwise the offer's own status (active, expired or canceled)
export const customerOfferStatus = (
  item: Pick<CustomerOfferItem, 'status'>,
  offer: Pick<OfferItem, 'status' | 'end' | 'locationId'>,
  location: LocationItem | undefined,
  now: Date,
): CustomerOfferStatus => {
  if (item.status === CustomerOfferState.USED) return 'used';
  if (!locationUsable(offer, location)) return OfferStatus.CANCELED;
  return offerStatus(offer, now);
};

export const toCustomerOfferModel = (
  item: CustomerOfferItem,
  offer: OfferItem,
  now: Date,
  refs: { place?: PlaceItem; location?: LocationItem } = {},
): CustomerOfferModel => {
  const model = toOfferModel(offer, now, refs);
  return {
    id: item.id,
    offerId: item.offerId,
    title: model.title,
    discount: model.discount,
    start: model.start,
    end: model.end,
    status: customerOfferStatus(item, offer, refs.location, now),
    place: model.place,
    location: model.location,
    appliedAt: item.createdAt,
    usedAt: item.usedAt || undefined,
  };
};
