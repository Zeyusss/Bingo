// The hand-payout declaration is readable where the control that renders it is drawn (row 1442).
//
// `deliveryConfirmReminderAttemptedAt` is written by the receipt-reminder job, and the day-7
// auto-confirm requires an attempt. A column written by a job and read by nothing is the
// mistake this repo has already made once (refundSettledAt), so the same cut puts both
// receipt facts on the admin's order page - and on no other audience's payload, because the
// buyer's page says what happened to their order, not how many times we tried to ask them.
//
// What the pair distinguishes is the point: a sent stamp with no answer is a buyer who was
// asked and did not reply; an attempt with no stamp is a send that failed, which is the row
// where the order still auto-confirms on the attempt and the buyer was never reached.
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
    ledger_entries: { findFirst: jest.fn() },
    // The detail's case reads are the both-types aggregation now; this page never asserts on
    // them, so the double answers the ordinary "no case on this order".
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

const DECLARED = new Date("2026-12-20T09:00:00Z");

// A cancelled order whose refund a person paid by hand and declared on the row (row 1442).
const declaredRow = {
  id: oid,
  userId: "user-1",
  shopId: "shop-1",
  status: "Cancelled",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Cancelled",
  refundStatus: "pending",
  couponCode: null,
  shippingAddressId: null,
  shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
  items: [],
  handPayoutUnrecordedDeclaredAt: DECLARED,
  handPayoutUnrecordedDeclaredBy: "admin-1",
  handPayoutUnrecordedNote: "paid in cash at the shop",
};

// Prisma returns only the selected columns, so the fake has to as well.
const selectFrom = (row: Record<string, any>, select?: Record<string, boolean>) => {
  if (!select) return { ...row };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) if (select[key]) out[key] = row[key];
  return out;
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: "admin" | "seller" | "user") => {
  const res = makeRes();
  const next = jest.fn();
  const req: any = {
    params: { id: oid },
    role,
    user: { id: "user-1" },
    seller: { id: "seller-1" },
  };
  await getOrderDetails(req, res as any, next);
  return { res, next };
};

const selectOf = () => db.orders.findUnique.mock.calls[0][0].select;

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockImplementation((args: any) =>
    Promise.resolve(selectFrom(declaredRow, args?.select)),
  );
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.users.findUnique.mockResolvedValue({ name: "Amina", email: "amina@example.com" });
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
});

// The control on the admin order page renders from these columns: its disabled state and its
// "Hand payout already declared" label are a reading of `handPayoutUnrecordedDeclaredAt`. A
// case that drives the declare route cannot hold that - it proves the write, not the read - so
// the payload is what this file checks.
describe("the admin's order detail carries the hand-payout declaration", () => {
  it("asks the database for all three columns", async () => {
    await run("admin");
    expect(selectOf().handPayoutUnrecordedDeclaredAt).toBe(true);
    expect(selectOf().handPayoutUnrecordedDeclaredBy).toBe(true);
    expect(selectOf().handPayoutUnrecordedNote).toBe(true);
  });

  it("answers with them, so a declared order cannot come back looking undeclared", async () => {
    const { res, next } = await run("admin");
    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.order.handPayoutUnrecordedDeclaredAt).toEqual(DECLARED);
    expect(body.order.handPayoutUnrecordedDeclaredBy).toBe("admin-1");
    expect(body.order.handPayoutUnrecordedNote).toBe("paid in cash at the shop");
  });
});

describe("no other audience carries them", () => {
  it("leaves them off the buyer's payload", async () => {
    const { res } = await run("user");
    const body = res.json.mock.calls[0][0];
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedDeclaredAt");
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedDeclaredBy");
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedNote");
  });

  it("leaves them off the seller's payload", async () => {
    const { res } = await run("seller");
    const body = res.json.mock.calls[0][0];
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedDeclaredAt");
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedDeclaredBy");
    expect(body.order).not.toHaveProperty("handPayoutUnrecordedNote");
  });
});
