// Row 1161: the wallet's coupon line prorated the seller's discount on `refundedMinor`, the
// commitment column, which `refundRecord` writes at the FULL total the moment a refund is
// committed or reserved. So a queued, manual or reserved refund cut the coupon line before
// any money moved, and a full reservation dropped it to zero while the order still counted
// at full value on the revenue line beside it - the seller shown carrying less coupon cost
// than they carry, on the line the wallet exists to show.
//
// The kept fraction now comes from `netRevenueOf`, the function the revenue line is built
// from, so the two lines cannot disagree about the same order.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    // The population is read as one raw pipeline, because a typed filter cannot ask a
    // `@db.ObjectId` column for both of the types it holds. `ledger_entries` is reached inside
    // that pipeline's `$lookup`, so there is no second member to declare.
    orders: { aggregateRaw: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { discountMinorForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const db = prisma as any;

const order = (over: Record<string, any> = {}) => ({
  discountAmount: 20, // 20.00 off
  total: 100, // a 100.00 order
  refundedMinor: null,
  refundStatus: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  ...over,
});

// A raw reply, not a typed one: `orders.id` is `@map("_id")`, so the document carries `_id` and
// the reader renames it. The coupon column rides along with the order's other money columns.
const cost = async (row: Record<string, any>) => {
  db.orders.aggregateRaw.mockResolvedValue([{ _id: "order-1", ...row }]);
  return discountMinorForShop("shop-1");
};

const pipelineOf = () => db.orders.aggregateRaw.mock.calls[0][0].pipeline;

beforeEach(() => jest.clearAllMocks());

describe("the coupon line follows what moved, not what was promised", () => {
  it("keeps the full cost on an order with no refund", async () => {
    expect(await cost(order())).toBe(2000);
  });

  it("keeps the full cost when a refund is committed but nothing has moved", async () => {
    // The commitment column carries the whole order the moment a refund is committed or
    // reserved. Nothing has left, so the seller still carries the coupon.
    expect(
      await cost(order({ refundedMinor: 10000, refundStatus: "manual_pending", refundSettledMinor: null })),
    ).toBe(2000);
    expect(await cost(order({ refundedMinor: 10000, refundStatus: "pending" }))).toBe(2000);
  });

  it("cuts the cost in proportion when part of the money actually went back", async () => {
    // Half the order settled back: the seller kept half, so they carry half the coupon.
    expect(await cost(order({ refundedMinor: 10000, refundSettledMinor: 5000 }))).toBe(1000);
  });

  it("drops the cost to nothing once the order is fully refunded", async () => {
    expect(
      await cost(order({ refundedMinor: 10000, refundStatus: "refunded", refundSettledMinor: 10000 })),
    ).toBe(0);
  });

  it("counts nothing on an order whose refund cannot be attributed", async () => {
    // `netRevenueOf` counts an unattributed order at nothing, so the coupon line follows it
    // to nothing. The wallet reports the unattributed money on its own line
    // (`unattributedMinorForShop`), so the coupon line stepping away hides nothing, and zero
    // is the generous direction on a cost line: the seller is charged nothing for a coupon on
    // that order and the platform carries it.
    expect(
      await cost(order({ refundUnattributedAt: new Date("2026-12-01T10:00:00.000Z"), refundedMinor: null })),
    ).toBe(0);
  });

  it("agrees with the revenue line on every one of those shapes", async () => {
    // The point of reading the same function: kept cost and kept revenue are one story.
    const shapes = [
      order(),
      order({ refundedMinor: 10000, refundStatus: "manual_pending" }),
      order({ refundedMinor: 10000, refundSettledMinor: 5000 }),
      order({ refundedMinor: 10000, refundStatus: "refunded", refundSettledMinor: 10000 }),
      order({ refundUnattributedAt: new Date("2026-12-01T10:00:00.000Z"), refundedMinor: null }),
    ];
    for (const shape of shapes) {
      const keptCost = await cost(shape);
      const { netRevenueOf } = require("@packages/utils/order-status");
      const keptRevenue = Math.round(netRevenueOf(shape) * 100);
      // The coupon is 20% of the order, so the cost the seller carries is 20% of what they
      // kept. Equality here is what a second opinion about the same order cannot produce.
      expect(keptCost).toBe(Math.round(2000 * (keptRevenue / 10000)));
    }
  });
});

// The other half of the same read: which orders the line is computed over.
//
// `orders.shopId`, `ledger_entries.shopId` and `ledger_entries.orderId` are `@db.ObjectId`, and
// live rows hold the plain string too - a hand seed, a restore or a one-off script writes it.
// Prisma casts every 24-hex string it is handed to an ObjectId before sending the filter, and
// MongoDB compares types as well as values, so a typed read saw only the half of a shop written
// the way the app writes it. The line was then computed correctly over the wrong population: a
// seller's wallet showing less discount than the shop gave. These cases pin the shape of the read
// that answers both forms; `tests/integration/seller-ledger-discount-both-id-types-live.spec.ts`
// is the one that measures it against a real server.
describe("the population the coupon line is computed over", () => {
  const eitherType = { $in: [{ $oid: "shop-1" }, "shop-1"] };

  it("asks for both id types on the shop, and both on the ledger rows", async () => {
    await cost(order());
    const pipeline = pipelineOf();
    expect(pipeline[0]).toEqual({ $match: { shopId: eitherType } });

    const lookup = pipeline[2].$lookup;
    expect(lookup.from).toBe("ledger_entries");
    expect(lookup.pipeline[0].$match).toEqual({
      account: "seller",
      shopId: eitherType,
      entryType: "sale_earning",
    });
  });

  it("matches a ledger row's order id in both forms", async () => {
    // Both arms, whichever way the order itself is keyed: a row stored the other way from its
    // order is the same two-form problem one level down, and the one a typed re-read lost.
    await cost(order());
    const arms = pipelineOf()[2].$lookup.pipeline[1].$match.$expr.$or;
    expect(arms).toHaveLength(2);
    expect(arms[0]).toEqual({ $eq: ["$orderId", "$$orderKey"] });
    expect(arms[1]).toEqual({
      $eq: [{ $toString: { $ifNull: ["$orderId", ""] } }, { $toString: "$$orderKey" }],
    });
  });

  it("carries the coupon column and every column the kept fraction reads", async () => {
    // A raw read is exactly where a missing column becomes a zero: without `discountAmount` the
    // line is nothing, and without the refund columns the kept fraction is wrong in the
    // generous direction.
    await cost(order());
    expect(pipelineOf()[1].$project).toMatchObject({
      discountAmount: 1,
      total: 1,
      refundedMinor: 1,
      refundSettledMinor: 1,
      refundStatus: 1,
      refundUnattributedAt: 1,
      paymentIntentId: 1,
    });
  });

  it("counts only orders the shop has an earning row on", async () => {
    await cost(order());
    expect(pipelineOf()).toContainEqual({ $match: { "earningRows.0": { $exists: true } } });
  });

  it("throws rather than answering zero when the reply is not a list of rows", async () => {
    // Zero is a figure the wallet prints beside the seller's money; a reply this reader cannot
    // read is a failed read, not an empty coupon line.
    db.orders.aggregateRaw.mockResolvedValue(undefined);
    await expect(discountMinorForShop("shop-1")).rejects.toThrow(/not a list of rows/);
  });
});
