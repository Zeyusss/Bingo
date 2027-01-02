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
    // The detail now reads the dispute row for the figure the bank took, which the buyer's page
    // prints. No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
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

// The buyer-only payload shape, pinned in both directions.
//
// "Absent rather than null for the other audiences" was a runtime rule with no case behind it: dropping
// the field from the buyer's payload red no case, and carrying it for the admin and the seller red no
// case either. This one case fails on both mistakes - the buyer's page has no figure to print, or the
// admin's and the seller's payloads grow a field their pages do not read and the admin's own pin says
// stays on the reconciliation queue.
describe("what the bank took is on the buyer's payload and only there", () => {
  const withDispute = () =>
    db.chargeback_disputes.findFirst.mockResolvedValue({ lostMinor: 38000, providerAmountMinor: 39000 });

  it("carries the dispute's recorded figure on the buyer's payload", async () => {
    withDispute();
    const { res } = await run("user");
    expect(res.json.mock.calls[0][0].order.chargebackBankMinor).toBe(38000);
  });

  it("does not carry it on the admin's or the seller's", async () => {
    withDispute();
    const admin = await run("admin");
    expect(admin.res.json.mock.calls[0][0].order).not.toHaveProperty("chargebackBankMinor");
    const seller = await run("seller");
    expect(seller.res.json.mock.calls[0][0].order).not.toHaveProperty("chargebackBankMinor");
  });

  it("asks the dispute collection only for the buyer, so the other loads do not pay for it", async () => {
    withDispute();
    await run("admin");
    expect(db.chargeback_disputes.findFirst).not.toHaveBeenCalled();
    await run("seller");
    expect(db.chargeback_disputes.findFirst).not.toHaveBeenCalled();
    await run("user");
    expect(db.chargeback_disputes.findFirst).toHaveBeenCalled();
  });
});

describe("the other audiences are unchanged", () => {
  it("leaves the buyer's payload without the shop's loss figure, though the buyer's query reads it", async () => {
    // The buyer's read grew the loss column when the refund sweep's guards became the
    // buyer's business: the row has to know a loss stopped the sweep. The payload did not
    // grow with it - the SHOP'S LOSS FIGURE stays off the buyer's page, and this sentence used to
    // say "the bank's loss", which is a different fact wearing the same phrase: what the bank took
    // is a figure the buyer's page does print (chargebackBankMinor, from the dispute row), and a
    // test name that forbade it was forbidding the wrong column. The shop's loss is the smaller of
    // that figure and what the shop earned on the sale, so printing it to the buyer would state the
    // shop's margin. This case is the pin: it reds the day a payload starts carrying it.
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

  it("hands it to an admin, whose page decides the receipt control from it", async () => {
    // This case used to assert the opposite, under the name "does not hand it to an admin, whose
    // page draws no cash line", and the lesson is worth more than the assertion: A CASE THAT PINS AN
    // ABSENCE KEEPS BEING GREEN AFTER THE ABSENCE STOPS BEING INTENDED. The statement was true about
    // the tree - the admin page drew no cash line - and it stopped being true the moment this pull
    // gave the admin its own receipt control, and nothing failed when the projection went without
    // the field. The screen then drew "record the buyer's confirmation" only where the route would
    // accept it, its gate being `delivered && !deliveryConfirmedAt && !deliveryDisputedAt`, and on a
    // payload with no such column the first half was always true: the button rendered on an order
    // that already had a receipt and the route's refusal was the only thing stopping a second write.
    // The refusal stays the guard; this field is what lets the screen stop offering the write. A
    // future pull that gives the admin page a reason to read the column is fine - but it must come
    // here and say so, rather than leave this case green while the field quietly stops arriving.
    await run("admin");
    expect(selectOf().deliveryConfirmedAt).toBe(true);
  });
});

// The buyer's confirm sentence is the one money sentence on their page, and it used to say the
// shop is paid "on our usual schedule" on a page that dates everything else. The date comes from
// the ledger's own earning row - the figure the wallet reads - rather than from a second copy of
// the release arithmetic on the screen.
describe("the buyer's payment date", () => {
  it("carries the ledger's own release date", async () => {
    db.ledger_entries.findFirst.mockImplementation((args: any) =>
      args?.where?.idempotencyKey
        ? Promise.resolve({ availableAt: new Date("2027-01-08T00:00:00Z") })
        : Promise.resolve({ id: "ledger-cash" }),
    );
    const { res } = await run("user");
    expect(res.json.mock.calls[0][0].order.shopPaidAt).toEqual(new Date("2027-01-08T00:00:00Z"));
  });

  it("says nothing rather than inventing one when the ledger has no row yet", async () => {
    // No earning row: undelivered, cash not remitted, or a destination charge. The page keeps its
    // old sentence instead of dating a release nobody has priced.
    const { res } = await run("user");
    expect(res.json.mock.calls[0][0].order).toHaveProperty("shopPaidAt", null);
  });

  it("stays off the staff payloads", async () => {
    const admin = await run("admin");
    expect(admin.res.json.mock.calls[0][0].order).not.toHaveProperty("shopPaidAt");
    const seller = await run("seller");
    expect(seller.res.json.mock.calls[0][0].order).not.toHaveProperty("shopPaidAt");
  });
});
