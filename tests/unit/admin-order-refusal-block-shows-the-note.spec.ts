// The reclaim note is a refusal, so the order's refusal block shows it - and only to an admin.
//
// The note a close leaves when the provider's refund belongs to someone else used to be written as
// `refund_settled`, which put the provider's whole total into the fold's settlement sum. It is
// `refund_record_refused` now, and this is the case that holds the claim the cut leads with: that an
// admin opening the order SEES it. The writer's own spec asserts the payload it builds and the page
// spec asserts how a refusal fact is worded; neither of them drives the reader that sits between,
// so without this case the note could go invisible again with every test green.
//
// It also covers the audience gate, which nothing covered before: `getOrderDetails` sends
// `refundRecordRefusals` to an admin and not to a buyer, and the buyer arm here asserts the key is
// absent rather than empty - a note about the shop's own refund has no business on a buyer's page.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => []) },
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

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";
import { providerRefundOwnedElsewhereNote } from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

// The note the writer builds, not a hand-made event: the point is that the two agree.
const note = providerRefundOwnedElsewhereNote({
  orderId: oid,
  refunded: true,
  amountMinor: 25_000,
  refundId: "re_123",
  eventId: "evt_1",
  arm: "replaced-session-reclaim",
  from: "abandoned",
  refundStatusAsRead: "manual_pending",
});
const storedNote = { ...note, at: new Date("2026-12-25T00:00:00Z") };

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
    status: "Cancelled",
    total: 250,
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "buyer@example.test" });
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.order_events.findMany.mockResolvedValue([storedNote]);
});

it("shows the note to an admin, as a refusal with the fields the line reads", async () => {
  const { res, next } = await run("admin");
  expect(next).not.toHaveBeenCalled();
  const refusals = res.json.mock.calls[0][0].order.refundRecordRefusals;
  expect(refusals).toHaveLength(1);
  expect(refusals[0].amountMinor).toBe(25_000);
  expect(refusals[0].refundOutcome).toBe("refunded");
  expect(refusals[0].reason).toBe("settled_elsewhere");
  expect(refusals[0].refusedStatus).toBe("manual_pending");
});

it("does not put the shop's refusal on the buyer's payload at all", async () => {
  const { res } = await run("user");
  const payload = res.json.mock.calls[0][0].order;
  // Absent rather than empty: the gate is the audience, not the length of a list.
  expect("refundRecordRefusals" in payload).toBe(false);
});

it("carries the entries an unidentified movement could not choose between", async () => {
  // The reader between the writer and the screen. The event carries the candidates, and a payload
  // that dropped them would leave the admin's sentence counting entries it cannot name - the person
  // would be told there are two and shown neither.
  db.order_events.findMany.mockResolvedValue([
    {
      kind: "refund_record_refused",
      at: new Date("2026-12-25T00:00:00Z"),
      data: {
        amountMinor: 30_000,
        refundOutcome: "refunded",
        reason: "unidentified_movement",
        refusedStatus: null,
        candidates: [
          { amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" },
          { amountMinor: 30_000, landedMinor: 12_000, paymentIntentId: null },
          // No landing: a candidate a person could not pick between is dropped, not printed blank.
          { amountMinor: 30_000 },
        ],
      },
    },
  ]);

  const { res } = await run("admin");
  const refusals = res.json.mock.calls[0][0].order.refundRecordRefusals;

  expect(refusals).toHaveLength(1);
  expect(refusals[0].reason).toBe("unidentified_movement");
  expect(refusals[0].candidates).toEqual([
    { amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" },
    { amountMinor: 30_000, landedMinor: 12_000, paymentIntentId: null },
  ]);
});
