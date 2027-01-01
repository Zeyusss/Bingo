// A fee of zero that was recorded, against a fee nobody recorded.
//
// `orders.platformFeeMinor` is non-nullable and defaults to 0, so a waived
// commission and a write that failed both read 0. The marker written with the fee
// is what separates them, and these cases pin the separation at each place a
// reader asks the question, because the answer decides whether a shop is paid.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn() },
    // The ledger's first row is read raw now; this double answers the pipeline from the same
    // `findFirst` answer each case installs, so no case has to be armed twice.
    ledger_entries: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { orderMoneyOf } from "@packages/utils/order-money";
import { feeUnknownForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const db = prisma as any;

// The bound is one read, through the raw pipeline: mirror whatever `findFirst` answers so a case
// that arms the ledger start arms both paths.
beforeEach(() => {
  db.ledger_entries.aggregateRaw.mockImplementation(async () => {
    const first = await db.ledger_entries.findFirst();
    return first ? [first] : [];
  });
});

const recorded = new Date("2026-12-08T00:00:00Z");

const order = (extra: Record<string, unknown> = {}) => ({
  total: 200,
  paymentMethod: "card",
  platformFeeMinor: 0,
  platformFeeRecordedAt: recorded,
  // The fields the fold reads and this fixture never stated. Null is what the fold already
  // priced for them, so the cases below are unchanged.
  refundedMinor: null,
  refundStatus: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  ...extra,
});

describe("a fee of zero", () => {
  it("is a fee of nothing when the marker is there, and the shop keeps the order", () => {
    const money = orderMoneyOf(order());

    expect(money.platformFee).toBe(0);
    expect(money.feeRecorded).toBe(true);
    expect(money.sellerEarning).toBe(200);
  });

  it("is an unknown fee when the same zero has no marker", () => {
    const money = orderMoneyOf(order({ platformFeeRecordedAt: null }));

    expect(money.platformFee).toBeNull();
    expect(money.feeRecorded).toBe(false);
    expect(money.sellerEarning).toBeNull();
  });

  it("stays a recorded zero through a partial refund, not an unknown one", () => {
    // 200 EGP order, 80 EGP back: the fee's share of what was kept is a share of
    // nothing, and it is a known nothing rather than a missing number.
    const money = orderMoneyOf(
      order({ refundedMinor: 8000, refundStatus: "refunded" }),
    );

    expect(money.netRevenue).toBe(120);
    expect(money.platformFee).toBe(0);
    expect(money.feeRecorded).toBe(true);
    expect(money.sellerEarning).toBe(120);
  });

  it("is not what the unknown-fee report selects, so a waived order is not listed", async () => {
    // The report is the reader that decides whether somebody is sent to repair a fee, so
    // this asks it rather than re-asking orderMoneyOf: feeUnknownForShop keeps an order
    // unless `feeRecorded === false`, and a report that read the fee for truthiness would
    // list every waived commission as a gap.
    db.ledger_entries.findFirst.mockResolvedValue({ createdAt: recorded });
    db.orders.findMany.mockResolvedValue([{ ...order(), id: "o-waived" }]);

    expect(await feeUnknownForShop("shop-1")).toEqual({ count: 0, orderIds: [] });

    // The control, so the case cannot pass by the report returning nothing for everything:
    // the same order with no marker is exactly what the report exists to find.
    db.orders.findMany.mockResolvedValue([
      { ...order({ platformFeeRecordedAt: null }), id: "o-unrecorded" },
    ]);

    expect(await feeUnknownForShop("shop-1")).toEqual({
      count: 1,
      orderIds: ["o-unrecorded"],
    });
  });
});

// The two bounds the report applies before it counts anything, neither of which had a case:
// a shop with no ledger entries counts nothing, and an order placed before the shop's ledger
// began is not counted. Both are what the repair's own line now states to an operator, so a
// sentence about them was true while the behaviour under it could be deleted with every spec
// mentioning this function still green.
describe("what the unknown-fee report leaves out", () => {
  const ledgerStart = new Date("2026-12-05T00:00:00Z");

  // The cases above share these mocks, and a call list that carries their calls is how a case
  // asserting "it never read the orders" passes or fails for the wrong test. Clear the calls,
  // keep the implementations each case sets for itself.
  beforeEach(() => {
    db.orders.findMany.mockClear();
    db.ledger_entries.findFirst.mockClear();
  });

  it("counts nothing for a shop whose ledger has no entries, and does not read its orders at all", async () => {
    // A shop that has never been credited has no beginning for the report to count from, and
    // the report says so by returning before it asks for any order. The orders below are what
    // it would count if that return went away, which is the mutation this case is written for.
    db.ledger_entries.findFirst.mockResolvedValue(null);
    db.orders.findMany.mockResolvedValue([
      { ...order({ platformFeeRecordedAt: null }), id: "o-before-any-ledger" },
      { ...order({ platformFeeRecordedAt: null }), id: "o-also-before" },
    ]);

    expect(await feeUnknownForShop("shop-1")).toEqual({ count: 0, orderIds: [] });
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("leaves out an order placed before the shop's ledger began, and names only the rest", async () => {
    db.ledger_entries.findFirst.mockResolvedValue({ createdAt: ledgerStart });
    const placed = (id: string, at: string) => ({
      ...order({ platformFeeRecordedAt: null }),
      id,
      createdAt: new Date(at),
    });
    const rows = [
      placed("o-older", "2026-12-01T00:00:00Z"),
      placed("o-on-the-day", "2026-12-05T00:00:00Z"),
      placed("o-later", "2026-12-09T00:00:00Z"),
    ];
    // The bound lives in the query, so the case reads the query and then answers it: the rows
    // that come back are the ones the where selects. Dropping the createdAt arm makes every row
    // eligible here, and the count below then reads 3.
    db.orders.findMany.mockImplementation(async (args: any) => {
      const since = args?.where?.createdAt?.gte;
      return since ? rows.filter((row) => row.createdAt >= since) : rows;
    });

    expect(await feeUnknownForShop("shop-1")).toEqual({
      count: 2,
      orderIds: ["o-on-the-day", "o-later"],
    });
    expect(db.orders.findMany.mock.calls[0][0].where).toEqual({
      shopId: "shop-1",
      status: "Paid",
      isDeleted: false,
      createdAt: { gte: ledgerStart },
    });
  });
});

// Row 4,412: the two claims the Payments page's fee line now makes, pinned against the reader that
// answers them. The sentence says a part refund's share ROUNDS and that an order a coupon took to
// nothing KEEPS its whole fee; both are claims about money, and a copy case alone would let the
// arithmetic move underneath the words.
describe("what the fee line on the payments page claims", () => {
  it("keeps the whole fee on an order a coupon took to nothing", () => {
    // The buyer kept nothing, so the sentence's own rule ("counted on what the buyer kept")
    // predicts a returned commission. The fee is taken on the pre-coupon total and the shop
    // carries the discount by design, so the whole 65.00 stays taken.
    const money = orderMoneyOf(
      order({ total: 0, platformFeeMinor: 6500, refundedMinor: 0, refundStatus: "refunded" }),
    );

    expect(money.platformFee).toBe(65);
    expect(money.feeRecorded).toBe(true);
  });

  it("returns a part refund's share rounded to the nearest piastre", () => {
    // 3.00 charged, 2.00 back, 1.00 kept; a 1.00 fee. The share is 100 * 100 / 300 = 33.33 minor
    // units, which is 0.33 and not 0.3333 - the sentence says "rounded to the nearest piastre"
    // because the provider's own reversal can land a piastre away from this.
    const money = orderMoneyOf(
      order({ total: 3, platformFeeMinor: 100, refundedMinor: 200, refundStatus: "refunded" }),
    );

    expect(money.platformFee).toBe(0.33);
  });
});
