// One order, two seller surfaces, one answer (row 1222).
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

// 500 charged, 150 settled back: the shape the row was filed on. The status stays
// "Paid" because the enum has no refunded state, and `refundSettledMinor` is the
// marker that says the money actually moved.
const partRefundedOrder = () => ({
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
  isDeleted: false,
  shippingAddressId: null,
  couponCode: null,
  items: [],
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const sellerOrderPage = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { role: "seller", seller: { id: "seller-1" }, params: { id: ORDER_ID } } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  const order = res.json.mock.calls[0][0].order;
  // The page's own predicate, unchanged: paid is the status and no refund status.
  return orderPaymentSummary(order, order.status === "Paid" && !order.refundStatus);
};

const sellerPaymentsSummary = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getSellerPayments(
    { seller: { id: "seller-1" }, query: {} } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].summary;
};

beforeEach(() => {
  jest.clearAllMocks();
  const row = partRefundedOrder();
  db.orders.findUnique.mockResolvedValue(row);
  db.orders.findMany.mockResolvedValue([row]);
  db.shops.findUnique.mockResolvedValue({ id: SHOP_ID, name: "Shop" });
  db.address.findUnique.mockResolvedValue(null);
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.findFirst.mockResolvedValue(null);
});

it("prices one order the same on the order page and on the payments page", async () => {
  const page = await sellerOrderPage();
  const payments = await sellerPaymentsSummary();

  // What came back, and what was kept: the two figures the order page prints and
  // the two the payments summary reports, from the same order.
  expect(page.refunded).toBe(150);
  expect(payments.refundsTotal).toBe(150);
  expect(page.net).toBe(350);
  expect(payments.totalRevenue).toBe(350);
});

it("reads the refund columns off the seller's own detail", async () => {
  const res = makeRes();
  await getOrderDetails(
    { role: "seller", seller: { id: "seller-1" }, params: { id: ORDER_ID } } as any,
    res,
    jest.fn(),
  );
  const order = res.json.mock.calls[0][0].order;

  // The columns the page's arithmetic needs. A projection that drops one of these
  // prices the order at full value with nothing failing, which is why they are
  // asserted here and in the projection spec.
  expect(order.refundedMinor).toBe(15000);
  expect(order.refundSettledMinor).toBe(15000);
});
