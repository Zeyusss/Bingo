// Row 10: an operator cancelling a buyer's order.
//
// It is the buyer's cancellation run for an admin - same claim, same restock,
// same refund - so these drive the mounted route and assert the state it writes
// and the provider call it makes, on both sides of the boundary: a Paid order
// cancelled once with its stock back, an order that has been packed or delivered
// refused with nothing written and no provider call, and a second call that
// cannot refund twice.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    // The step-up marker this session wrote when a code was entered, and it is recent: the
    // money route's guard passes here, so each case reaches the refusal it was written for
    // rather than stopping at the second factor. The guard's own refusal is proven in
    // admin-step-up-guard.spec.ts and on the real routes in admin-step-up-reconciliation.spec.ts.
    get: jest.fn(async (key: string) =>
      String(key).startsWith("recent-admin-mfa:") ? new Date().toISOString() : null,
    ),
    del: jest.fn(),
    set: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    pttl: jest.fn().mockResolvedValue(60_000),
    decr: jest.fn().mockResolvedValue(0),
  },
}));
// One logger for the whole file, so a test can read what a branch said. The
// two refund answers that are not about the money have to read differently.
const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockLogger,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

const tx = {
  // The row these fixtures hand the read carries no stateVersion, and this suite appends twice in
    // one case (the cancel, then the undo), so the write has to answer the number the read implies
    // on both: 1, the answer for a row with no version.
    $runCommandRaw: require("../helpers/raw-command").versionlessRawCommandDouble(),
  order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
  products: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    create: jest.fn().mockResolvedValue({}),
  },
  discount_codes: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },};
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
    order_events: {
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    // The unattributable arm queues the row for a person with a conditional update, so the double
    // has to answer that operator: without it the branch threw and the case read 500, which is the
    // loud version of a double that does not model the write the code makes.
    orders: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    order_items: { findMany: jest.fn() },
    shops: { findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },

    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },},
}));
const processRefund = jest.fn();
const refundAlreadyIssued = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: (...a: any[]) => refundAlreadyIssued(...a),
}));

// Signed in as an admin unless the request says otherwise, so a refused request
// is refused where the app refuses it.
const refuse = (req: any, res: any, next: any) => {
  if (req.headers["x-test-no-admin"]) {
    res.status(403).json({ message: "Forbidden" });
    return;
  }
  req.role = "admin";
  // The state every admin handler runs in: isAdmin has already decided who is
  // acting and put the operator on `req.user`, including when the admin arrived
  // as a bearer behind a live buyer cookie. That resolution is proven where it
  // happens, in admin-identity-middleware.spec.ts, through the real middleware.
  req.user = { id: "admin-1", role: "admin" };
  // A decoy: a second admin identity beside the operator. The reachable state
  // this mirrors is two different admin tokens on one request - an admin cookie
  // for A as primary, an admin bearer for B beside it - which is the one shape
  // where a fallback to `req.admin` names the wrong admin. It is not the
  // buyer-bearer case: there both identities point at the same account. The
  // handler must file against `req.user`, so a reintroduced
  // `req.admin?.id ?? req.user?.id` would name admin-2 and these assertions go red.
  if (req.headers["x-test-decoy-admin"]) {
    req.admin = { id: "admin-2", role: "admin" };
  }
  next();
};
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: refuse }));
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: refuse }));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  isAdmin: (req: any, res: any, next: any) => refuse(req, res, next),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import prisma from "@packages/libs/prisma";

import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";
import { guardSharedDouble } from "../helpers/shared-double-guard";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/order", router);

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

const paidOrder = (extra: Record<string, any> = {}) => ({
  id: oid,
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  total: 100,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  deliveryStatus: null,
  refundStatus: null,
  refundedMinor: 0,
  refundOwedMinor: null,
  refundNote: null,
  ...extra,
});

