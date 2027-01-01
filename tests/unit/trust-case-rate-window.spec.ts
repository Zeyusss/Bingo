// The case rate's denominator is the window, not the shop's whole record.
//
// Both reviewers of the trust ladder found this hole independently: changing the census from
// `caseRateBpsOf(deliveredInWindow, casesInWindow)` to `caseRateBpsOf(deliveredOrders, casesInWindow)`
// left every test in the tree green, because every fixture's delivered orders sat inside the
// ninety-day window and the two counts were the same number. The swap is invisible to a fixture and
// not to a seller: a shop with a long clean record and one case this quarter has a rate over three
// per cent on the window and a rounding error over its whole life, and the second reading promotes it
// to the fast rung - the rung that pays out in two days - on a record nobody looked at.
//
// This is the case that holds it. The parameter it calls is named for the window too: `deliveredOrders`
// in a function whose contract is the window count is an invitation to make exactly that fold, which
// is why the two are named apart rather than left to the comment.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { aggregateRaw: jest.fn(async () => []) },
    order_cases: { aggregateRaw: jest.fn(async () => []) },
    shops: { findUnique: jest.fn(async () => null) },
  },
}));

import { trustFactsForShop } from "../../packages/libs/seller-trust";
import {
  TRUST_CASE_WINDOW_DAYS,
  trustRungOf,
  trustThresholdsOf,
} from "../../packages/utils/trust-ladder";

const DAY = 24 * 60 * 60 * 1000;

/** A shop's census, as the two aggregations and the age read answer it. */
const census = (all: number, inWindow: number, casesInWindow: number, accountAgeDays: number) => ({
  orders: { aggregateRaw: async () => [{ _id: "shop-1", all, inWindow }] },
  order_cases: { aggregateRaw: async () => [{ n: casesInWindow }] },
  shops: {
    findUnique: async () => ({
      sellers: { createdAt: new Date(Date.now() - accountAgeDays * DAY) },
    }),
  },
});

describe("the case rate the ladder decides on", () => {
  it("divides by the orders delivered in the window, not by the shop's whole record", async () => {
    // Four hundred deliveries over the shop's life, two of them inside the window, and one case
    // inside the window. Over the window that is one of two: 5000 basis points, far past the fast
    // rung's ceiling. Over the whole record it would be one of four hundred - twenty-five basis
    // points - and the shop would be promoted on a figure that describes none of its recent orders.
    const facts = await trustFactsForShop("shop-1", census(400, 2, 1, 400) as any);
    expect(facts).not.toBeNull();
    expect(facts!.deliveredOrders).toBe(400);
    expect(facts!.deliveredInWindow).toBe(2);
    expect(facts!.casesInWindow).toBe(1);
    expect(facts!.caseRateBps).toBe(5000);

    const { rung, reason } = trustRungOf(facts!, trustThresholdsOf(null));
    expect(rung).toBe("new");
    // The sentence names the rate that decided it, in the terms the seller would check.
    expect(reason).toContain("50.00%");
  });

  it("still reaches the fast rung when the whole record is inside the window and clean", async () => {
    // The control. Without it the case above would pass on a tree that always answers the slow rung,
    // which is a different bug wearing the same green: this shop meets all three criteria and has to
    // be promoted, so the case above is about the denominator rather than about the ladder refusing
    // everyone.
    const facts = await trustFactsForShop("shop-1", census(40, 40, 0, 400) as any);
    expect(facts!.caseRateBps).toBe(0);
    const { rung } = trustRungOf(facts!, trustThresholdsOf(null));
    expect(rung).toBe("established");
  });

  it("counts the window it says it counts", async () => {
    // The window is the module's number, not a second constant in this file: a cut that widens it
    // should move the count this read is measured over, and the case names the number it shipped with.
    expect(TRUST_CASE_WINDOW_DAYS).toBe(90);
    const facts = await trustFactsForShop("shop-1", census(10, 10, 0, 400) as any);
    expect(facts!.deliveredInWindow).toBe(10);
    expect(facts!.deliveredOrders).toBe(10);
  });
});
