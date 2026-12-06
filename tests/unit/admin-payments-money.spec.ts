// The admin Payments page's two money columns, answered by the server.
//
// Row 408. The page printed a "Seller Earning" and an "Admin Fee" on every row
// `getAdminOrders` returned, and the list returns every order that is not
// soft-deleted - the status filter defaults to all. So a checkout nobody paid
// for, an abandoned cart and a refunded order all printed a fee and a seller
// share, computed in the browser from `total`. The one screen where an operator
// reads a figure as revenue was reporting money that never arrived and money
// that had gone back.
//
// These tests pin the server's answer: the numbers come from the same module the
// seller's Payments page uses, they are net of refunds, they are absent - not
// zero - when the order took no money, and they are absent too when money was
// taken but no fee was ever recorded. Prisma is mocked, so this proves the
// mapping and the projection, not the query's result.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getAdminOrders } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (rows: any[]) => {
  db.orders.findMany.mockResolvedValue(rows);
  db.orders.count.mockResolvedValue(rows.length);
  const res = makeRes();
  await getAdminOrders({ query: {} } as any, res, jest.fn());
  return { res, select: db.orders.findMany.mock.calls[0][0].select };
};

// The shapes the payments list actually holds, at 1,000 EGP each: one paid by
// card with the fee the intent recorded (10,000 minor units = 100.00 EGP), one
// refunded in full, one checkout that never paid, one cash order at the door.
const order = (id: string, extra: Record<string, any>) => ({
  id,
  total: 1000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  platformFeeMinor: 10000,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  user: null,
  shop: null,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("getAdminOrders money columns (row 408)", () => {
  it("nets a refunded order and reports nothing for an order that took no money", async () => {
    const { res } = await run([
      order("paid", {}),
      order("refunded", { refundedMinor: 100000, refundStatus: "refunded" }),
      order("unpaid", { status: "pending_payment" }),
      order("abandoned", { status: "abandoned" }),
      order("cash-at-door", { status: "Pending", paymentMethod: "Cash on Delivery", platformFeeMinor: 0 }),
    ]);

    const byId = (id: string) => res.json.mock.calls[0][0].orders.find((o: any) => o.id === id);

    // Paid: the fee the intent recorded, and the shop's share of it. 100 and 900
    // are literals, not the rate applied in the test: the point is that the
    // recorded column is what the screen shows.
    expect(byId("paid").platformFee).toBe(100);
    expect(byId("paid").sellerEarning).toBe(900);
    expect(byId("paid").tookMoney).toBe(true);
    expect(byId("paid").feeRecorded).toBe(true);

    // Refunded in full: the money went back, and processRefund sends
    // refund_application_fee, so no fee and no earning are left behind. The old
    // page printed 100 and 900 on this row.
    expect(byId("refunded").platformFee).toBe(0);
    expect(byId("refunded").sellerEarning).toBe(0);

    // Nothing was collected on these three, so there is no number to print - and
    // null is not zero: zero is what a fully refunded order reads.
    for (const id of ["unpaid", "abandoned", "cash-at-door"]) {
      expect(byId(id).platformFee).toBeNull();
      expect(byId(id).sellerEarning).toBeNull();
      expect(byId(id).tookMoney).toBe(false);
    }
  });

  it("nets a partial refund to what was kept", async () => {
    const { res } = await run([order("partial", { refundedMinor: 40000, refundStatus: "refunded" })]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.platformFee).toBe(60);
    expect(row.sellerEarning).toBe(540);
  });

  it("keeps the full figures while a refund is only a reservation, and says so", async () => {
    // refundRecord writes the whole total with a status that is not "refunded":
    // the money has not moved, so the figures stay at full value - the same
    // reservation rule every dashboard uses - and the row carries the flag that
    // lets the screen say the money is on its way back.
    const { res } = await run([
      order("reserved", { refundedMinor: 100000, refundStatus: "pending" }),
    ]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.platformFee).toBe(100);
    expect(row.sellerEarning).toBe(900);
    expect(row.refundReserved).toBe(true);
  });

  it("says the fee is not recorded instead of printing zero", async () => {
    // A card order whose fee was never written: the column defaults to 0, so it
    // cannot be told apart from a recorded zero. Money was taken - tookMoney is
    // true - but the fee is unknown, and 0.00 would claim the platform took
    // nothing.
    const { res } = await run([order("legacy", { platformFeeMinor: 0 })]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.tookMoney).toBe(true);
    expect(row.feeRecorded).toBe(false);
    expect(row.platformFee).toBeNull();
    expect(row.sellerEarning).toBeNull();
  });

  it("reads a row whose isDeleted was not selected as no sale", async () => {
    // The failure this guards: the projection once left `isDeleted` out, so every
    // row answered `undefined`, `countsAsSale` said no, and the whole page read
    // "Not paid". The fix is the column in the select, asserted above; this pins
    // what the code does when it is missing, so the two cannot drift apart again
    // without a test saying which one is wrong.
    const legacy: any = order("not-selected", {});
    delete legacy.isDeleted;

    const { res } = await run([legacy]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.tookMoney).toBe(false);
    expect(row.platformFee).toBeNull();
  });

  it("does not count a row the query cannot see either", async () => {
    // A pre-backfill row with no isDeleted. The list's filter cannot match an
    // absent field on this client, so the row would not be returned at all; the
    // in-memory sale test now answers the same way, so a count and a money figure
    // built from the same rows cannot disagree about it.
    const legacy: any = order("legacy-isDeleted", {});
    delete legacy.isDeleted;

    const { res } = await run([legacy]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.tookMoney).toBe(false);
    expect(row.platformFee).toBeNull();
    expect(row.sellerEarning).toBeNull();
  });

  it("asks the database for the columns the money module reads", async () => {
    const { select } = await run([]);

    expect(select?.total).toBe(true);
    // Without this the list's rows answer `undefined` to countsAsSale and every
    // one of them prints "Not paid" - which is exactly what shipped once, and the
    // fixture's own `isDeleted: false` hid it.
    expect(select?.isDeleted).toBe(true);
    expect(select?.platformFeeMinor).toBe(true);
    expect(select?.paymentMethod).toBe(true);
    expect(select?.refundedMinor).toBe(true);
    expect(select?.refundStatus).toBe(true);
    expect(select?.refundUnattributedAt).toBe(true);
  });
});