const cancel = (body: any = { reason: "buyer asked on WhatsApp" }, headers: Record<string, string> = {}) =>
  fetch(`${base}/order/admin-cancel-order/${oid}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...sessionFor("admin").headers, ...headers },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  db.orders.findUnique.mockResolvedValue(paidOrder());
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  // These two are armed by the coupon cases and nothing put them back, so a later case asking the
  // redemptions read inherited the previous case's answer. The guard found it: both were watched,
  // and it named them on the first case that followed the case that armed them.
  tx.coupon_redemptions.findMany.mockReset();
  tx.coupon_redemptions.findMany.mockResolvedValue([]);
  tx.coupon_redemptions.deleteMany.mockReset();
  tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 0 });
  processRefund.mockResolvedValue({ refunded: true, pending: false, message: "refunded" });
  refundAlreadyIssued.mockResolvedValue(false);
});

guardSharedDouble("admin-cancel-order tx", tx as any, [
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "orders.findUnique",
  "products.update",
  "products.updateMany",
  "coupon_redemptions.create",
  "discount_codes.findUnique",
  "coupon_user_usage.updateMany",
  "order_cases.aggregateRaw",
  "order_cases.findMany",
  "ledger_entries.findFirst",
]);


// Two shared doubles, both created once and neither re-created per case: the module mock's client
// and `tx`, the transaction handle the mock's `$transaction` hands the code under test. Both
// outlive a case, so both are watched - and the members the beforeEach above puts back are not,
// because a member put back every case cannot leak: order_items.findMany, orders.findUnique,
// tx.orders.updateMany and tx.discount_codes.updateMany are re-installed there, and the two the
// reset adds (tx.coupon_redemptions.findMany/deleteMany) were found leaking by this guard.
guardSharedDouble("admin-cancel-order client", prisma as any, [
  "$transaction",
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "orders.update",
  "orders.updateMany",
  "shops.findUnique",
  "users.findFirst",
  "notifications.create",
  "audit_logs.create",
  "order_cases.aggregateRaw",
  "order_cases.findMany",
  "ledger_entries.findFirst",
]);


it("cancels a paid order once, gives the stock back and refunds it", async () => {
  const res = await cancel();

  expect(res.status).toBe(200);
  // The claim: cancelled, with the refund pending and the operator's reason on it.
  const claim = tx.orders.updateMany.mock.calls[0][0];
  expect(claim.data.status).toBe("Cancelled");
  expect(claim.data.refundStatus).toBe("pending");
  expect(claim.data.refundNote).toContain("buyer asked on WhatsApp");
  // The stock is back.
  expect(tx.products.updateMany).toHaveBeenCalled();
  // One refund, for the order.
  expect(processRefund).toHaveBeenCalledTimes(1);
  expect(processRefund.mock.calls[0][0].id).toBe(oid);
  // And an audit row naming the admin.
  expect(db.audit_logs.create).toHaveBeenCalledTimes(1);
  expect(db.audit_logs.create.mock.calls[0][0].data.action).toBe("order.cancelled_by_operator");
});

it("records the operator who acted, not the buyer whose order it is", async () => {
  // Two records say who acted - the seller's notice and the audit row - and both
  // read `req.user`, the identity isAdmin settled on. The order belongs to
  // buyer-1, so a record built from the order or from a second identity would
  // name the buyer; these name the operator.
  // The decoy is a second admin identity on the request, so the session cookie is that
  // admin's: the money guard names the identity the request carries and looks for the code
  // marker on that identity's session, and a cookie for the first admin would leave it with
  // nothing to find. What this case is about - the audit naming the operator on `req.user` -
  // is unchanged.
  // The cookie and the CSRF token travel as a pair, so the second admin's session is both.
  const decoySession = sessionFor("admin", "admin-2");
  const res = await cancel(
    { reason: "buyer asked on WhatsApp" },
    {
      "x-test-decoy-admin": "1",
      cookie: decoySession.cookie,
      "x-csrf-token": decoySession.headers["x-csrf-token"],
    },
  );

  expect(res.status).toBe(200);
  expect(db.audit_logs.create).toHaveBeenCalledTimes(1);
  expect(db.audit_logs.create.mock.calls[0][0].data.actorId).toBe("admin-1");

  const sellerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "seller-1");
  expect(sellerNote.creatorId).toBe("admin-1");
});

it("cancels a packed order: the units have not left, so an operator can stop it", async () => {
  // Row 3440. This door used to refuse exactly what the buyer's door refuses, which meant nobody
  // could cancel a packed order at all - a fraud, a duplicate, a wrong item, a buyer on the phone -
  // and the only exit left was a case, which decides money without stopping the parcel. Packed is
  // the last step whose units are still in the seller's hands, so stopping one is a cancellation.
  db.orders.findUnique.mockResolvedValue(paidOrder({ deliveryStatus: "Packed" }));

  const res = await cancel();

  expect(res.status).toBe(200);
  // The same claim as any other cancel: cancelled, the reason kept, and the stock given back.
  const claim = tx.orders.updateMany.mock.calls[0][0];
  expect(claim.data.status).toBe("Cancelled");
  expect(claim.data.refundNote).toContain("buyer asked on WhatsApp");
  expect(tx.products.updateMany).toHaveBeenCalled();
  // And the money follows the same path it follows on an unpacked order, because nothing about
  // the delivery step changes who owes the buyer.
  expect(processRefund).toHaveBeenCalledTimes(1);
  expect(db.audit_logs.create.mock.calls[0][0].data.action).toBe("order.cancelled_by_operator");
});

it("still refuses a shipped order: the parcel is with a carrier, and that is a return", async () => {
  // The boundary the packed arm stops at. If this ever passes, an operator cancel has become a
  // return path without a return being built - the stock would come back while the goods are on
  // a van.
  db.orders.findUnique.mockResolvedValue(paidOrder({ deliveryStatus: "Shipped" }));

  const res = await cancel();

  expect(res.status).toBe(400);
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  expect(processRefund).not.toHaveBeenCalled();
  expect(db.audit_logs.create).not.toHaveBeenCalled();
});

it("refuses a delivered order: that is a return, not a cancellation", async () => {
  db.orders.findUnique.mockResolvedValue(paidOrder({ deliveryStatus: "Delivered" }));

  const res = await cancel();

  expect(res.status).toBe(400);
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  expect(processRefund).not.toHaveBeenCalled();
});

it("refuses an operator cancel while a refund exists and leaves its record untouched", async () => {
  const order = paidOrder({
    refundStatus: "pending",
    refundOwedMinor: 10_000,
    refundNote: "provider refund is still settling",
  });
  db.orders.findUnique.mockResolvedValue(order);

  const res = await cancel();
  const body = await res.json();

  expect(res.status).toBe(409);
  expect(body.message).toBe(
    "This order is already being refunded or is under a payment dispute. It cannot be cancelled here.",
  );
  expect(processRefund).not.toHaveBeenCalled();
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
});

it("loses the operator cancel claim if a refund appears after the order was read", async () => {
  const liveOrder = paidOrder({
    refundStatus: "pending",
    refundOwedMinor: 10_000,
    refundNote: "provider refund is still settling",
  });
  const readOrder = paidOrder();
  db.orders.findUnique.mockResolvedValue(readOrder);
  // The initial read was clear, but a concurrent refund writer changed the
  // persisted row before the transactional claim. The unset refund predicate
  // must make this claim lose instead of replacing that record.
  let refundAtClaim: any = null;
  // The fake is the proof of the predicate: it returns count 0 exactly when the claim's
  // where requires an unset refundStatus and the row the claim reached carries one, which
  // is door 4's guard losing the race. The spelling of that clause is not asserted here on
  // purpose - an equivalent rewrite would red it while this fake still passed, and a test
  // that reds correct work gets deleted rather than read.
  tx.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
    const requiresNoRefund = where.AND?.some((arm: any) =>
      arm.OR?.some((branch: any) => branch.refundStatus?.isSet === false),
    );
    if (liveOrder.refundStatus != null && requiresNoRefund) {
      // Recorded at the claim rather than after it: which refund the order held
      // when the claim was made is what tells door 4's guard apart from a benign
      // miss, and it is the fact the refusal turns on.
      refundAtClaim = {
        refundStatus: liveOrder.refundStatus,
        refundOwedMinor: liveOrder.refundOwedMinor,
        refundNote: liveOrder.refundNote,
      };
      return { count: 0 };
    }
    Object.assign(liveOrder, data);
    return { count: 1 };
  });

  const res = await cancel();

  expect(res.status).toBe(409);
  expect(refundAtClaim).toEqual({
    refundStatus: "pending",
    refundOwedMinor: 10_000,
    refundNote: "provider refund is still settling",
  });
  expect(liveOrder).toMatchObject({
    status: "Paid",
    refundStatus: "pending",
    refundOwedMinor: 10_000,
    refundNote: "provider refund is still settling",
  });
  expect(processRefund).not.toHaveBeenCalled();
});

it("refuses a request with no admin session before anything is written", async () => {
  const res = await cancel(undefined as any, { "x-test-no-admin": "1" });

  expect(res.status).toBe(403);
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  expect(processRefund).not.toHaveBeenCalled();
});

it("refuses an operator cancellation with no reason", async () => {
  const res = await cancel({ reason: "   " });

  expect(res.status).toBe(400);
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  expect(processRefund).not.toHaveBeenCalled();
});

it("refuses an abandoned unpaid card order: that capability is not built", async () => {
  // An operator cancelling an abandoned or pending_payment order would need its
  // own statuses. It is in the deferred file, and the route must not pretend
  // otherwise: only the statuses the buyer route allows are allowed here.
  db.orders.findUnique.mockResolvedValue(paidOrder({ status: "Pending", paymentIntentId: null }));

  const res = await cancel();

  expect(res.status).toBe(400);
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
  expect(processRefund).not.toHaveBeenCalled();
});

it("tells the seller the team cancelled, not the buyer", async () => {
  await cancel();

  const sellerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "seller-1");
  expect(sellerNote.title).toBe("Order cancelled by our team");
  expect(sellerNote.message).toContain("was cancelled by our team, not by the buyer.");
  expect(sellerNote.message).not.toContain("cancelled by the buyer");
});

it("tells the seller the team cancelled when the refund answer is lost", async () => {
  // The rarer branch: the provider call throws and the follow-up check cannot
  // say whether the money moved. The order stays cancelled with a pending
  // refund, and the seller still has to hear who cancelled it.
  processRefund.mockRejectedValue(new Error("provider timeout"));
  refundAlreadyIssued.mockResolvedValue(null);

  const res = await cancel();

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(
    expect.objectContaining({ success: true, refund: { refunded: false, pending: true } }),
  );
  const sellerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "seller-1");
  expect(sellerNote.title).toBe("Order cancelled by our team");
  expect(sellerNote.message).toContain("was cancelled by our team, not by the buyer.");
  expect(sellerNote.message).not.toContain("cancelled by the buyer");
});

it("says the provider could not be read, not that a person must settle it", async () => {
  // Two facts used to share one value. The order behaves the same either way -
  // it stays cancelled with the refund pending, because a live Paid order beside
  // a refund pays the buyer twice - but an incident reader has to be able to tell
  // a failed read from an answer, and so does the next caller that reads this
  // answer.
  processRefund.mockRejectedValue(new Error("provider timeout"));
  refundAlreadyIssued.mockResolvedValue("provider-unreadable");

  const res = await cancel();

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(
    expect.objectContaining({ success: true, refund: { refunded: false, pending: true } }),
  );
  // The cancellation is not undone: the undo puts the order back to Paid.
  expect(
    tx.orders.updateMany.mock.calls.some(([arg]: any[]) => arg?.data?.status === "Paid"),
  ).toBe(false);
  expect(mockLogger.warning.mock.calls.map((c: any[]) => c[0]).join("\n")).toMatch(
    /could not read the refund state/i,
  );

  // The answer that is a fact about the money keeps its own line and its own
  // route: a person settles it.
  mockLogger.warning.mockClear();
  mockLogger.error.mockClear();
  refundAlreadyIssued.mockResolvedValue("unattributable");
  db.orders.updateMany.mockClear();
  const again = await cancel();
  expect(again.status).toBe(200);
  // The write is pinned to the state the handler read: a settlement that lands between the read and
  // this write makes the update match nothing rather than overwrite it.
  expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  const queuedWrite = db.orders.updateMany.mock.calls[0][0];
  // And it does not name the refund queue's word. This arm could not attribute the provider's
  // answer, so nothing on this row is an instruction to a person to send money - that was the
  // coupling this cut broke: the arm used to be chosen by whether the cap priced anything, so a row
  // whose owed figure started being carried turned into a hand-payout instruction nobody had read
  // the provider for. The owed figure is still carried beside it; the instruction is not.
  expect(queuedWrite.data.refundStatus).toBeNull();
  // The where is the pin, and this is the case for it: the write matches the row only while it
  // still reads what this handler read. Unpinned - `{ id }` - a settlement that lands between the
  // read and this write is overwritten instead of missed, and the money it moved is lost from the
  // record while the buyer is told a person has the rest.
  expect(queuedWrite.where.id).toBeTruthy();
  expect(Array.isArray(queuedWrite.where.AND)).toBe(true);
  expect(queuedWrite.where.AND.length).toBe(3);
  // The values, not just the field names: a where pinned to the wrong figures would still be
  // shaped like a pin and would still let a settlement through.
  const readRow = paidOrder();
  expect(queuedWrite.where.AND[0]).toEqual(
    readRow.refundStatus === null || readRow.refundStatus === undefined
      ? { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }
      : { refundStatus: readRow.refundStatus },
  );
  expect(JSON.stringify(queuedWrite.where.AND[1])).toContain(String(readRow.refundedMinor));
  expect(JSON.stringify(queuedWrite.where.AND[2])).toContain("refundSettledMinor");
  expect(mockLogger.error.mock.calls.map((c: any[]) => c[0]).join("\n")).toMatch(
    /Could not attribute the provider's refund state/,
  );
  expect(mockLogger.warning.mock.calls.map((c: any[]) => c[0]).join("\n")).not.toMatch(
    /could not read the refund state/i,
  );

  // A row carrying a commitment with no carrier - 100.00 committed on a 100.00 order, nothing
  // settled, no refund status - on an arm where the provider could not be read. This is the case
  // the ruling asked for: a positive cap and an unread provider, and the two questions stay apart.
  //
  // The money is owed, so the figure is carried: pricing it out is how 100.00 came to sit in no cap
  // and no queue. The instruction is not, whatever the cap says: nothing on this row tells a person
  // to send money nobody has read the provider for, and the arm must not become one by arithmetic.
  db.orders.findUnique.mockResolvedValue(paidOrder({ refundedMinor: 10000, refundStatus: null }));
  refundAlreadyIssued.mockResolvedValue("unattributable");
  db.orders.updateMany.mockClear();
  const covered = await cancel();
  expect(covered.status).toBe(200);
  const coveredWrite = db.orders.updateMany.mock.calls[0][0];
  expect(coveredWrite.data.refundStatus).toBeNull();
  expect(coveredWrite.data.refundOwedMinor).toBe(10000);
  expect(coveredWrite.data.refundOwedSource).toBe("cap");
  // The note says which of the two facts a reader is looking at: a figure is recorded, and reading
  // the provider comes first.
  expect(String(coveredWrite.data.refundNote)).toMatch(/could not be attributed/i);
  expect(String(coveredWrite.data.refundNote)).toMatch(/nothing here is an instruction to send/i);
  // And the buyer is told the money is not back, not that a person has been asked to send it.
  expect(await covered.json()).toEqual(
    expect.objectContaining({ success: true, refund: { refunded: false, pending: true } }),
  );

});

it("refuses to run for a caller who is not an admin, even when asked to", async () => {
  // The route's isAdmin middleware normally guarantees this. The wrapper checks
  // it too, where the flag is read, so a second caller cannot inherit the
  // operator's powers just by passing the flag.
  const { adminCancelOrder } = require("../../apps/order-service/src/controllers/order");
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await adminCancelOrder(
    {
      role: "user",
      user: { id: "buyer-1", role: "user" },
      params: { orderId: oid },
      body: { reason: "not my call" },
    },
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(403);
  expect(db.orders.findUnique).not.toHaveBeenCalled();
  expect(tx.orders.updateMany).not.toHaveBeenCalled();
});

it("keeps the buyer's own wording when the buyer cancels", async () => {
  // The buyer path is the default actor: same route body, no admin session.
  db.orders.findUnique.mockResolvedValue(paidOrder({ userId: "admin-1" }));

  const { cancelOrder } = require("../../apps/order-service/src/controllers/order");
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await cancelOrder({ user: { id: "admin-1" }, params: { orderId: oid }, body: {} }, res, jest.fn());

  const sellerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "seller-1");
  expect(sellerNote.title).toBe("Order cancelled by the buyer");
  expect(sellerNote.message).toContain("was cancelled by the buyer.");
});

it("gives the coupon use back to the buyer's allowance when the team cancels", async () => {
  // The redemption row and the allowance are two different records of the same
  // use. This path used to delete the row and leave the allowance spent, so the
  // buyer's next checkout with that code was refused on a use that no longer
  // existed.
  db.orders.findUnique.mockResolvedValue(paidOrder({ couponCode: "SAVE10" }));
  tx.coupon_redemptions.findMany.mockResolvedValue([{ id: "redemption-1", couponId: "code-1" }]);
  tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });

  const res = await cancel();

  expect(res.status).toBe(200);
  // The read carries the row's own id and key, not just the coupon: the undo
  // restores the rows this cancel released, and it can only do that from what
  // was read here.
  expect(tx.coupon_redemptions.findMany).toHaveBeenCalledWith({
    where: { orderId: oid, userId: "buyer-1" },
    select: { id: true, couponId: true, createdAt: true, dedupeKey: true },
  });
  expect(tx.coupon_user_usage.updateMany).toHaveBeenCalledWith({
    where: { couponId: "code-1", userId: "buyer-1", count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
});

it("drives the door's unreadable arm, so the flag it passes is pinned by a case and not just by the copy", async () => {
  // The flag lives at the call site, and a call site is exactly where a wrong positional boolean
  // hides: this case drives the route, so dropping the flag from `notifyCancellation` or from
  // `cancelledMessage` puts the old sentence back on both surfaces and reds here. Without it the
  // new spec's coverage of `buyerRefundCopy` would stay green with the door wired to nothing.
  processRefund.mockRejectedValue(new Error("provider timeout"));
  refundAlreadyIssued.mockResolvedValue("provider-unreadable");

  const res = await cancel();
  const body = await res.json();

  expect(res.status).toBe(200);
  // The watching sentence, which is the one this arm is honest with: the provider was not read, so
  // nothing accepted the refund, and nobody has the row yet because the next sweep looks again.
  expect(body.message).toContain(
    "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
  );
  // The two claims this arm must not make: that a provider accepted the refund, and a window.
  expect(body.message).not.toContain("accepted by the payment provider");
  expect(body.message).not.toContain("statement");
  // And the hand-payment promise, which is the cash arm's false claim on a read nobody made.
  expect(body.message).not.toContain("pays these back by hand");

  // The notification carries the same sentence, from the same flag: the toast and the notice are
  // two call sites of one rule, and the bug this fixes was them disagreeing.
  const buyerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "buyer-1");
  expect(buyerNote).toBeTruthy();
  expect(buyerNote.message).toContain("We are still watching it, and if we cannot confirm it, our team takes it over.");
  expect(buyerNote.message).not.toContain("accepted by the payment provider");
  expect(buyerNote.message).not.toContain("pays these back by hand");
  // The title is the one thing on this path the flag actually moves: on a card order the message
  // is the watching sentence either way, because the door passes no follow-up. So this assertion is
  // what pins the notification's routing - delete the flag from `notifyCancellation` and the title
  // goes back to "We are still confirming your refund".
  expect(buyerNote.title).toContain("checking");
});

it("drives the door's OTHER unreadable arm, where the send returns instead of throwing", async () => {
  // The door has two unreadable paths and they are not the same kind of thing. The case above mocks
  // the throw, where `refundAlreadyIssued` cannot answer either; this one is a returned result
  // carrying `manualReason: "provider-unreadable"`, which never enters the catch and never reaches
  // `refundAnswer`. Only the first was routed, so this arm still told the buyer the money would be
  // sent back by hand on a refund the provider may already have sent - the double payment the
  // `unverified` state exists to prevent, promised in the sentence meant to prevent it.
  processRefund.mockResolvedValue({
    refunded: false,
    pending: false,
    manual: true,
    manualReason: "provider-unreadable",
    message: "The provider could not be reached to check the refund.",
  });

  const res = await cancel();
  const body = await res.json();

  expect(res.status).toBe(200);
  expect(body.message).toContain("could not reach your payment provider");
  expect(body.message).toContain("Our team will check with the provider before sending anything.");
  // The promise this arm must not make on an unreadable read.
  expect(body.message).not.toContain("You will still be refunded");

  const buyerNote = db.notifications.create.mock.calls
    .map((c: any) => c[0].data)
    .find((d: any) => d.receiverId === "buyer-1");
  expect(buyerNote).toBeTruthy();
  expect(buyerNote.message).toContain("Our team will check with the provider before sending anything.");
  expect(buyerNote.message).not.toContain("You will still be refunded");
  expect(buyerNote.title).toContain("checking");
});

it("keeps the hand-refund promise on a manual arm the door did not read", async () => {
  // The control: a manual row whose provider answer WAS read still says the money will be paid
  // back, because that is true there. Only the unread arm moves.
  processRefund.mockResolvedValue({
    refunded: false,
    pending: false,
    manual: true,
    manualReason: "provider-unreadable-permanent",
    message: "The provider refused the refund.",
  });

  const res = await cancel();
  const body = await res.json();

  expect(body.message).toContain("You will still be refunded");
  expect(body.message).not.toContain("could not reach your payment provider");
});
