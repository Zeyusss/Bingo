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
// seller's Payments page uses, they are net of refunds, and they are absent - not
// zero - when the order took no money. Prisma is mocked, so this proves the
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
import { platformFee } from "@packages/utils/platform-fee";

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

// The four shapes the payments list actually holds, at 1,000 EGP each except the
// cash order: one paid, one refunded in full, one checkout that never paid, one
// cash order waiting at the door.
const order = (id: string, extra: Record<string, any>) => ({
  id,
  total: 1000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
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
      order("cash-at-door", { status: "Pending", paymentMethod: "Cash on Delivery" }),
    ]);

    const byId = (id: string) => res.json.mock.calls[0][0].orders.find((o: any) => o.id === id);

    // Paid: the fee the intent charged and the shop's share of it.
    expect(byId("paid").platformFee).toBe(platformFee(1000));
    expect(byId("paid").sellerEarning).toBe(1000 - platformFee(1000));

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
    }
  });

  it("nets a partial refund to what was kept", async () => {
    const { res } = await run([order("partial", { refundedMinor: 40000, refundStatus: "refunded" })]);

    const row = res.json.mock.calls[0][0].orders[0];
    expect(row.platformFee).toBe(platformFee(600));
    expect(row.sellerEarning).toBe(600 - platformFee(600));
  });

  it("keeps the list population: every order is still returned, with or without money", async () => {
    const { res } = await run([
      order("paid", {}),
      order("unpaid", { status: "pending_payment" }),
    ]);

    const body = res.json.mock.calls[0][0];
    expect(body.orders).toHaveLength(2);
    expect(body.total).toBe(2);
  });

  it("selects the refund columns the answer depends on", async () => {
    const { select } = await run([]);

    expect(select.refundedMinor).toBe(true);
    expect(select.refundStatus).toBe(true);
    expect(select.refundUnattributedAt).toBe(true);
    expect(select.total).toBe(true);
  });
});
