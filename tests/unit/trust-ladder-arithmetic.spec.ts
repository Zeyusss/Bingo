// The trust ladder's arithmetic, without a database.
//
// Zeyad's decision of 1 January: the clock starts at the SALE, a seller who has not earned the fast
// rung waits fourteen days, one with a clean record waits two, and NOTHING releases before the order
// is delivered. That last part is not Etsy's and it is the one this file exists for: the release date
// is the later of (sale + the wait) and (delivery + the buffer), so no combination of dates can pay a
// seller for a parcel the buyer has not received.
//
// The numbers are the shipped starting values, and every case here reads them from the module rather
// than spelling them: a cut that changes fourteen to ten should red this file's expectations only
// where the change is the point.
import {
  STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS,
  TRUST_CASE_WINDOW_DAYS,
  TRUST_ESTABLISHED_WAIT_DAYS,
  TRUST_LADDER_BOUNDS,
  TRUST_LADDER_DEFAULTS,
  TRUST_NEW_SELLER_WAIT_DAYS,
  TRUST_RELEASE_BUFFER_DAYS,
  caseRateBpsOf,
  isTrustThreshold,
  releaseAtFor,
  shortfallOf,
  storefrontTrustOf,
  trustRungOf,
  trustThresholdsOf,
  waitDaysOfRung,
} from "../../packages/utils/trust-ladder";

const DAY = 24 * 60 * 60 * 1000;
const THRESHOLDS = trustThresholdsOf(null);

const facts = (over: Partial<Parameters<typeof trustRungOf>[0]> = {}) => ({
  deliveredOrders: TRUST_LADDER_DEFAULTS.minDeliveredOrders,
  deliveredInWindow: TRUST_LADDER_DEFAULTS.minDeliveredOrders,
  casesInWindow: 0,
  caseRateBps: 0,
  accountAgeDays: TRUST_LADDER_DEFAULTS.minAccountAgeDays,
  ...over,
});

describe("which rung a seller has earned", () => {
  it("puts a seller who meets all three criteria on the fast rung", () => {
    expect(trustRungOf(facts(), THRESHOLDS).rung).toBe("established");
    expect(waitDaysOfRung("established")).toBe(TRUST_ESTABLISHED_WAIT_DAYS);
    expect(waitDaysOfRung("new")).toBe(TRUST_NEW_SELLER_WAIT_DAYS);
  });

  it("refuses the fast rung when any ONE of the three is short", () => {
    // Each criterion on its own, at the value that just misses it. A ladder that needed two of three
    // would pass all three of these, which is why they are three cases rather than one.
    expect(
      trustRungOf(facts({ deliveredOrders: TRUST_LADDER_DEFAULTS.minDeliveredOrders - 1 }), THRESHOLDS)
        .rung,
    ).toBe("new");
    expect(
      trustRungOf(facts({ accountAgeDays: TRUST_LADDER_DEFAULTS.minAccountAgeDays - 1 }), THRESHOLDS)
        .rung,
    ).toBe("new");
    expect(
      trustRungOf(
        facts({
          deliveredInWindow: 100,
          casesInWindow: 4,
          caseRateBps: caseRateBpsOf(100, 4),
        }),
        THRESHOLDS,
      ).rung,
    ).toBe("new");
  });

  it("measures the case rate over the window's deliveries, not over the shop's whole record", () => {
    // A shop five years old with a clean quarter is not a shop with a clean five years: four cases in
    // a hundred window deliveries is four per cent, whatever the lifetime count says.
    expect(caseRateBpsOf(100, 4)).toBe(400);
    expect(caseRateBpsOf(0, 3)).toBe(0);
    expect(caseRateBpsOf(Number.NaN, 3)).toBe(0);
    // A rate at exactly the ceiling passes: "at or under" is the rule, not "under".
    expect(
      trustRungOf(
        facts({
          deliveredInWindow: 100,
          casesInWindow: TRUST_LADDER_DEFAULTS.maxCaseRateBps / 100,
          caseRateBps: TRUST_LADDER_DEFAULTS.maxCaseRateBps,
        }),
        THRESHOLDS,
      ).rung,
    ).toBe("established");
  });

  it("names every missing criterion in the seller's words, and none for the fast rung", () => {
    expect(shortfallOf(facts(), THRESHOLDS)).toEqual([]);

    const short = shortfallOf(
      facts({
        deliveredOrders: TRUST_LADDER_DEFAULTS.minDeliveredOrders - 6,
        deliveredInWindow: 100,
        casesInWindow: 5,
        caseRateBps: 500,
        accountAgeDays: TRUST_LADDER_DEFAULTS.minAccountAgeDays - 40,
      }),
      THRESHOLDS,
    );
    // Three sentences, one per criterion, because a seller reading only the first would fix one thing
    // and still be on the slow rung.
    expect(short).toHaveLength(3);
    expect(short[0]).toBe("6 more delivered orders");
    expect(short[1]).toContain("your case rate is 5.00%");
    expect(short[2]).toBe("40 more days of trading");
  });

  it("says one more order as an order, not as 1 more orders", () => {
    expect(
      shortfallOf(facts({ deliveredOrders: TRUST_LADDER_DEFAULTS.minDeliveredOrders - 1 }), THRESHOLDS),
    ).toContain("1 more delivered order");
  });
});

