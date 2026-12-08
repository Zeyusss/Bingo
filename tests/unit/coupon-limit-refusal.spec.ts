// Which limit refuses a use, and in what order.
//
// One comparison for nine places that used to write it out themselves: the
// checkout's claim, the coupon validation (four comparisons, before and after the
// sweep), the completion path (the cap and the buyer's allowance), and the undo
// path that asks whether a cancelled order's use may be counted again.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});

import { couponLimitRefusal } from "../../apps/order-service/src/utils/coupon-claim";

describe("couponLimitRefusal", () => {
  it("lets a use through when neither limit is reached", () => {
    expect(
      couponLimitRefusal({
        usedCount: 1,
        heldForCode: 1,
        maxUses: 10,
        usedByBuyer: 0,
        perUserLimit: 2,
      }),
    ).toBeNull();
  });

  it("counts redemptions and the claims in flight against the code's cap", () => {
    // The cap is the code's own population: a use somebody is holding is a use
    // the code cannot offer again, or the last use is sold twice.
    expect(couponLimitRefusal({ usedCount: 8, heldForCode: 2, maxUses: 10 })).toBe("cap");
    expect(couponLimitRefusal({ usedCount: 8, heldForCode: 1, maxUses: 10 })).toBeNull();
  });

  it("treats the last use as the cap and one short as room", () => {
    expect(couponLimitRefusal({ usedCount: 9, heldForCode: 0, maxUses: 10 })).toBeNull();
    expect(couponLimitRefusal({ usedCount: 10, heldForCode: 0, maxUses: 10 })).toBe("cap");
  });

  it("refuses on the buyer's own allowance", () => {
    expect(couponLimitRefusal({ usedByBuyer: 1, perUserLimit: 1 })).toBe("per-user");
    expect(couponLimitRefusal({ usedByBuyer: 0, perUserLimit: 1 })).toBeNull();
  });

  it("says the code is finished, not that it is the buyer's limit, when both are reached", () => {
    // The rule this predicate exists for. Two sites asked the buyer's allowance
    // first, so the same exhausted code said "your limit" to one buyer and
    // "finished" to the next. Neither let a use through; the sentence is the fact
    // that changed with who asked.
    expect(
      couponLimitRefusal({
        usedCount: 5,
        heldForCode: 0,
        maxUses: 5,
        usedByBuyer: 3,
        perUserLimit: 1,
      }),
    ).toBe("cap");
  });

  it("says no buyer was identified rather than counting them at zero uses", () => {
    // A per-user limit with no buyer is not a buyer under their limit: passing
    // would make the limit stop existing for whichever caller forgot an id.
    expect(couponLimitRefusal({ usedByBuyer: null, perUserLimit: 1 })).toBe("no-user");
  });

  it("asks nothing about a buyer when the code has no per-user limit", () => {
    expect(
      couponLimitRefusal({
        usedCount: 0,
        heldForCode: 0,
        maxUses: 5,
        usedByBuyer: null,
        perUserLimit: null,
      }),
    ).toBeNull();
  });

  it("throws when a per-user limit is asked about without the buyer's count", () => {
    // Undefined is a caller that forgot to count, and the comparison a missing
    // number would get is "no uses" - the answer that allows the use. Null is a
    // real answer: no buyer was identified. Only one of the two may pass
    // through, and this is the loud one.
    expect(() => couponLimitRefusal({ perUserLimit: 1 })).toThrow(
      /without the buyer's held uses/,
    );
  });

  it("treats a count that is not there as no uses", () => {
    expect(couponLimitRefusal({ usedCount: null, heldForCode: null, maxUses: 1 })).toBeNull();
    expect(couponLimitRefusal({ maxUses: 1 })).toBeNull();
    expect(couponLimitRefusal({})).toBeNull();
  });
});
