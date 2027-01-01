// Row 1053 / issue #1063: the fee is taken on the pre-coupon total and split across a
// session's orders by each order's pre-coupon weight, while an order's own revenue is
// what it charged after its coupon. Nothing clamps a per-order share to that order's
// own total, so an order whose coupon left it a small charge can owe more fee than it
// earned. Every reader dropped the negative instead of carrying it, so the session's
// per-shop earnings added to more than the money that exists and the platform funded
// the gap.
//
// The worked example these fixtures come from, two shops in one session: shop A is
// 1,000.00 EGP before a 990.00 coupon, so its total is 10.00; shop B is 50.00 with no
// coupon. preCouponTotal is 1,050.00 and the buyer pays 60.00, so at a 5% rate the
// session fee is 52.50, under the 60.00 cap, and the cap does not bite. Split by
// pre-coupon weight, A carries 50.00 of it and B carries 2.50. A earned 10.00 and owes
// 50.00: minus 40.00. B earned 47.50, and the two together are the 7.50 that exists.
//
// A zeroed order is the other half of this row and not the shape that makes the
// negative reachable: the fee reader refuses a zero total before an earning can be
// computed, so that order read as an unknown fee rather than a negative one, and the
// repair went hunting for a fee that was recorded. A small positive total needs no
// such guard, which is why it is the case that was missing.
//
// The decided direction is to carry the negative as a debit row rather than clamp it:
// the shop's balance goes negative, the sum holds, and the wallet already prints what
// the shop owes.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Both readers go to the raw path: a typed filter on `shopId` is cast to an ObjectId before
    // it is sent, so it cannot ask an `@db.ObjectId` column for the plain string it also holds.
    // A double with only `findMany` answers nothing and every case here would read zero.
    orders: { findMany: jest.fn(), aggregateRaw: jest.fn() },
    ledger_entries: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { orderMoneyOf } from "@packages/utils/order-money";
import { earningEntryFor } from "@packages/utils/seller-ledger";
import { platformFeeMinorUnits, splitSessionFee } from "@packages/utils/platform-fee";
import { feeUnknownForShop, paidDirectlyToSellerMinor } from "../../apps/order-service/src/utils/seller-ledger-write";

// A raw reply, not a typed one: `orders.id` is `@map("_id")`, so a stored document carries `_id`
// and the reader renames it back. The columns ride along as they are.
const asRaw = (rows: Array<Record<string, any>>) => rows.map((row) => ({ _id: row.id, ...row }));

// Shop A's order: 10.00 charged after a 990.00 coupon, carrying 50.00 of the session's
// fee, so its share is larger than its own charge.
const smallChargedOrder = (over: Record<string, any> = {}) => ({
  id: "order-a",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  fundsHeldBy: "platform",
  total: 10,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-12-08T09:00:00Z"),
  refundedMinor: 0,
  refundStatus: null,
  discountAmount: 990,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-12-08T09:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  createdAt: new Date("2026-12-08T08:00:00Z"),
  ...over,
});

// Shop B's order: 50.00 charged, 2.50 of fee.
const ordinaryOrder = (over: Record<string, any> = {}) =>
  smallChargedOrder({
    id: "order-b",
    total: 50,
    platformFeeMinor: 250,
    discountAmount: 0,
    ...over,
  });

describe("a fee share larger than the order's own charge", () => {
  it("carries it as a debit row instead of dropping it", () => {
    // The case that was missing. At the base this returned null, so the shop kept no
    // row at all and the 40.00 the platform had funded was nowhere in the ledger.
    const money = orderMoneyOf(smallChargedOrder() as any);
    expect(money.sellerEarning).toBe(-40);

    const entry = earningEntryFor(smallChargedOrder() as any);
    expect(entry).not.toBeNull();
    expect(entry!.direction).toBe("debit");
    expect(entry!.amountMinor).toBe(4000);
    expect(entry!.memo).toMatch(/coupon/);
  });

  it("takes it off the figure for a shop the platform paid directly", async () => {
    // A destination charge paid the seller directly, so there is no ledger row to carry
    // the fee and this sum is the wallet's figure. Dropping the negative read 4750 where
    // the two orders together hold 750.
    (prisma as any).orders.aggregateRaw.mockResolvedValue(
      asRaw([smallChargedOrder({ fundsHeldBy: "seller" }), ordinaryOrder({ fundsHeldBy: "seller" })]),
    );

    await expect(paidDirectlyToSellerMinor("shop-1")).resolves.toBe(750);
  });
});

