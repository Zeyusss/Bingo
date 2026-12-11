// The admin detail read now carries the refund state of the case on the order.
//
// Why: a refund recorded through a case writes the case and not the order's refund status
// (case-decision.ts:936), so an admin opening that order saw a header with no refund row at
// all while the case panel on the same page said the refund could not be priced. The case
// was already read for the buyer's page; this reads it for the admin too, and sends one
// field - the case's state, not its decision, its reason or its figures.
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
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import { REFUND_STATES } from "@packages/utils/refund-copy";
import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: string) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
    res as any,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "buyer@example.test" });
  db.order_cases.findFirst.mockResolvedValue({
    refundStatus: "refunded",
    decisionOutcome: "full_refund",
    decidedAt: "2026-12-11T10:00:00.000Z",
    reasonCode: "not_received",
  });
});

it("carries the case's refund state to the admin", async () => {
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("asks for the case carrying the refund evidence, not the newest one", async () => {
  await run("admin");
  // The admin's question is "where is this refund's evidence", so the read filters to a case
  // carrying a state in the refund vocabulary and takes the most recently decided. The buyer's
  // question is "has this been answered", which is why that arm keeps the newest by openedAt.
  // The filter is the refund vocabulary itself, not "not null": a case decided with no
  // refund carries the literal "none" (case-decision.ts:1645, :1975), so a null check kept
  // every refused claim and the card drew a refund row for it.
  expect(db.order_cases.findFirst).toHaveBeenCalledWith({
    where: { orderId: oid, refundStatus: { in: ["refunded", "pending", "unverified", "manual", "manual_pending", "manual_settled", "failed", "disputed"] } },
    orderBy: { decidedAt: "desc" },
    select: { refundStatus: true, decisionOutcome: true, decidedAt: true, reasonCode: true },
  });
});

// The fake applies the query instead of recording it, so the tests below pin the selection
// and not only its shape. A filter the read drops therefore changes which row comes back
// here, which is what a shape assertion alone cannot see.
const applyCaseRead =
  (rows: any[]) =>
  ({ where, orderBy }: any) => {
    const filter = where?.refundStatus;
    const kept = rows.filter((row) => {
      if (!filter) return true;
      if (Array.isArray(filter.in)) return filter.in.includes(row.refundStatus);
      if ("not" in filter) return row.refundStatus !== filter.not;
      return true;
    });
    const key = Object.keys(orderBy ?? {})[0];
    const sorted = [...kept].sort((a: any, b: any) => {
      const av = a[key] ?? "";
      const bv = b[key] ?? "";
      return orderBy[key] === "desc" ? String(bv).localeCompare(String(av)) : String(av).localeCompare(String(bv));
    });
    return Promise.resolve(sorted[0] ?? null);
  };

it("answers with the decided case when a newer one is still open", async () => {
  // Two cases on one order: an older one decided with a refund, a newer one open with no
  // refund status. The newest-by-openedAt read returned the open one, so the header went
  // silent on exactly the orders a case is the evidence for.
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: "refunded", decisionOutcome: "full_refund", decidedAt: "2026-12-10T09:00:00.000Z", reasonCode: "not_received", openedAt: "2026-12-10T08:00:00.000Z" },
    { refundStatus: null, decisionOutcome: null, decidedAt: null, reasonCode: null, openedAt: "2026-12-11T09:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("answers with the refunding case when a newer case decided nothing was refunded", async () => {
  // The shape that made the null filter useless: case-decision.ts writes "none" on a
  // decision that refunds nothing (:1645 initialises it, :1975 writes it), and that case is
  // DECIDED, so ordering by decidedAt desc puts it first. Without the vocabulary filter the
  // header reads "none" and, before the card's own guard, drew a refund row for an order
  // whose claim was refused. Both rows are decided, so the sort alone cannot separate them.
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: "refunded", decisionOutcome: "full_refund", decidedAt: "2026-12-10T09:00:00.000Z", reasonCode: "not_received", openedAt: "2026-12-10T08:00:00.000Z" },
    { refundStatus: "none", decisionOutcome: "no_refund", decidedAt: "2026-12-11T09:00:00.000Z", reasonCode: "claim_refused", openedAt: "2026-12-11T08:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe("refunded");
});

it("answers with the order's own row when the case read fails", async () => {
  // The case read sits inside the handler's Promise.all, so a rejection used to reject the
  // whole detail: next(error) with no JSON at all, a 500 on a page that rendered before this
  // read existed. A read that fails is the same answer as a case that is not there - the field
  // is null and the card falls back to the order's own row - and the failure is logged, because
  // a read that keeps failing is not an order with no case.
  db.order_cases.findFirst.mockRejectedValue(new Error("mongo is down"));
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});

// The read's filter pinned against the vocabulary rather than one state: the shape assertion
// above records the list it was handed, and a filter narrowed to a single state would still
// pass that. Every real state has to survive the read, because a case decided "manual_pending"
// is a refund by hand that the header must be able to name.
it.each([...REFUND_STATES])("carries a case decided %s through to the admin", async (state) => {
  db.order_cases.findFirst.mockImplementation(applyCaseRead([
    { refundStatus: state, decisionOutcome: "full_refund", decidedAt: "2026-12-11T09:00:00.000Z", reasonCode: null, openedAt: "2026-12-11T08:00:00.000Z" },
  ]));
  const { res } = await run("admin");
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBe(state);
});

it("gives the buyer no case field, and still gives the buyer its own case answers", async () => {
  const { res } = await run("user");
  const order = res.json.mock.calls[0][0].order;
  expect(order).not.toHaveProperty("refundCaseStatus");
  expect(order).toHaveProperty("refundFailed");
  expect(order).toHaveProperty("caseDecision");
});

it("sends nothing of the case's decision, reason or figures with it", async () => {
  const { res } = await run("admin");
  const order = res.json.mock.calls[0][0].order;
  expect(order).not.toHaveProperty("caseDecision");
  expect(order).not.toHaveProperty("refundFailed");
  expect(order).not.toHaveProperty("reasonCode");
});

it("carries no case field at all to the seller", async () => {
  const { res } = await run("seller");
  expect(res.json.mock.calls[0][0].order).not.toHaveProperty("refundCaseStatus");
  expect(db.order_cases.findFirst).not.toHaveBeenCalled();
});

it("says null rather than staying silent when the order has no case", async () => {
  db.order_cases.findFirst.mockResolvedValue(null);
  const { res } = await run("admin");
  // Null, not absent: the card reads "no case spoke" and "the case could not be read" the
  // same way, and neither may be rendered as the case saying nothing happened.
  expect(res.json.mock.calls[0][0].order.refundCaseStatus).toBeNull();
});
