// The seller dashboard's revenue reads the unattributed mark from the row's column, and the fold can
// now express the same fact (`unattributedAt`). A mark that stands in the log while the column is
// null therefore priced as clean revenue - the whole order total counted as kept - which is wrong in
// the seller's favour, the one direction a money figure must not be wrong in.
//
// No writer produces that state today: nothing appends `refund_unattributed` without the column, and
// the only writer that clears the column appends `refund_attributed` with it. So this is hardening
// rather than a repair - the shape is closed before a future writer opens it - and the case is
// written as two arms that must answer the same thing, because that is the claim: the two homes are
// one fact, not two.
//
// The arms are driven through `fetchShopStats`, the function the dashboard route calls, so what is
// asserted is the figure a seller is shown rather than a reader's return value.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn() },
    orders: { count: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;
const VERSION = 4;

/** A snapshot as a stored row carries it: the shape the fold writes, at a stated version. */
const snapshot = (over: Record<string, unknown> = {}) =>
  JSON.parse(
    JSON.stringify({
      version: VERSION,
      status: "Paid",
      deliveryStatus: "Shipped",
      moneyState: "paid",
      paymentTerms: "prepaid",
      refundedMinor: 0,
      committedMinor: null,
      problemOpen: false,
      problemResolved: false,
      caseOpen: false,
      wasDelivered: false,
      wasCancelled: false,
      unattributedAt: null,
      unknownKinds: [],
      ...over,
    }),
  );

/** One paid order worth 500.00 EGP, with the mark in whichever home the arm says. */
const row = (mark: "column" | "fold") => ({
  id: "order-1",
  total: 500,
  refundedMinor: null,
  refundStatus: "manual",
  refundSettledMinor: null,
  platformFeeMinor: 0,
  isDeleted: false,
  stateVersion: VERSION,
  refundUnattributedAt: mark === "column" ? new Date("2026-12-27T10:00:00Z") : null,
  stateProjection:
    mark === "fold" ? snapshot({ unattributedAt: "2026-12-27T10:00:00.000Z" }) : snapshot(),
});

const statsFor = async (mark: "column" | "fold") => {
  // Re-armed per call: the function reads the shop first and the ratings later, and a test that
  // drives both arms in one case would otherwise hand the second call the ratings row as its shop.
  db.shops.findUnique.mockReset();
  db.shops.findUnique
    .mockResolvedValueOnce({
      id: "shop-1",
      isDeleted: false,
      sellers: { isVerified: true, isBlocked: false, isDeleted: false },
    })
    .mockResolvedValue({ ratings: 4.5 });
  db.orders.findMany.mockResolvedValue([row(mark)]);
  return fetchShopStats("seller-1");
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique
    .mockResolvedValueOnce({
      id: "shop-1",
      isDeleted: false,
      sellers: { isVerified: true, isBlocked: false, isDeleted: false },
    })
    .mockResolvedValue({ ratings: 4.5 });
  db.products.count.mockResolvedValue(1);
  db.orders.count.mockResolvedValue(1);
  db.orders.aggregateRaw.mockResolvedValue([]);
  db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 10 });
});

describe("the seller dashboard and the unattributed mark's two homes", () => {
  it("prices a mark in the fold exactly as it prices one on the column", async () => {
    const column = await statsFor("column");
    const fold = await statsFor("fold");

    // The figure the card leads with. Parity is the claim: the two homes are one fact.
    expect(fold.totalRevenue).toBe(column.totalRevenue);
    // And the answer is zero, not the order's full total - which is what a reader that cannot see
    // the fold's mark reports, and the overstatement this case exists to catch.
    expect(column.totalRevenue).toBe(0);
    expect(fold.totalRevenue).toBe(0);
  });

  it("does not count either arm as a sale, so the rate cannot disagree with the figure", async () => {
    const column = await statsFor("column");
    const fold = await statsFor("fold");

    // A row worth no revenue is not a sale on this card; the numerator is counted from the same
    // rows the figure is priced from, which is why the two cannot disagree.
    expect(fold.conversionRate).toBe(column.conversionRate);
    expect(column.conversionRate).toBe(0);
  });

  it("asks the both-homes readers, and no longer the column-only ones", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../apps/seller-service/src/utils/dashboardData.ts"),
      "utf8",
    );

    // A revert to the column-only readers would leave the two arms above passing on the column arm
    // and failing on the fold arm - but only for as long as someone keeps that arm. The wiring is
    // pinned so the reader and the call cannot drift apart.
    const columnOnly = source.match(/(?<!BothHomes)\brevenueOf\(/g) ?? [];
    const reportedOnly = source.match(/(?<!BothHomes)\breportedRevenueOf\(/g) ?? [];
    expect(columnOnly).toHaveLength(0);
    expect(reportedOnly).toHaveLength(0);
    expect(source).toMatch(/revenueOfBothHomes\(/);
    expect(source).toMatch(/reportedRevenueOfBothHomes\(/);
  });
});
