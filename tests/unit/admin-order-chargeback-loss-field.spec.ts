// The admin order detail could not tell a lost chargeback from a dispute still in
// flight: the close records the loss and takes the refund status off the row on the two
// paths that act on one (reconciliation.ts:845-854, :817-827), so an ordinary lost
// chargeback carries no status at all, and a "disputed" status beside a loss is legacy data
// from rows closed before row 1102 on 8 December. A row that reached the close with any
// other status keeps it beside the loss. The seller's card has read `chargebackLostAt` since
// row 1272 for exactly this reason; the admin's detail view never carried it, so the admin
// screen had no fact to tell the two apart with.
//
// This pins the projection: the admin's detail asks for the timestamp and answers with
// it, the buyer's does neither, and the seller's view is unchanged.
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
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

// The order row as the database holds it: a chargeback the bank decided, and the
// columns around it that no page renders.
const lostChargebackRow = {
  id: oid,
  userId: "user-1",
  shopId: "shop-1",
  status: "Paid",
  paymentMethod: "Credit Card",
  refundStatus: "disputed",
  chargebackLostAt: new Date("2026-12-04T09:00:00Z"),
  chargebackLostMinor: 50000,
  chargebackReason: "fraudulent",
  couponCode: null,
  shippingAddressId: null,
  shippingAddressSnapshot: { street: "1 Road", city: "Cairo" },
  items: [],
};

// Prisma returns only the selected columns, so the fake has to as well: a fake that
// hands back the whole row whatever the query asks for would let a missing select look
// like a working one.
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
    Promise.resolve(selectFrom(lostChargebackRow, args?.select)),
  );
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.users.findUnique.mockResolvedValue({ name: "Amina", email: "amina@example.com" });
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
});

describe("the admin detail carries the bank's loss record", () => {
  it("asks the database for chargebackLostAt", async () => {
    await run("admin");
    expect(selectOf().chargebackLostAt).toBe(true);
  });

  it("answers with it, so the screen can say the loss happened", async () => {
    const { res, next } = await run("admin");
    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.order.chargebackLostAt).toEqual(new Date("2026-12-04T09:00:00Z"));
    expect(body.order.refundStatus).toBe("disputed");
  });

  it("does not carry the bank's reason or the amount it took", async () => {
    // The timestamp is the one fact the screen needs. The reason and the figure stay
    // on the reconciliation queue, which is where the loss is recorded.
    const { res } = await run("admin");
    const body = res.json.mock.calls[0][0];
    expect(body.order).not.toHaveProperty("chargebackLostMinor");
    expect(body.order).not.toHaveProperty("chargebackReason");
  });
});

describe("the other audiences are unchanged", () => {
  it("leaves the buyer's payload without it, though the buyer's query now reads it", async () => {
    // The buyer's read grew the loss column when the refund sweep's guards became the
    // buyer's business: the row has to know a loss stopped the sweep. The payload did not
    // grow with it - the bank's loss and its figure stay off the buyer's page, which reads
    // the token the guard produces instead.
    const { res } = await run("user");
    expect(selectOf().chargebackLostAt).toBe(true);
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("chargebackLostAt");
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("chargebackLostMinor");
  });

  it("leaves the seller's payload carrying it, as it did before", async () => {
    const { res } = await run("seller");
    expect(selectOf().chargebackLostAt).toBe(true);
    expect(res.json.mock.calls[0][0].order.chargebackLostAt).toEqual(new Date("2026-12-04T09:00:00Z"));
  });
});

// The buyer's own receipt confirmation, and the reason it is sent: their page has to tell a
// delivered cash order whose cash is still owed from one whose cash is already accounted for,
// and on a row with no log this column is the only record of it. All three writers of
// `status: Paid` on a cash-on-delivery order set it in the same statement - the buyer's own
// confirm, the lifecycle auto-confirm (itself gated on `cashRemittedAt`), and the seller's
// dispute resolution - so the page reads the record rather than a status word.
describe("the buyer detail carries the receipt confirmation", () => {
  const confirmedCashRow = () => ({
    ...lostChargebackRow,
    paymentMethod: "Cash on Delivery",
    refundStatus: null,
    chargebackLostAt: null,
    chargebackLostMinor: null,
    deliveryConfirmedAt: new Date("2026-12-12T10:00:00Z"),
  });

  it("asks for it and answers with it", async () => {
    db.orders.findUnique.mockImplementation((args: any) =>
      Promise.resolve(selectFrom(confirmedCashRow(), args?.select)),
    );
    const { res, next } = await run("user");
    expect(next).not.toHaveBeenCalled();
    expect(selectOf().deliveryConfirmedAt).toBe(true);
    expect(res.json.mock.calls[0][0].order.deliveryConfirmedAt).toEqual(new Date("2026-12-12T10:00:00Z"));
  });

  it("does not hand it to an admin, whose page draws no cash line", async () => {
    await run("admin");
    expect(selectOf().deliveryConfirmedAt).toBeUndefined();
  });
});
