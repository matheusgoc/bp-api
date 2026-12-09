import { OfferStatus } from '../../src/models/offer';
import { PlaceStatus } from '../../src/models/place';
import { summarizeOffers, summarizePlaces } from '../../src/models/summary';
import { FUTURE, makeOffer, makePlace, PAST } from '../handlers/offers/fixtures';

const now = new Date('2026-10-07T12:00:00.000Z');

describe('summarizePlaces', () => {
  it('counts published places as active and the rest as inactive', () => {
    expect(
      summarizePlaces([
        makePlace({ published: true, status: PlaceStatus.ACTIVE }),
        makePlace({ published: false, status: PlaceStatus.DRAFT }),
        makePlace({ published: false, status: PlaceStatus.PENDING }),
      ]),
    ).toEqual({ total: 3, active: 1, inactive: 2, reviewing: 0 });
  });

  it('counts places under review whether published or not', () => {
    expect(
      summarizePlaces([
        makePlace({ published: true, status: PlaceStatus.REVIEWING }),
        makePlace({ published: false, status: PlaceStatus.REVIEWING }),
        makePlace({ published: true, status: PlaceStatus.ACTIVE }),
      ]),
    ).toEqual({ total: 3, active: 2, inactive: 1, reviewing: 2 });
  });

  it('is all zeros with no places', () => {
    expect(summarizePlaces([])).toEqual({ total: 0, active: 0, inactive: 0, reviewing: 0 });
  });
});

describe('summarizeOffers', () => {
  it('counts only visible offers as active', () => {
    expect(
      summarizeOffers(
        [
          makeOffer(), // active, no dates
          makeOffer({ start: PAST, end: FUTURE }), // within its window
          makeOffer({ status: OfferStatus.CANCELED }),
          makeOffer({ end: PAST }), // expired
          makeOffer({ start: FUTURE }), // not started yet
        ],
        new Set(),
        now,
      ),
    ).toEqual({ total: 5, active: 2, inactive: 3 });
  });

  it("counts a visible offer of a soft-deleted location as inactive", () => {
    expect(
      summarizeOffers(
        [
          makeOffer({ locationId: 'l1' }), // live location
          makeOffer({ locationId: 'l2' }), // deleted location
          makeOffer({ locationId: '' }), // place-level
        ],
        new Set(['l2']),
        now,
      ),
    ).toEqual({ total: 3, active: 2, inactive: 1 });
  });

  it('is all zeros with no offers', () => {
    expect(summarizeOffers([], new Set(), now)).toEqual({ total: 0, active: 0, inactive: 0 });
  });
});
