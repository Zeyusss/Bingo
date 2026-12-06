// One rate, one rounding rule. The rate used to live in four places: the
// service that charges it, two screens that display a seller's fee, and a column
// header that spelled out the percentage. These are the properties the shared
// helper has to hold so those four cannot disagree.
import {
  PLATFORM_FEE_RATE,
  platformFee,
  platformFeeMinorUnits,
} from "../../packages/utils/platform-fee";

const totals = [50, 99.99, 200, 1234.56, 4999.99];

describe("platformFee", () => {
  // Stripe is charged in minor units, so the fee has to be a whole number of
  // piastres: floored in major units instead, a fee of 0.005 EGP would be a
  // piastre the intent never charged.
  it("is charged in whole piastres", () => {
    for (const total of totals) {
      expect(Number.isInteger(platformFeeMinorUnits(total))).toBe(true);
    }
  });

  // What a seller sees is the number the intent charged, not a second
  // calculation that happens to round the same way most of the time.
  it("displays exactly the piastres it charges", () => {
    for (const total of totals) {
      expect(Math.round(platformFee(total) * 100)).toBe(
        platformFeeMinorUnits(total),
      );
    }
  });

  it("never takes more than the order is worth", () => {
    for (const total of totals) {
      expect(platformFee(total)).toBeGreaterThanOrEqual(0);
      expect(platformFee(total)).toBeLessThan(total);
    }
  });

  // The one place the rate is written. A test that asserted the rate itself
  // would fail the day someone changes it on purpose; this asserts that the
  // charge follows it.
  it("prices an order from the shared rate", () => {
    expect(platformFeeMinorUnits(200)).toBe(
      Math.floor(Math.round(200 * 100) * PLATFORM_FEE_RATE),
    );
  });
});
