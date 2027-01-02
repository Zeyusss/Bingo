// Why the admin's cancel control is off, where the control is drawn (row 3422).
//
// `/admin-cancel-order/:orderId` refuses an order whose money a case holds, and the page's control
// has to say so before a person presses it. The sentence is `caseHoldsTheMoney`'s - the same one the
// route refuses with - and this file checks that the payload carries it, that it is the function's
// own return rather than a re-derivation, and that no other audience gets a money fact about an
// operator door.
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
import { caseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";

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
  const next = jest.fn();
  await getOrderDetails({ params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any, res as any, next);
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

describe("the admin's order detail carries why the cancel control is held (row 3422)", () => {
  it("carries the case's own sentence, from the function the route refuses with", async () => {
    const held = row({ openCaseId: "case-1" });
    const order = await run("admin", held);

    // The same function, the same sentence: the disabled control and the route cannot disagree
    // about what "held" means, which is why the payload carries prose rather than a flag.
    expect(order.cancelHeldByCase).toBe(caseHoldsTheMoney(held));
    expect(String(order.cancelHeldByCase)).toContain("its money is held");
  });

  it("is null on an order no case holds", async () => {
    const order = await run("admin", row());
    expect(order.cancelHeldByCase).toBeNull();
  });

  it("is absent from the buyer's and the seller's payloads", async () => {
    // A money fact about an operator door. The buyer's page says what happened to their order and
    // the seller's says what they owe; neither acts on this.
    const buyer = await run("user", row({ openCaseId: "case-1" }));
    const seller = await run("seller", row({ openCaseId: "case-1" }));
    expect("cancelHeldByCase" in buyer).toBe(false);
    expect("cancelHeldByCase" in seller).toBe(false);
  });
});