describe("when the money can actually be withdrawn", () => {
  const sold = new Date("2026-11-01T10:00:00Z");
  const delivered = new Date("2026-12-01T10:00:00Z");

  it("is the later of the sale plus the wait and the delivery plus the buffer", () => {
    // The sale clock runs out first, so the delivery floor decides.
    expect(
      releaseAtFor({ soldAt: sold, deliveredAt: delivered, waitDays: 14, bufferDays: 3 }),
    ).toEqual(new Date(delivered.getTime() + 3 * DAY));

    // The sale clock runs out last, so the wait decides.
    expect(
      releaseAtFor({
        soldAt: new Date("2026-11-30T10:00:00Z"),
        deliveredAt: delivered,
        waitDays: 14,
        bufferDays: 3,
      }),
    ).toEqual(new Date("2026-12-14T10:00:00Z"));
  });

  it("never releases before the delivery, whatever the wait is", () => {
    // The condition that is not Etsy's: no wait, no buffer, and the answer is still the delivery.
    for (const waitDays of [0, 1, 2, 14]) {
      for (const bufferDays of [0, 3]) {
        const at = releaseAtFor({ soldAt: sold, deliveredAt: delivered, waitDays, bufferDays })!;
        expect(at.getTime()).toBeGreaterThanOrEqual(delivered.getTime());
      }
    }
    // A zero buffer releases at the delivery itself, which is the earliest any combination reaches.
    expect(releaseAtFor({ soldAt: sold, deliveredAt: delivered, waitDays: 0, bufferDays: 0 })).toEqual(
      delivered,
    );
  });

  it("has no date without a sale, a delivery, or either one", () => {
    // The clock starts at the sale, so a row without one cannot be dated - and a row that is not
    // delivered has not earned the question yet. Guessing "now" would release money on a status
    // somebody typed.
    expect(releaseAtFor({ soldAt: null, deliveredAt: delivered, waitDays: 14, bufferDays: 3 })).toBeNull();
    expect(releaseAtFor({ soldAt: sold, deliveredAt: null, waitDays: 14, bufferDays: 3 })).toBeNull();
    expect(releaseAtFor({ soldAt: "not a date", deliveredAt: delivered, waitDays: 14, bufferDays: 3 })).toBeNull();
  });

  it("treats a wait or buffer that is not a number as the shipped value", () => {
    expect(
      releaseAtFor({ soldAt: sold, deliveredAt: delivered, waitDays: Number.NaN, bufferDays: Number.NaN }),
    ).toEqual(
      new Date(
        Math.max(
          sold.getTime() + TRUST_NEW_SELLER_WAIT_DAYS * DAY,
          delivered.getTime() + TRUST_RELEASE_BUFFER_DAYS * DAY,
        ),
      ),
    );
  });
});

