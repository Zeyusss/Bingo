// The order detail's case read on a case row whose refund status carries whitespace.
//
// `getOrderDetails` reads the case rows and keeps the ones carrying a refund state, for the admin
// header and for the seller's chargeback classification. Both filters read the column through
// `isRefundState` now. Padded, a case that records a refund was dropped from the payload and the
// card fell back to the order's own row - a case the page needs as its evidence, gone.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const row = (extra: Record<string, any> = {}) => ({
  id: oid,
  userId: "user-1",
  shopId: "shop-1",
  status: "Paid",
  paymentMethod: "Credit Card",
  deliveryStatus: "Packed",
  refundStatus: null,
  couponCode: null,
  shippingAddressId: null,
  shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
  items: [],
  fundsFrozenAt: null,
  openCaseId: null,
  ...extra,
});

const selectFrom = (source: Record<string, any>, select?: Record<string, boolean>) => {
  if (!select) return { ...source };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) if (select[key]) out[key] = source[key];
  return out;
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: "admin" | "seller" | "user", source: Record<string, any>) => {
  db.orders.findUnique.mockImplementation((args: any) => Promise.resolve(selectFrom(source, args?.select)));
  const res = makeRes();
  await getOrderDetails({ params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any, res as any, jest.fn());
  return res.json.mock.calls[0][0].order;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.users.findUnique.mockResolvedValue({ name: "Amina", email: "amina@example.com" });
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
});

describe("the order detail keeps a case whose refund status carries whitespace", () => {
  it("admin: a padded case row still reaches the payload", async () => {
    db.order_cases.aggregateRaw.mockResolvedValue([
      { id: "case-1", shopId: "shop-1", refundStatus: "refunded ", decisionOutcome: "refund", decidedAt: new Date("2026-12-01T10:00:00Z"), reasonCode: null },
    ]);
    const order = await run("admin", row());

    // The header names the case's refund state. Raw, the padded row fails the filter and the
    // payload carries no case at all - the card falls back to the order's own row on the one order
    // a case is the evidence for.
    expect(order.refundCaseStatus).toBeTruthy();
    expect(String(order.refundCaseStatus).trim()).toBe("refunded");
  });

  it("seller: a padded case row still classifies the chargeback close", async () => {
    // The seller branch keeps the case row the same way the admin one does, then classifies its
    // close reason. Padded, the row is dropped and the close reason is null on the one order the
    // case is the evidence for.
    db.order_cases.aggregateRaw.mockResolvedValue([
      {
        id: "case-1",
        shopId: "shop-1",
        refundStatus: "refunded ",
        decisionOutcome: "refund",
        decidedAt: new Date("2026-12-01T10:00:00Z"),
        reasonCode: null,
        refundCloseReason: "chargeback_closed_without_payout",
      },
    ]);
    const order = await run("seller", row({ chargebackLostAt: new Date("2026-12-02T10:00:00Z") }));

    expect(order.refundCaseCloseReason).toBe("chargeback_closed_without_payout");
  });
});
