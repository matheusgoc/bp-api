import {
  CustomerOfferState,
  customerOfferStatus,
  generateOfferCode,
  hasLiveCode,
  isOfferRedeemable,
  OFFER_CODE_PATTERN,
  OFFER_CODE_TTL_MS,
  offerCodeExpiry,
  toCustomerOfferModel,
} from '../../src/models/customerOffer';
import { OfferStatus } from '../../src/models/offer';
import { makeCustomerOffer, makeLocation, makeOffer, makePlace } from '../handlers/customerOffers/fixtures';

const now = new Date('2026-06-01T12:00:00.000Z');
const before = '2026-06-01T11:59:59.999Z';
const after = '2026-06-01T12:00:00.001Z';

describe('customerOfferStatus', () => {
  const applied = { status: CustomerOfferState.APPLIED };

  it('is used once validated, whatever the offer', () => {
    const offer = makeOffer({ status: OfferStatus.CANCELED });
    expect(customerOfferStatus({ status: CustomerOfferState.USED }, offer, undefined, now)).toBe('used');
  });

  it("follows the offer's own status while open", () => {
    expect(customerOfferStatus(applied, makeOffer(), undefined, now)).toBe(OfferStatus.ACTIVE);
    expect(customerOfferStatus(applied, makeOffer({ end: before }), undefined, now)).toBe(
      OfferStatus.EXPIRED,
    );
    expect(
      customerOfferStatus(applied, makeOffer({ status: OfferStatus.CANCELED }), undefined, now),
    ).toBe(OfferStatus.CANCELED);
  });

  it('is canceled when the offer is of a soft-deleted or missing location', () => {
    const offer = makeOffer({ locationId: 'l1' });
    expect(customerOfferStatus(applied, offer, makeLocation({ deleted: true }), now)).toBe(
      OfferStatus.CANCELED,
    );
    expect(customerOfferStatus(applied, offer, undefined, now)).toBe(OfferStatus.CANCELED);
    expect(customerOfferStatus(applied, offer, makeLocation(), now)).toBe(OfferStatus.ACTIVE);
  });
});

describe('isOfferRedeemable', () => {
  it('accepts an active, started, unexpired place offer', () => {
    expect(isOfferRedeemable(makeOffer({ start: before, end: after }), undefined, now)).toBe(true);
  });

  it.each([
    ['not started', makeOffer({ start: after })],
    ['expired', makeOffer({ end: before })],
    ['canceled', makeOffer({ status: OfferStatus.CANCELED })],
  ])('rejects a %s offer', (_case, offer) => {
    expect(isOfferRedeemable(offer, undefined, now)).toBe(false);
  });

  it('needs a location offer to keep its location', () => {
    const offer = makeOffer({ locationId: 'l1' });
    expect(isOfferRedeemable(offer, makeLocation(), now)).toBe(true);
    expect(isOfferRedeemable(offer, makeLocation({ deleted: true }), now)).toBe(false);
    expect(isOfferRedeemable(offer, undefined, now)).toBe(false);
  });
});

describe('generateOfferCode', () => {
  it('draws 6-digit codes', () => {
    for (let i = 0; i < 100; i++) expect(generateOfferCode()).toMatch(OFFER_CODE_PATTERN);
  });
});

describe('offerCodeExpiry', () => {
  it('expires a code one minute after it is drawn, with the TTL in epoch seconds', () => {
    const { expiresAt, ttl } = offerCodeExpiry(now);
    expect(OFFER_CODE_TTL_MS).toBe(60_000);
    expect(expiresAt).toBe('2026-06-01T12:01:00.000Z');
    expect(ttl).toBe(Date.parse('2026-06-01T12:01:00.000Z') / 1000);
  });

  it('rounds the TTL up, so DynamoDB never removes a live code', () => {
    expect(offerCodeExpiry(new Date('2026-06-01T12:00:00.500Z')).ttl).toBe(
      Date.parse('2026-06-01T12:01:01.000Z') / 1000,
    );
  });
});

describe('hasLiveCode', () => {
  it('is live until its expiry is reached', () => {
    expect(hasLiveCode({ code: '123456', codeExpiresAt: after }, now)).toBe(true);
    expect(hasLiveCode({ code: '123456', codeExpiresAt: now.toISOString() }, now)).toBe(false);
    expect(hasLiveCode({ code: '123456', codeExpiresAt: before }, now)).toBe(false);
  });

  it('is not live before the first code is drawn', () => {
    expect(hasLiveCode({ code: '', codeExpiresAt: '' }, now)).toBe(false);
  });
});

describe('toCustomerOfferModel', () => {
  it("maps the application with its offer's live fields", () => {
    const model = toCustomerOfferModel(
      makeCustomerOffer(),
      makeOffer({ title: 'Edited title', end: after }),
      now,
      { place: makePlace() },
    );

    expect(model).toEqual({
      id: 'a1',
      offerId: 'o1',
      title: 'Edited title',
      discount: 10,
      start: undefined,
      end: after,
      status: OfferStatus.ACTIVE,
      place: { id: 'p1', name: 'Pizzaria do Bairro', logo: 'https://example.com/logo.png' },
      location: undefined,
      appliedAt: '2024-02-01T00:00:00.000Z',
      usedAt: undefined,
    });
  });
});