describe("the four numbers an admin can move", () => {
  it("answers the starting values when nothing is stored, and the stored value when one is", () => {
    const starting = trustThresholdsOf(null);
    expect(starting.minDeliveredOrders).toBe(TRUST_LADDER_DEFAULTS.minDeliveredOrders);
    expect(starting.releaseBufferDays).toBe(TRUST_RELEASE_BUFFER_DAYS);

    const stored = trustThresholdsOf({
      minDeliveredOrders: 5,
      maxCaseRateBps: 0,
      minAccountAgeDays: 0,
      releaseBufferDays: 0,
    });
    expect(stored).toEqual({
      minDeliveredOrders: 5,
      maxCaseRateBps: 0,
      minAccountAgeDays: 0,
      releaseBufferDays: 0,
    });
  });

  it("answers the starting value for a stored number the band refuses", () => {
    // A stored value outside its band is not a decision: it answers the starting value rather than
    // putting every seller on a year's hold because a typo landed in the row.
    const thresholds = trustThresholdsOf({
      minDeliveredOrders: 99_999,
      maxCaseRateBps: -1,
      minAccountAgeDays: 1.5,
      releaseBufferDays: TRUST_LADDER_BOUNDS.releaseBufferDays.max + 1,
    });
    expect(thresholds).toEqual(trustThresholdsOf(null));
  });

  it("refuses a number outside its band, and takes the edges", () => {
    for (const field of Object.keys(TRUST_LADDER_BOUNDS) as (keyof typeof TRUST_LADDER_BOUNDS)[]) {
      const { min, max } = TRUST_LADDER_BOUNDS[field];
      expect(isTrustThreshold(field, min)).toBe(true);
      expect(isTrustThreshold(field, max)).toBe(true);
      expect(isTrustThreshold(field, max + 1)).toBe(false);
      expect(isTrustThreshold(field, min - 1)).toBe(false);
      expect(isTrustThreshold(field, 1.5)).toBe(false);
      expect(isTrustThreshold(field, "20")).toBe(false);
    }
  });
});

describe("what a storefront may say about a shop's record", () => {
  it("publishes nothing at all below the floor", () => {
    // A shop with two orders and one case would otherwise publish 50%, which punishes it for being
    // new. Below the floor there is no count and no rate - not a rate with the count hidden.
    const thin = storefrontTrustOf(
      facts({ deliveredOrders: 2, deliveredInWindow: 2, casesInWindow: 1, caseRateBps: 5000 }),
    );
    expect(thin.publish).toBe(false);
    expect(thin.deliveredOrders).toBeNull();
    expect(thin.resolvedWithoutCaseBps).toBeNull();
    expect(thin.floorDeliveredOrders).toBe(STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS);
  });

  it("publishes the window's count and the share resolved without a case, at the floor", () => {
    const atFloor = storefrontTrustOf(
      facts({
        deliveredInWindow: STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS,
        casesInWindow: 1,
        caseRateBps: caseRateBpsOf(STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS, 1),
      }),
    );
    expect(atFloor.publish).toBe(true);
    expect(atFloor.deliveredOrders).toBe(STOREFRONT_TRUST_FLOOR_DELIVERED_ORDERS);
    // Nine of ten without a case.
    expect(atFloor.resolvedWithoutCaseBps).toBe(9000);
    expect(atFloor.windowDays).toBe(TRUST_CASE_WINDOW_DAYS);
  });

  it("counts the two figures over the same population", () => {
    // The count is the window's deliveries, which is the denominator of the rate. A lifetime count
    // printed beside a windowed rate would describe a different set of orders from the one scored.
    const shop = storefrontTrustOf(
      facts({ deliveredOrders: 900, deliveredInWindow: 40, casesInWindow: 2, caseRateBps: 500 }),
    );
    expect(shop.deliveredOrders).toBe(40);
    expect(shop.resolvedWithoutCaseBps).toBe(9500);
  });

  it("never reports more cases than deliveries, or a rate below zero", () => {
    // A case row can outlive the order it names, or be attached to an order outside the window. The
    // share is clamped so the line cannot read as a negative percentage.
    const odd = storefrontTrustOf(
      facts({ deliveredInWindow: 10, casesInWindow: 12, caseRateBps: 12000 }),
    );
    expect(odd.resolvedWithoutCaseBps).toBe(0);
  });
});