describe("a zeroed order's fee, which is the repair half of the row", () => {
  const zeroCharged = (over: Record<string, any> = {}) =>
    smallChargedOrder({ id: "order-zero", total: 0, platformFeeMinor: 100, discountAmount: 1000, ...over });

  it("reads a recorded fee as known instead of sending the repair after it", () => {
    // Null here said the fee was unknown, and feeUnknownForShop read that as a fee
    // nobody recorded on an order that was charged nothing.
    const money = orderMoneyOf(zeroCharged() as any);
    expect(money.platformFee).toBe(1);
    expect(money.sellerEarning).toBe(-1);
  });

  it("still refuses to guess a fee that was never recorded", () => {
    // The distinction the marker exists for: 0 with no marker is an absent write, not a
    // waived commission.
    const money = orderMoneyOf(zeroCharged({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any);
    expect(money.platformFee).toBeNull();
    expect(earningEntryFor(zeroCharged({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any)).toBeNull();
  });
});

describe("an order that earned normally", () => {
  it("keeps a credit, so the debit is not every earning row", () => {
    const entry = earningEntryFor(ordinaryOrder() as any);
    expect(entry!.direction).toBe("credit");
    expect(entry!.amountMinor).toBe(4750);
  });
});

// The session the issue was measured on, driven through the arithmetic the checkout uses
// rather than through shares typed by hand.
//
// The carry is in the tree since 010e07d8: a share larger than the order's charge reaches
// the ledger as a debit. What was never pinned is the seam the issue warns about - "do not
// clamp the per-order share at the order's own charge: it moves the missing 100 onto the
// platform silently, still leaves the sum wrong (900 + 0 against 800), and looks right on
// every screen". A clamp there keeps the session's total balanced, so an assertion on the
// sum cannot see it: the per-row share and the per-row direction are what fail. Those are
// the assertions doing the work in the cases below, and the sum is the second check.

const sessionOf = (
  rows: Array<{ id: string; total: number; discountAmount: number }>,
  chargeEgp: number,
  preCouponEgp: number,
) => {
  // The checkout's own fee: the rate on the pre-coupon total, capped at the charge.
  const feeMinor = Math.min(platformFeeMinorUnits(preCouponEgp, 0.1), Math.round(chargeEgp * 100));
  return { feeMinor, shares: splitSessionFee(rows, feeMinor, preCouponEgp) };
};

const sessionOrder = (
  row: { id: string; total: number; discountAmount: number },
  share: { feeMinor: number },
  over: Record<string, any> = {},
) =>
  smallChargedOrder({
    id: row.id,
    total: row.total,
    discountAmount: row.discountAmount,
    platformFeeMinor: share.feeMinor,
    ...over,
  });

const heldBySignedEntries = (entries: Array<{ direction: string; amountMinor: number } | null>) =>
  entries.reduce(
    (sum, entry) => sum + (entry!.direction === "debit" ? -entry!.amountMinor : entry!.amountMinor),
    0,
  );

describe("a 100% code on one shop of two", () => {
  // The issue's own measurement: 2,000.00 of cart before a 1,000.00 code on one shop, so
  // the buyer pays 1,000.00, the session fee is 200.00, and each shop carries 100.00 of it
  // because each was worth 1,000.00 before its coupon.
  const rows = [
    { id: "order-free", total: 0, discountAmount: 1000 },
    { id: "order-plain", total: 1000, discountAmount: 0 },
  ];
  const { feeMinor, shares } = sessionOf(rows, 1000, 2000);

  it("writes the coded row its whole share rather than clamping it to what the row charged", () => {
    expect(feeMinor).toBe(20000);
    expect(shares).toEqual([
      { id: "order-free", feeMinor: 10000 },
      { id: "order-plain", feeMinor: 10000 },
    ]);
  });

  it("carries the coded row as a debit, and the two rows add up to the money that exists", () => {
    const entries = rows.map((row, index) => earningEntryFor(sessionOrder(row, shares[index]) as any));

    expect(entries[0]).toMatchObject({
      entryType: "sale_earning",
      direction: "debit",
      amountMinor: 10000,
    });
    expect(entries[1]).toMatchObject({
      entryType: "sale_earning",
      direction: "credit",
      amountMinor: 90000,
    });

    // 1,000.00 collected and 200.00 of fee leaves 800.00 for the shops, which is what the
    // two rows say once the debit is signed.
    expect(heldBySignedEntries(entries)).toBe(80000);
  });
});

describe("a 100% code on the middle shop of three", () => {
  // Two rows cannot tell a correct weight from a wrong one: whatever the weights are, the
  // remainder lands on the last row and the array comes out plausible. Three rows with the
  // code in the middle can, and the middle row is also where a clamp would hide.
  const rows = [
    { id: "a", total: 300, discountAmount: 0 },
    { id: "z", total: 0, discountAmount: 700 },
    { id: "c", total: 400, discountAmount: 0 },
  ];
  const { feeMinor, shares } = sessionOf(rows, 700, 1400);

  it("gives the coded row its pre-coupon weight of the fee", () => {
    expect(feeMinor).toBe(14000);
    expect(shares).toEqual([
      { id: "a", feeMinor: 3000 },
      { id: "z", feeMinor: 7000 },
      { id: "c", feeMinor: 4000 },
    ]);
  });

  it("carries the middle row as the debit, and the three rows still add to the money that exists", () => {
    const entries = rows.map((row, index) => earningEntryFor(sessionOrder(row, shares[index]) as any));

    expect(entries[0]).toMatchObject({ direction: "credit", amountMinor: 27000 });
    expect(entries[1]).toMatchObject({ direction: "debit", amountMinor: 7000 });
    expect(entries[2]).toMatchObject({ direction: "credit", amountMinor: 36000 });

    // 700.00 collected less the 140.00 fee.
    expect(heldBySignedEntries(entries)).toBe(56000);
  });
});

describe("the report that hunts a fee nobody recorded", () => {
  it("does not list a zeroed order whose fee was recorded", async () => {
    // The second half of the issue: because the fee reader answered null for a zero total,
    // this report listed a zeroed order as a fee nobody recorded and sent someone after a
    // repair the order did not need. The control is in the same read, so a report that
    // simply returned nothing cannot pass this.
    (prisma as any).ledger_entries.aggregateRaw.mockResolvedValue([
      { createdAt: new Date("2026-12-08T00:00:00Z") },
    ]);
    // The bound is read raw now; this report still reads its orders through the typed select.
    (prisma as any).orders.findMany.mockResolvedValue([
      sessionOrder({ id: "o-zero", total: 0, discountAmount: 1000 }, { feeMinor: 100 }),
      sessionOrder(
        { id: "o-unrecorded", total: 500, discountAmount: 0 },
        { feeMinor: 0 },
        { platformFeeRecordedAt: null },
      ),
    ]);

    expect(await feeUnknownForShop("shop-1")).toEqual({ count: 1, orderIds: ["o-unrecorded"] });
  });
});
