// The marker row 4,439 writes, and the reader that makes it a record rather than a flag.
//
// A close that asks the provider and is told it holds no refund on this payment used to settle the
// disagreement by erasing the refund: `refundStatus` went null on a row whose `refundedMinor` was
// real, and `netRevenueOf` prices a refund only when the status says so - so the seller was
// credited for money the buyer had back. The close now keeps the refund and stamps
// `refundProviderSaidNoneAt`, which leaves two true facts on one row that contradict each other in
// the reading. The stamp is worthless if the row's own screen cannot show it: this is the admin
// detail, the screen the person acting on the refund reads, and the field has to be in the query
// for that audience or the sentence disappears without a failure anywhere.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    orders: { findUnique: jest.fn(), findFirst: jest.fn() },
    order_cases: { findFirst: jest.fn().mockResolvedValue(null), aggregateRaw: jest.fn().mockResolvedValue([]) },
    order_events: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    products: { findMany: jest.fn().mockResolvedValue([]) },
    users: { findUnique: jest.fn().mockResolvedValue(null) },
    shops: { findUnique: jest.fn().mockResolvedValue(null) },
    address: { findUnique: jest.fn().mockResolvedValue(null) },
    discount_codes: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
// The buyer's route reads its support payload through the shared module's logger, so the double has
// to carry the whole logger: a mock with `warning` missing throws inside the route and the absence
// this case asserts would be a crash rather than a projection.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const SAID_NONE_AT = new Date("2027-01-01T09:30:00.000Z");

// The row the close leaves: the refund is real, the status that prices it is on, and the marker
// says the provider disagrees. The figure is the one row 4,439 measured - 420.00 back on a 500.00
// order whose fee was 50.00.
const row = (extra: Record<string, any> = {}) => ({
  id: "6512a1b2c3d4e5f607182901",
  total: 50000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  platformFeeMinor: 5000,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  refundStatus: "refunded",
  refundedMinor: 42000,
  refundSettledMinor: 42000,
  refundProviderSaidNoneAt: SAID_NONE_AT,
  refundUnattributedAt: null,
  refundProviderRefusedAt: null,
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  items: [],
  state: { status: "Paid" },
  stateProjection: null,
  stateVersion: 1,
  userId: null,
  shopId: null,
  ...extra,
});

// Prisma answers with the selected columns only, so a column missing from the query answers
// undefined here rather than looking like a working one.
const selectFrom = (source: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...source };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    const spec = select[key];
    if (spec === true) out[key] = source[key];
    else if (spec && typeof spec === "object") out[key] = source[key] ?? null;
  }
  return out;
};

// The role the ROUTE carries, not the audience: the buyer's route is `user`, and a case that passed
// "buyer" here would be testing the 403 for an unknown account kind.
const run = async (source: Record<string, any>, role: "admin" | "user" | "seller" = "admin") => {
  db.orders.findUnique.mockImplementation(async (args: any) => selectFrom(source, args?.select));
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { role, params: { id: source.id }, query: {}, user: { id: "u1" }, seller: { id: "s1" } } as any,
    res,
    next,
  );
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return { payload: res.json.mock.calls[0]?.[0]?.order, select: db.orders.findUnique.mock.calls[0]?.[0]?.select };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findFirst.mockResolvedValue(null);
});

it("asks for the marker on the admin's read and answers with it", async () => {
  const { payload, select } = await run(row());

  // Both halves, because either one alone passes while the screen stays silent: the column in the
  // query, and the value on the payload the page prints.
  expect(select.refundProviderSaidNoneAt).toBe(true);
  expect(payload.refundProviderSaidNoneAt).toEqual(SAID_NONE_AT);
  // And the refund it disagrees with is still priced, which is the point of keeping both facts.
  expect(payload.refundedMinor).toBe(42000);
  expect(payload.refundSettledMinor).toBe(42000);
});

it("keeps it off the buyer's and the seller's payloads", async () => {
  // The buyer's page states what happened to their money in its own words, and the seller's page is
  // not told how the platform reconciled its own provider reading. A marker that reached them would
  // be a fact neither page has a sentence for.
  // Each audience is given the row it is allowed to read, so the absence below is the projection's
  // answer and not a 403 with no payload in it.
  const buyer = await run(row({ userId: "u1" }), "user");
  expect(buyer.payload).not.toHaveProperty("refundProviderSaidNoneAt");
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  const seller = await run(row({ shopId: "shop-1" }), "seller");
  expect(seller.payload).not.toHaveProperty("refundProviderSaidNoneAt");
});
