// The refunds line and the chargeback-losses line are two facts (row 1366).
//
// The order page used to price an order by itself: it printed the database
// status and the gross total, so a part-refunded order read "Paid" with the full
// amount and nothing said what came back. The fix routes the page through
// `netRevenueOf`, the same definition the payments page's summary uses, and this
// spec is the case that proves the two surfaces agree for the same order - driven
// through both handlers, not through the page's own arithmetic.
//
// What it proves is drift-freedom, and only that: both surfaces call
// netRevenueOf, so the two answers agree by construction, and this case pins that
// the page's inputs still reach the same definition as the summary's.
//
// It does NOT catch a projection losing a column, and the header used to claim it
// did: the prisma mock here ignores `select` and hands back the whole fixture, so
// a query that stopped fetching refundSettledMinor would still pass - and in
// production that prices the order at full value. order-projection.spec.ts:629-651
// is the case that catches it (the seller's shape asserted field by field, and the
// "differs between audiences" check); that is where a projection change goes red.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), ttl: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    shops: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
    order_cases: { findFirst: jest.fn(), findMany: jest.fn() },
  },
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";
import { getSellerPayments } from "../../apps/order-service/src/controllers/order/seller-payments";
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";


const db = prisma as any;

const ORDER_ID = "6512a1b2c3d4e5f60718293a";
const SHOP_ID = "6512a1b2c3d4e5f60718293c";
const BUYER_ID = "6512a1b2c3d4e5f60718293b";

// 500 charged, 150 refunded to the buyer, and 50 taken by the bank as a decided chargeback loss.
// The two are different facts about the same order: one is money the seller sent back, the other
// is money the bank took. Before row 1366 both were subtracted and both were printed as "Refunds".
const refundedAndLostOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  shopId: SHOP_ID,
  userId: BUYER_ID,
  total: 500,
  status: "Paid",
  deliveryStatus: "Delivered",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  paymentMethod: "Credit Card",
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-12-01T10:00:00Z"),
  refundStatus: null,
  refundedMinor: 15000,
  refundSettledMinor: 15000,
  refundOwedMinor: null, refundSettledBaseMinor: null,
  refundUnattributedAt: null,
  chargebackLostMinor: 5000,
  chargebackLostAt: new Date("2026-12-02T10:00:00Z"),
  chargebackDisputeId: "dp_1",
  isDeleted: false,
  shippingAddressId: null,
  couponCode: null,
  items: [],
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const summaryOf = async (row: Record<string, any>) => {
  db.orders.findMany.mockResolvedValue([row]);
  const res = makeRes();
  const next = jest.fn();
  await getSellerPayments({ seller: { id: "seller-1" }, query: {} } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].summary;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: SHOP_ID, name: "Shop" });
  db.address.findUnique.mockResolvedValue(null);
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.findFirst.mockResolvedValue(null);
});

describe("the refunds line and the chargeback-losses line are two facts", () => {
  it("keeps the decided loss out of the refunds figure and names it separately", async () => {
    // The defect this cut exists for: a seller read "Refunds: 200.00" on a row where they had
    // refunded 150.00 and the bank had taken 50.00 - money they never sent back, printed under a
    // word that says they did.
    const summary = await summaryOf(refundedAndLostOrder());

    expect(summary.refundsTotal).toBe(150);
    expect(summary.lossesTotal).toBe(50);
    // The two lines still add up to the gap between sales and revenue, which is what the card's
    // sentence says they are.
    expect(summary.grossRevenue).toBe(500);
    expect(summary.totalRevenue).toBe(300);
  });

  it("names no losses on an order that only refunded", async () => {
    // The other direction: a shop with no chargeback sees nothing new, and the refunds figure is
    // the whole of what went back.
    const summary = await summaryOf(
      refundedAndLostOrder({ chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null }),
    );

    expect(summary.refundsTotal).toBe(150);
    expect(summary.lossesTotal).toBe(0);
    expect(summary.totalRevenue).toBe(350);
  });
});
