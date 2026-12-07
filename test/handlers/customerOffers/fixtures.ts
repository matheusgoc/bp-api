import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  CustomerOfferItem,
  CustomerOfferState,
  OfferCodeItem,
  OpenOfferItem,
} from '../../../src/models/customerOffer';
import { SubscriptionStatus, UserItem, UserRole } from '../../../src/models/user';
import { FUTURE } from '../offers/fixtures';

export {
  event,
  FUTURE,
  makeLocation,
  makeOffer,
  makePlace,
  PAST,
  partitionQuery,
} from '../offers/fixtures';

export const APPLIED_AT = '2024-02-01T00:00:00.000Z';

// a code drawn for the application that's still live (far-away expiry, like the offer fixtures)
export const liveCode = { code: '123456', codeExpiresAt: FUTURE };

// the caller of the customer endpoints, as requireRole resolves it
export const customer = {
  id: 'c1',
  role: UserRole.CUSTOMER,
  subscriptionStatus: SubscriptionStatus.SUCCESS,
};

// the place owner (makePlace's ownerBy is ['u1'])
export const owner = { id: 'u1', role: UserRole.OWNER };

export const makeCustomerOffer = (overrides: Partial<CustomerOfferItem> = {}): CustomerOfferItem => ({
  PK: 'USER#c1',
  SK: 'CUSTOMER_OFFER#a1',
  GSI2PK: 'CUSTOMER_OFFER#USER#c1',
  GSI2SK: APPLIED_AT,
  id: 'a1',
  userId: 'c1',
  offerId: 'o1',
  placeId: 'p1',
  locationId: '',
  // no code until the customer asks for one
  code: '',
  codeExpiresAt: '',
  status: CustomerOfferState.APPLIED,
  usedAt: '',
  usedBy: '',
  createdAt: APPLIED_AT,
  updatedAt: APPLIED_AT,
  ...overrides,
});

export const makeOpenOffer = (overrides: Partial<OpenOfferItem> = {}): OpenOfferItem => ({
  PK: 'USER#c1',
  SK: 'OPEN_OFFER#o1',
  customerOfferId: 'a1',
  offerId: 'o1',
  placeId: 'p1',
  createdAt: APPLIED_AT,
  ...overrides,
});

// a live, unused reservation of liveCode
export const makeOfferCode = (overrides: Partial<OfferCodeItem> = {}): OfferCodeItem => ({
  PK: 'OFFER_CODE#p1#123456',
  SK: 'METADATA',
  code: '123456',
  placeId: 'p1',
  offerId: 'o1',
  userId: 'c1',
  customerOfferId: 'a1',
  expiresAt: FUTURE,
  ttl: Math.ceil(Date.parse(FUTURE) / 1000),
  usedAt: '',
  createdAt: APPLIED_AT,
  ...overrides,
});

export const makeUser = (overrides: Partial<UserItem> = {}): UserItem => ({
  PK: 'USER#c1',
  SK: 'METADATA',
  GSI1PK: 'USER#EXTERNAL#sub-c1',
  GSI1SK: 'METADATA',
  GSI2PK: 'USER#EMAIL#maria@example.com',
  GSI2SK: 'METADATA',
  id: 'c1',
  externalId: 'sub-c1',
  name: 'Maria',
  email: 'maria@example.com',
  phone: '',
  isWhatsapp: false,
  dob: '',
  gender: '',
  role: UserRole.CUSTOMER,
  subscriptionStatus: SubscriptionStatus.SUCCESS,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  ...overrides,
});

// CancellationReasons are positional, one code per TransactItem ('None' when it passed)
export const cancelled = (...codes: string[]) =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
