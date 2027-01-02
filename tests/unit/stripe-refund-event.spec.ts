// A refund made in the Stripe dashboard moved real money and left the order
// saying Paid, so the shipping guard let the goods out. These checks pin what
// the event does to the order and who is told.
//
// The delivery cap's case here is "keeps a shipped order's delivery on that order instead of
// spilling it onto another one": with the room at the goods total the plan spills the delivery share
// onto the payment's other order, and that case is the one that fails - measured by reverting the
// capacity line. The mark the money lane expected to see is not reachable from this defect: the
// money is placed, just on the wrong order, so nothing is ever marked unattributed.
import { asTransactionHandle, transactionView } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  // `hget` is here because the queue's writer reads its record before it writes one, and a double
  // without the method does not answer "no record" - it throws, and the writer now refuses a record
  // it could not read rather than replacing it. A fixture that leaves the method out fails as a
  // refusal several frames away from the case that queued the payment.
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), hset: jest.fn(), hget: jest.fn().mockResolvedValue(null), hgetall: jest.fn(), hdel: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})) },
    orders: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      // The read-back that turns the claim into the event's seq. A row with no version yet: the
      // allocation arm appends its `refund_committed` event in this same transaction, and the writer
      // refuses a version reply below the number it computed from this read - a read of 1 against a
      // version store that starts at 0 made the first append throw and took the allocation with it.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 0 }),
      updateMany: jest.fn(),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    // The settle notice counts the cases still waiting on a person, and that read is the
    // both-types aggregation now: a typed `findMany` answers nothing for a case whose
    // `orderId` holds a plain string, which is the miss the read exists to stop.
    order_cases: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    notifications: { create: jest.fn() },
  };
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});
// The wallet's writer is stubbed here, deliberately: this file is about whether the
// event reaches it with the right arguments, and the writer's own arithmetic is
// covered against a real database in the integration spec. A case that stubs the
// call still fails the moment the call is removed, which is the defect this guards.
const mockSyncQuietly = jest.fn();
const mockSyncInTransaction = jest.fn();
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: (...args: any[]) => mockSyncQuietly(...args),
  syncSellerLedgerInTransaction: (...args: any[]) => mockSyncInTransaction(...args),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));
const claimLog: { level: string; message: string }[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    debug: (message: string) => claimLog.push({ level: "debug", message }),
    info: (message: string) => claimLog.push({ level: "info", message }),
    warning: (message: string) => claimLog.push({ level: "warning", message }),
    error: (message: string) => claimLog.push({ level: "error", message }),
  }),
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  commitReservation: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
  },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";
import redis from "@packages/libs/redis";
import { stripe, logger } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";
import { netRevenueOf } from "../../packages/utils/order-status";

const db = prisma as any;
// The id claim an allocation write used to carry in its where. It is decided in code now,
// from the row the allocation reads, because Prisma's "does not contain" filter excludes a
// document whose list field is absent - and an omitted String[] is absent, not empty, which
// is most rows. So the expected where carries no id clause; what the claim does is pinned by
// the refusal case in this file and by provider-refund-write-settled-marker.spec.ts.
const claimWhere = (..._ids: string[]) => ({});
// The marker the allocation pins, in the shape `sameNumberAsRead` produces: the figure the plan
// read, or the absent/null pair for a row that carries none. Written out here for the same reason
// the figure clause is: a copy in the test is what makes a dropped pin red.
const markerPin = (value: number | null) =>
  value === null
    ? { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }
    : { refundSettledMinor: value };
const claimData = (...ids: string[]) => ({ refundSettledIds: { push: ids } });

// The status clause both allocation writes carry, written out here rather than imported:
// a copy in the test is what makes a dropped arm red instead of silently matching itself.
// "manual" is the hand settlement's own state, "manual_pending" a case's, "disputed" a
// chargeback's - a provider refund records nothing on those rows (row 888).
// The figure a guarded allocation write was planned from, wherever the clause sits: the
// write carries two questions under AND now - the figure it read, and whether another
// writer owns the row - so a simulator that only reads the top level stops seeing the
// guard and starts believing an unguarded write landed.
const figureGuardOf = (where: any): number | undefined => {
  if (!where) return undefined;
  if (typeof where.refundedMinor === "number") return where.refundedMinor;
  for (const arm of Array.isArray(where.AND) ? where.AND : []) {
    if (typeof arm?.refundedMinor === "number") return arm.refundedMinor;
  }
  return undefined;
};
const carriesAFigureGuard = (where: any): boolean =>
  !!where && (where.refundedMinor !== undefined || where.OR !== undefined || Array.isArray(where.AND));

const ownedByAnotherWriter = (states: string[]) => ({
  OR: [
    { refundStatus: { notIn: states } },
    { refundStatus: { isSet: false } },
  ],
});
// The figure write refuses the rows a case, a hand settlement or a chargeback owns; the
// promotion refuses those and a row already refunded, because it closes a row rather than
// moving a figure. Two lists, because the two writes ask two questions.
const FIGURE_OWNED = ["disputed", "manual", "manual_pending", "unverified"];
const PROMOTION_OWNED = ["refunded", ...FIGURE_OWNED];

const cache = redis as any;
const webhooks = (stripe as any).webhooks;

// The version each order's appends move, and the read that has to see it.
//
// The allocation arm now appends twice in one transaction - `refund_committed` for the figure it
// raised and `refund_settled` for the money that moved - and `advanceVersion` refuses a reply past
// the number the caller's own read computed. A row double that answered no version made the second
// append look like another writer's: the transaction aborted, and the wallet writer and the status
// promotion after it were never reached. That is a fixture modelling a row that cannot take a
// second fact, not the arm, so the read below answers the number the appends left.
const versions = new Map<string, number>();
// The shared double's own answers, kept so every command that is not the version move (the ledger's
// insert, the stock release) still gets the answer it had before this file wrapped it.
const baseRawCommand = db.$runCommandRaw.getMockImplementation();
const charges = (stripe as any).charges;
const refundsApi = (stripe as any).refunds;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (charge: Record<string, any>, type = "charge.refunded") => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_r1",
    type,
    data: { object: charge },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res };
};

const order = {
  id: "o1",
  total: 250,
  status: "Paid",
  refundStatus: null,
  userId: "u1",
  shop: { sellerId: "seller-1" },
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    db.orders.findUnique = jest.fn().mockResolvedValue({ stateVersion: 1 });
  }
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([order]);
  // The version moves with the appends, and the read answers the number the last one left.
  versions.clear();
  db.$runCommandRaw.mockImplementation(async (command: any) => {
    if (command?.findAndModify === "orders") {
      const id = String(command?.query?._id?.$oid ?? command?.query?._id ?? "");
      const next = (versions.get(id) ?? 0) + 1;
      versions.set(id, next);
      return { value: { stateVersion: next }, ok: 1 };
    }
    return baseRawCommand(command);
  });
  // The fresh read the settled write does inside its transaction: what the row
  // holds by the time the write runs. No amount recorded and no status, which is
  // the ordinary case for an order that only ever had this refund.
  db.orders.findUnique.mockImplementation(async (args: any) => ({
    refundStatus: null,
    refundedMinor: 0,
    stateVersion: versions.get(String(args?.where?.id ?? "")) ?? 0,
  }));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.notifications.create.mockResolvedValue({});
  db.order_cases.findMany.mockResolvedValue([]);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  // The payload never carries `refunds`; the handler reads the charge once with
  // `expand: ['refunds']`. Tests that care about the list set it here.
  charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });
  refundsApi.list.mockResolvedValue({ data: [], has_more: false });
});

describe("charge.refunded", () => {
  it("marks the order refunded with its own total, not the charge's figure", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // refundedMinor is what a case decision caps itself at. The order's own total
    // is what it refunded: the charge's figure is the sum across every order on
    // the payment and would tell each of them it had refunded the lot. It is
    // added, never assigned - the row can already hold more than the total - and
    // the write that adds it is guarded on the value it read.
    const amountWrite = writes.find((w: any) => w.data?.refundedMinor !== undefined);
    expect(amountWrite.data.refundedMinor).toEqual({ increment: 250_00 });
    expect(amountWrite.where).toEqual({
      id: "o1",
      AND: [
        { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
        { refundedMinor: 0 },
        // The marker as the transaction read it: the movement this write appends names the figure
        // the marker stands at once it lands, so a marker that moved in between makes the write miss
        // rather than leaving the entry naming a figure the row has left.
        { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
      ],
    });
    // The status write carries no amount at all: two writes, each with the guard
    // its own field needs, so neither can undo the other.
    const statusWrite = writes.find((w: any) => w.data?.refundStatus === "refunded");
    expect(statusWrite.where).toEqual({
      id: "o1",
      AND: [{
        OR: [
          // The door now names the same three states the recorder refuses to overwrite: a
          // `manual_pending` row is a case's own money, and this webhook used to clear it.
          { refundStatus: { notIn: ["refunded", "disputed", "manual_pending"] } },
          { refundStatus: { isSet: false } },
        ],
      }],
    });
    // The owed amount and the note are cleared with it: the queue prices a
    // pending row, so a refund that lands here after one was priced would
    // otherwise leave an amount to send on a row that owes nothing.
    expect(statusWrite.data).toEqual({
      refundStatus: "refunded",
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundNote: null,
      updatedAt: expect.any(Date),
    });
  });

  it("does not take an order's refunded amount down to its total when the record is ahead of it", async () => {
    // A case decision records what the provider actually paid, which can be more
    // than the order's own total. This write used to assign
    // Math.max(<the amount read earlier in the webhook>, total) as an absolute
    // value, so a row that was ahead of its total was taken back down to it and
    // the order read as less refunded than the money that moved - the number the
    // next refund decision caps itself at.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100, refundedMinor: 6000 },
    ]);
    // What the row holds by the time the write runs: the decision recorded 150.00
    // against a 100.00 order.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "manual", refundedMinor: 15000 });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // Nothing assigns the total: the record stays where it is, and only the
    // status moves.
    for (const write of writes) {
      expect(write.data.refundedMinor).not.toBe(100_00);
    }
    const statusWrite = writes.find((w: any) => w.data?.refundStatus === "refunded");
    expect(statusWrite).toBeTruthy();
    expect(statusWrite.data.refundedMinor).toBeUndefined();
  });

  it("says a case is still open when the provider's refund lands on a hand decision", async () => {
    // Row 633. The case was decided as a hand refund, so it stays manual_pending
    // until a person settles it through the case route - and the provider's own
    // refund marks the order "refunded" first. A notice that says only "marked
    // refunded and blocked from shipping" reads as finished, and the person who
    // reads it has no reason to go looking for the case behind it.
    db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-1" }, orderId: "o1", refundStatus: "manual_pending", status: "decided" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The match is the both-types arm for the order, and the case's own state is filtered
    // here rather than in the pipeline. "o1" is not a 24-hex id, so it has one arm.
    expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0].$match).toEqual({
      orderId: { $in: ["o1"] },
    });
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    expect(message).toContain("marked refunded");
    expect(message).toMatch(/1 case\(s\) on these orders are still open/);
    // Only the admin's copy: a seller cannot settle a case, so telling them one is
    // open gives them a task they cannot do.
    const sellerCopy = db.notifications.create.mock.calls
      .filter((c: any) => c[0].data.receiverId === "seller-1")
      .map((c: any) => c[0].data.message)
      .join(" ");
    expect(sellerCopy).toContain("marked refunded");
    expect(sellerCopy).not.toMatch(/still open/);
  });

  it("still records the refund when the case read fails, and logs what it could not read", async () => {
    // The refund record is worth more than the sentence describing it.
    db.order_cases.aggregateRaw.mockRejectedValue(new Error("mongo gone"));
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    expect(message).toContain("marked refunded");
    expect(message).not.toMatch(/still open/);
    expect(db.orders.updateMany).toHaveBeenCalled();
    const warnings = (logger as any).warning.mock.calls.map((c: any) => String(c[0])).join(" ");
    expect(warnings).toMatch(/could not read the cases waiting on a settle/);
  });

  it("does not mark the orders refunded while the refund on the charge is still pending", async () => {
    // Stripe counts a refund in amount_refunded, and sets charge.refunded, as soon
    // as the refund is created - a pending refund is in that figure and can still
    // fail. Read off the figure, the orders would be marked refunded, every watcher
    // would stop, and the buyer would be told their money is back before it is.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "pending", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const orderWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("pending");
    // Nothing is recorded as refunded: it is what a case decision caps itself at.
    expect(orderWrite.data.refundedMinor).toBeUndefined();
    expect(String(orderWrite.data.refundNote)).toMatch(/has not settled/i);
    // The buyer is not told their money is back, because it is not.
    const buyerNotices = db.notifications.create.mock.calls.filter(
      (c: any) => c[0].data.title === "Your payment was refunded",
    );
    expect(buyerNotices).toHaveLength(0);
    // A person is told, and told the right thing.
    const notices = db.notifications.create.mock.calls.map((c: any) => String(c[0].data.title));
    expect(notices).toContain("Refund not settled yet");
    expect(notices).not.toContain("Refund recorded");
  });

  it("says on an unverified row that the provider reports the money back, and keeps the flag", async () => {
    // Row 4221. The guarded write refuses an `unverified` row on purpose, and the flag exists
    // because a person has to look at the payment. What the row did not do was say what the
    // provider reported: it stood still while the event was acknowledged, so a sender saw success
    // and the row said nothing. The outcome is written on the row now, in a field of its own, on a
    // write whose where requires the flag - so it cannot clear it. It may not go in `refundNote`
    // either: that column is the sentence a person reads as the reason the row is waiting, and the
    // escalation owns it - it finds its rows by excluding the one sentence it writes (row 4378), so a
    // sentence here would be shown to an operator as the wrong diagnosis until the next pass.
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Cancelled", refundStatus: "unverified", refundOwedMinor: 42000 },
    ]);
    // The charge says the whole amount came back and its refund list cannot be read - the state
    // `readChargeRefundList` answers null for, and the one the verifier measured live: the handler
    // cannot tell whether the money is back, so it must not settle the row and must not leave it
    // silent either.
    charges.retrieve.mockRejectedValue(new Error("provider unreadable"));
    // The guarded write matches nothing on this row, which is the state the case is about.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // Acknowledged, and that is the right answer: a redelivery carries the same payload and meets
    // the same flag, so a non-200 would be a retry loop over an event that can never match.
    expect(res.status).toHaveBeenCalledWith(200);

    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // The state write is attempted and cannot land: its own where excludes the flag, which is the
    // reason the row stood still. Asserted here so a later reader does not read "no write" into it -
    // the write is there, and this is the clause that makes it a no-op on this row.
    const stateWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(stateWrite).toBeTruthy();
    expect(JSON.stringify(stateWrite.where)).toContain("unverified");
    // And the row now states the provider's report, on a write that cannot land without the flag.
    // The outcome goes in a field of its own. It may not go in `refundNote`: that column is the
    // sentence a person reads as the reason the row is waiting, and the escalation owns it, so a
    // sentence written here would put the wrong diagnosis in front of the operator until the pass
    // replaced it.
    const outcomeWrite = writes.find((w: any) => w.data?.refundProviderReportedAt);
    expect(outcomeWrite).toBeTruthy();
    expect(outcomeWrite.where).toEqual({ id: "o1", refundStatus: "unverified" });
    expect(outcomeWrite.data.refundStatus).toBeUndefined();
    expect(outcomeWrite.data.refundNote).toBeUndefined();
    // And the note the escalation matches is left exactly as it was.
    expect(writes.some((w: any) => w.data?.refundNote !== undefined && !w.data?.refundStatus)).toBe(false);
  });

  it("leaves a case's hand payout alone when the provider settles the payment in full", async () => {
    // A `manual_pending` row is a case's own money: the case recorded the amount a person is
    // about to pay, and its own route is what settles it. The recorder next door already refuses
    // to overwrite that state (`REFUND_SETTLED_ELSEWHERE`), and this door used a shorter list, so
    // a provider refund that settled in full raised the figure, stamped "refunded" and cleared
    // `refundOwedMinor`, `refundSettledBaseMinor` and `refundNote` - a case's reservation and its
    // reason, from a webhook that never read the case.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "manual_pending", refundedMinor: 0 });
    db.order_cases.findMany.mockResolvedValue([{ orderId: "o1" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data?.refundStatus === "refunded")).toBe(false);
    expect(writes.some((w: any) => w.data?.refundOwedMinor === null)).toBe(false);
    // The row is left entirely alone: nothing clears the case's reservation or its reason, and
    // nothing claims the money came back through this door.
    expect(writes.some((w: any) => w.data?.refundStatus !== undefined)).toBe(false);
  });

  it("still records the settled refund on a row the case does not own", async () => {
    // The control for the case above: the same event on a row that is merely `pending` writes
    // exactly what it wrote before - the fix must not become a change of behaviour for everyone.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "pending", refundedMinor: 0 });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const statusWrite = writes.find((w: any) => w.data?.refundStatus === "refunded");
    expect(statusWrite).toBeTruthy();
    expect(statusWrite.data.refundOwedMinor).toBeNull();
  });

  it("neither raises nor stamps an unverified row the charge says settled in full", async () => {
    // Row 4376, and the mirror of row 4221 above. `unverified` is the status that says nobody has
    // confirmed this payment yet, so a person has to look at it. The settled arm is the one built for
    // "the money has settled", and it decides that from the charge's refund list: read, and empty,
    // settles the charge in full. An unverified row is exactly the row whose list says nothing, so it
    // walked through the arm built for the opposite state - its figure was raised to the order's own
    // total and it was stamped "refunded", which is the one status a person was still holding.
    db.orders.findMany.mockResolvedValue([
      { ...order, refundStatus: "unverified", refundedMinor: 0 },
    ]);
    // The fresh read inside the transaction is the one the arm decides on, and it is the row that
    // still answers `unverified` by the time the write runs.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "unverified", refundedMinor: 0 });
    // The provider answers an empty list, which is what makes `settledInFull` true on this row.
    charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });
    // The write below would land if it ran: the refusal has to be the reason nothing moved, not a
    // double that answered zero.
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // Acknowledged: a redelivery carries the same payload and meets the same flag, so a non-200 would
    // be a retry loop over an event that can never move this row.
    expect(res.status).toHaveBeenCalledWith(200);

    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // Neither half of the raise. The figure is the half that moves money...
    expect(writes.some((w: any) => w.data?.refundedMinor !== undefined)).toBe(false);
    // ...and the stamp is the half that would close a row a person is still working.
    expect(writes.some((w: any) => w.data?.refundStatus !== undefined)).toBe(false);
    // The row is not left silent either: the provider's report goes on its own column, on a write
    // whose where requires the flag, which is row 4221's shape on this arm.
    const outcomeWrite = writes.find((w: any) => w.data?.refundProviderReportedAt);
    expect(outcomeWrite).toBeTruthy();
    expect(outcomeWrite.where).toEqual({ id: "o1", refundStatus: "unverified" });
    // And the buyer is not told their money is back, because this door did not establish that.
    const buyerNotices = db.notifications.create.mock.calls.filter(
      (c: any) => c[0].data.title === "Your payment was refunded",
    );
    expect(buyerNotices).toHaveLength(0);
  });

  it("still raises and stamps a settled refund on a row that is merely pending", async () => {
    // The control for the case above, on the same empty list: the fix must not become a change of
    // behaviour for every row that arrives without refunds expanded. `pending` is a row nobody is
    // holding, so the arm's ordinary answer stands.
    db.orders.findMany.mockResolvedValue([{ ...order, refundStatus: "pending", refundedMinor: 0 }]);
    // The fresh read too, so this case is about a row that is `pending` at the moment the arm
    // decides rather than about a row with no status at all.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "pending", refundedMinor: 0 });
    charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data?.refundedMinor !== undefined)).toBe(true);
    expect(writes.some((w: any) => w.data?.refundStatus === "refunded")).toBe(true);
  });

  it("sends a paid order to the refund queue, because the sweep only watches cancelled ones", async () => {
    // The reconciliation job's own query is status "Cancelled" with refundStatus
    // "pending": a paid order parked on "pending" would sit where nothing looks at
    // it. "manual" is the state the refund queue lists, and the settle route asks
    // the provider before it records a hand payout.
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "requires_action", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const orderWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("manual");
    expect(String(orderWrite.data.refundNote)).toMatch(/confirm it at the payment provider/i);
    expect(orderWrite.data.refundOwedMinor).toBe(25000);
  });

  it("does not reprice an amount the row already carries", async () => {
    // The order's total is all this handler can compute, and the row may already
    // carry an amount a case agreed or the queue priced. Writing the total over it
    // turns a decided figure into the whole order, and a case's agreed amount is
    // what a hand payout would then be recorded at.
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Paid", refundStatus: "manual", refundOwedMinor: 9000, total: 250 },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "pending", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    // The status still moves - the money is not back - but the amount is left as
    // the row recorded it.
    expect(orderWrite.data.refundStatus).toBe("manual");
    expect(orderWrite.data.refundOwedMinor).toBeUndefined();
  });

  it("does not record an unsettled refund on a row a case owns", async () => {
    // The row here is a case's: it decided a hand refund of 9000 on a 250.00 order
    // and its own settle route is guarded on "manual_pending". The updateMany mock
    // reads the guard and answers the way a store would, so the case below is
    // decided by the guard rather than by a number the test chose: drop
    // "manual_pending" from the exclusion and the write matches, the row is
    // rewritten to "manual" with the full total owed, and the case that later
    // settles it matches nothing.
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Paid", refundStatus: "manual_pending", refundOwedMinor: 9000 },
    ]);
    db.orders.updateMany.mockImplementation(async (args: any) => {
      // The row a case owns is present and reads "manual_pending", so only the
      // exclusion decides it: the absent-field branch is for a row with no status
      // at all, which this one is not.
      const excluded: string[] = args.where?.AND?.[0]?.OR?.[0]?.refundStatus?.notIn ?? [];
      return { count: excluded.includes("manual_pending") ? 0 : 1 };
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "pending", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    expect(orderWrite.where.AND[0].OR[0].refundStatus.notIn).toContain("manual_pending");
    // And the code read the zero: the row was left alone and written down as left
    // alone, rather than being counted as one of the orders it marked.
    const logged = (logger.warning as jest.Mock).mock.calls.map((c: any[]) => String(c[0]));
    expect(logged.some((line: string) => /order o1 was left alone/.test(line))).toBe(true);
  });

  it("says nothing was marked when the guard matches no row", async () => {
    // The guard is what keeps this handler off a row something else owns, so the
    // branch where it matches nothing is the one that has to be read. The mock
    // resolves 0 here rather than the usual 1: with a mock that only ever answers
    // 1, the case's row is written and the count is never looked at.
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Paid", refundStatus: "manual_pending", refundOwedMinor: 9000 },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "pending", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    // Nothing was written, so the buyer is not told their money is back.
    expect(
      notices.filter((n: any) => n.title === "Your payment was refunded")
    ).toHaveLength(0);
    // And no admin notice either, which is the rule this handler already had: a
    // full refund that changed nothing is the same thing to a reader as a second
    // delivery of the same event, and "0 order(s) are marked refunded" reads like
    // a refund nobody acted on. Silence is right; a skip that looks like a write is
    // not, so the line below is the record.
    expect(notices).toHaveLength(0);
    const logged = (logger.warning as jest.Mock).mock.calls.map((c: any[]) => String(c[0]));
    expect(logged.some((line: string) => /order o1 was left alone/.test(line))).toBe(true);
    expect(logged.some((line: string) => /manual_pending/.test(line))).toBe(true);
  });

  it("does take a case's row once the provider has actually settled the refund", async () => {
    // The asymmetry is the point. While the refund is unsettled the case's agreed
    // amount is still the commitment, so the row is the case's. Once every refund
    // on the charge has succeeded the money is back: leaving the row at
    // "manual_pending" would send a person to pay a refund the provider already
    // paid.
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Paid", refundStatus: "manual_pending", refundOwedMinor: 9000 },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("refunded");
    expect(orderWrite.data.refundOwedMinor).toBeNull();
  });

  it("records the orders as waiting when the refund list cannot be read at all", async () => {
    // "Cannot tell" is not "the money is back": an unreadable list takes the same
    // branch, and the reconciliation job asks the provider and settles it either way.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockRejectedValue(new Error("stripe is unreachable"));
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const orderWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("pending");
    expect(String(orderWrite.data.refundNote)).toMatch(/could not be read/i);
  });

  it("does not price an amount owed from a refund list it could not read", async () => {
    // The figure and the read it came from. A charge that says refunded in full with a list
    // nobody could read leaves `refundedMinor` on the order as the only thing this handler
    // knows about the money, and it is the figure the failed read would have corrected.
    // Writing a cap from it hands a person a definite amount to send, derived from the answer
    // that did not arrive. The row keeps its note and its status, and carries no figure.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockRejectedValue(new Error("stripe is unreachable"));
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("pending");
    expect("refundOwedMinor" in orderWrite.data).toBe(false);
    expect("refundOwedSource" in orderWrite.data).toBe(false);
    expect("refundSettledBaseMinor" in orderWrite.data).toBe(false);
  });

  it("still prices the whole order when the list was read and every refund on it failed", async () => {
    // The control, and the reason the guard is "was the list read" rather than "did anything
    // fail": a refund the provider answered and refused moved nothing, so the whole total is
    // genuinely owed, and the row has to carry the figure a person sends.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "failed", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundOwedMinor).toBe(25000);
    expect(orderWrite.data.refundOwedSource).toBe("cap");
  });

  it("marks the orders refunded once every refund on the charge has succeeded", async () => {
    // The control: the gate must not hold back a refund the provider has paid out.
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const orderWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("refunded");
    const amountWrite = writes.find((w: any) => w.data?.refundedMinor !== undefined);
    expect(amountWrite.data.refundedMinor).toEqual({ increment: 250_00 });
  });

  it("gives each order on a fully refunded payment its own total", async () => {
    // 100 + 150 on one intent, 250 refunded: both orders are fully refunded, and
    // neither is told it refunded the other's money too.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100 },
      { ...order, id: "o2", total: 150, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const raises = writes.filter((w: any) => w.data?.refundedMinor !== undefined);
    expect(raises).toEqual([
      { where: expect.objectContaining({ id: "o1" }), data: expect.objectContaining({ refundedMinor: { increment: 100_00 } }) },
      { where: expect.objectContaining({ id: "o2" }), data: expect.objectContaining({ refundedMinor: { increment: 150_00 } }) },
    ]);
  });

  it("warns at the allocation site when two movements could be the refund it is about to count", async () => {
    // The allocation site is the one that runs on the ordinary charge.refunded path, and its arm is the
    // one a person needs: the count is proceeding while two entries could be this refund.
    claimLog.length = 0;
    // The marker starts where the committed figure is: a row whose marker already covers this refund
    // has nothing left to count, and the write is filtered out before any claim is asked - so the
    // fixture that reaches this arm is one where the money is genuinely new to the marker.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Paid", refundedMinor: 0, refundSettledMinor: 0 }]);
    db.orders.findUnique.mockResolvedValue({
      stateVersion: 1,
      refundStatus: null,
      refundedMinor: 0,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundFailedIds: [],
      refundSettledMovements: [
        { refundId: null, amountMinor: 1000, landedMinor: 1000, paymentIntentId: "pi_1" },
        { refundId: null, amountMinor: 1000, landedMinor: 1000, paymentIntentId: "pi_1" },
      ],
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const warnings = claimLog.filter((entry) => entry.level === "warning").map((entry) => entry.message);
    expect(warnings.length).toBeGreaterThan(0);
    // The arm here is the one the allocation can actually reach: its amount is a remainder below the
    // order's total, so the claim cannot prove the movement is this refund's and says so rather than
    // reporting an absence. The line names the site, the refund and both entries.
    expect(
      warnings.some(
        (line) =>
          /charge\.refunded allocation/.test(line) &&
          /cannot judge \(amount_below_total\)/.test(line) &&
          /1000 landed at 1000 on pi_1/.test(line),
      ),
    ).toBe(true);
  });

  it("says the count was suppressed, not counted, when the allocation finds the refund id already on the row", async () => {
    // The re-delivered webhook, end to end at the site that runs on the ordinary path: the refund id is
    // already in the row's list and there is no id-less movement of this amount, so the claim finds nothing
    // to match and the allocation writes nothing. The arm is `none` and the write was a suppression, and a
    // line built from the arm alone said "the money is counted" on a row that counted nothing.
    claimLog.length = 0;
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Paid", refundedMinor: 0, refundSettledMinor: 0 }]);
    db.orders.findUnique.mockResolvedValue({
      stateVersion: 1,
      refundStatus: null,
      refundedMinor: 0,
      refundSettledMinor: 0,
      refundSettledIds: ["re_1"],
      refundFailedIds: [],
      refundSettledMovements: [],
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const allocation = claimLog.filter((entry) => /charge\.refunded allocation/.test(entry.message)).map((entry) => entry.message);
    expect(allocation.length).toBeGreaterThan(0);
    expect(allocation.every((line) => /already lists this refund id/.test(line))).toBe(true);
    expect(allocation.some((line) => /the money is counted/.test(line))).toBe(false);
  });


  it("does not raise a marker that already covers the refund, and offers no movement claim for it", async () => {
    // The behaviour #2295 changed silently. The allocation priced its movement from the plan's added
    // figure, so a row whose marker already counted this refund had the marker incremented by the
    // figure the plan wanted to add - money counted twice - and a movement claim was asked for it.
    // One formula later the provider's figure for this order less what the marker already counted is
    // nothing, so the allocation is filtered out before any claim is read: the marker keeps the
    // figure it had and nothing is offered.
    claimLog.length = 0;
    db.orders.findMany.mockResolvedValue([
      { ...order, status: "Paid", refundedMinor: 0, refundSettledMinor: 1000 },
    ]);
    db.orders.findUnique.mockResolvedValue({
      stateVersion: 1,
      refundStatus: null,
      refundedMinor: 0,
      refundSettledMinor: 1000,
      refundSettledIds: [],
      refundFailedIds: [],
      refundSettledMovements: [],
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    // The marker is never written: no update carries the field at all, so the figure the row holds is
    // the figure it keeps.
    const writes = db.orders.updateMany.mock.calls.map((call: any) => call[0]);
    expect(writes.some((write: any) => (write?.data ?? write)?.refundSettledMinor !== undefined)).toBe(false);
    // Nothing claims money moved, so no settlement event is appended for this refund.
    const appended = db.order_events.create.mock.calls.map((call: any) => call[0]?.data);
    expect(appended.map((data: any) => data?.kind)).not.toContain("refund_settled");
    // And the claim is never asked: the allocation is filtered before the site that asks it is
    // reached, which is why this case holds the filter and not the claim.
    expect(claimLog.filter((entry) => /charge\.refunded allocation/.test(entry.message))).toHaveLength(0);
  });

  it("records a partial refund on the only order of the payment, without marking it unknown", async () => {
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.filter((w: any) => !(w?.data ?? w)?.stateProjection)).toEqual([
      {
        // Guarded on the figure the plan was built from, so a write that lands
        // after another writer has recorded money matches nothing instead of
        // overwriting it.
        where: { id: "o1", AND: [{ OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }, { refundedMinor: 0 }] }, ownedByAnotherWriter(FIGURE_OWNED), markerPin(null)], ...claimWhere("re_1") },
        data: { refundedMinor: 1000, refundSettledMinor: 1000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") },
      },
    ]);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
  });

  it("hands a partial refund to the wallet's writer, with the refund's own id as the key", async () => {
    // The partial branch is the one the reviewer found writing no reversal at all:
    // the sync used to sit inside the settled-in-full branch, which a partial refund
    // never reaches. This case bites the moment the call moves or disappears.
    mockSyncInTransaction.mockClear();
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    // The flag is the point: a partial refund leaves the order's status alone, so the
    // writer must price the amount that actually settled, not the amount committed.
    expect(mockSyncInTransaction).toHaveBeenCalledWith("o1", db, {
      refundEventId: "re_1",
      refundSettledFromMarker: true,
    });
  });

  it("hands the writer the event's own transaction, not the plain client", async () => {
    // The status write and the reversal are one commit, or they are two: handed the plain
    // client, the reversal lands separately and a ledger failure leaves the order marked
    // refunded with no reversal behind it. Nothing downstream would notice - the quiet belt
    // at the end of this event writes the same key after the commit, so the row appears
    // either way and every other case here stays green. The transaction handle is the whole
    // assertion, so the fake hands out one that is not the client.
    const txHandle: any = { ...db, __isTransaction: true };
    const before = db.$transaction;
    db.$transaction = jest.fn((fn: any) => fn(asTransactionHandle(txHandle)));
    mockSyncInTransaction.mockClear();
    // The branch that writes the reversal: every refund on the charge settled, so the order
    // is marked refunded inside the transaction and the reversal goes in with it.
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }], has_more: false },
    });
    try {
      await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });
    } finally {
      db.$transaction = before;
    }

    expect(mockSyncInTransaction).toHaveBeenCalled();
    // (orderId, client, options): the second argument is the client the writer is handed.
    expect(mockSyncInTransaction.mock.calls[0][1]).toBe(txHandle);
  });

  it("attributes a partial refund that names its order, on a payment covering several", async () => {
    // processRefund stamps metadata.orderId on every refund it creates, so our own
    // partial refunds come back attributable even on a multi-order payment.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 30000, status: "succeeded", metadata: { orderId: "o2" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.filter((w: any) => !(w?.data ?? w)?.stateProjection)).toEqual([
      { where: { id: "o2", AND: [{ OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }, { refundedMinor: 0 }] }, ownedByAnotherWriter(FIGURE_OWNED), markerPin(null)], ...claimWhere("re_1") }, data: { refundedMinor: 30000, refundSettledMinor: 30000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") } },
    ]);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
  });

  it("marks an order a partial-refund event refunded in full, so the money is not counted as revenue", async () => {
    // Two orders of 400 on one payment, and a settled refund of 400.00 naming o2.
    // The charge is not refunded in full, so this is the partial branch - but o2 is
    // now refunded in full, and the row has to say so. netRevenueOf reads
    // refundedMinor === totalMinor under a status that is not "refunded" as the
    // reservation the writer leaves behind and returns the full total, so without the
    // status o2 keeps counting as revenue that came back, and the cancel guard, which
    // refuses when refundStatus is set, stays open on it.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 40000, status: "succeeded", metadata: { orderId: "o2" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 40000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const onO2 = writes.filter((w: any) => w.where?.id === "o2");
    // The figure, then the status: the second write is the one that carries the fix.
    expect(onO2).toHaveLength(2);
    expect(onO2[0].data).toEqual({ refundedMinor: 40000, refundSettledMinor: 40000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") });
    expect(onO2[1]).toEqual({
      where: {
        id: "o2",
        // Under the figure the first write set, so this write can never lower one.
        refundedMinor: 40000,
        ...ownedByAnotherWriter(PROMOTION_OWNED),
      },
      data: {
        refundStatus: "refunded",
        refundedMinor: 40000,
        refundOwedMinor: null, refundSettledBaseMinor: null,
        refundNote: null,
        updatedAt: expect.any(Date),
      },
    });
    // And the row those writes leave behind reads as no revenue, which is the read
    // this row is blocking.
    expect(
      netRevenueOf({ total: 400, refundedMinor: 40000, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null }),
    ).toBe(0);
  });

  it("does not write the refund figure on a row a case, a dispute or a hand settlement owns", async () => {
    // Row 888. The status promotion beside this write has always refused a row a case, a
    // dispute or a hand settlement owns; the figure write under it did not, so a partial
    // refund could raise refundedMinor on exactly those rows. The comment in the handler
    // said so plainly ("the figure above is this writer's existing behaviour for those
    // rows"), and this case is the one that makes it untrue.
    //
    // The row here is a case's: it holds a decided 200.00 of a 400.00 order, its status is
    // the case's own, and a refund list naming it for the whole 400.00 lands on top. The
    // plan raises the figure to the order's total - and a case that then settles does so
    // against a number the provider moved under it.
    db.orders.findMany.mockResolvedValue([
      {
        ...order,
        id: "o1",
        total: 400,
        status: "Paid",
        refundStatus: "manual_pending",
        refundedMinor: 20000,
        refundOwedMinor: 20000,
        refundSettledMinor: 0,
      },
      { ...order, id: "o2", total: 400, status: "Paid", refundStatus: null, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 40000, status: "succeeded", metadata: { orderId: "o1" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 40000, amount: 80000, currency: "egp" });

    const figureWrites = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => w.where?.id === "o1" && w.data?.refundedMinor === 40000 && !w.data?.refundStatus);
    expect(figureWrites).toHaveLength(1);
    // The same exclusion the promotion carries, on the write that moves the figure: the
    // exact list, so dropping an arm from it reds here rather than sliding past a
    // substring ("manual" is inside "manual_pending").
    const notIn = figureWrites[0].where.AND
      .flatMap((arm: any) => arm.OR ?? [])
      .map((clause: any) => clause.refundStatus?.notIn)
      .find(Boolean);
    expect(notIn).toEqual(FIGURE_OWNED);
  });

  it("still records what moved on a case's row, where the figure does not move", async () => {
    // The carve-out the exclusion above depends on, pinned from the marker's side. An
    // allocation that adds nothing is here for the settled marker alone: the money is
    // already on the row as the reservation a case wrote, and the marker is what says it has
    // since left. If the exclusion ever folds over both branches, the marker stops reaching
    // a case's row, the hand payout is priced as uncovered, and the platform pays a decision
    // the provider has already paid - with a green suite, which is why this case exists.
    //
    // o1 is a case's row: manual_pending, 200.00 committed of a 400.00 order, nothing
    // settled yet. The provider then refunds exactly that 200.00, naming o1.
    db.orders.findMany.mockResolvedValue([
      {
        ...order,
        id: "o1",
        total: 400,
        status: "Paid",
        refundStatus: "manual_pending",
        refundedMinor: 20000,
        refundOwedMinor: 20000,
        refundSettledMinor: 0,
      },
      { ...order, id: "o2", total: 400, status: "Paid", refundStatus: null, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 20000, status: "succeeded", metadata: { orderId: "o1" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 20000, amount: 80000, currency: "egp" });

    const onO1 = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => w.where?.id === "o1");
    // Two writes, and the second is new on this arm: the allocation adds no figure here (the case
    // already reserved the 200.00), so the only event it wrote used to be nothing at all - the
    // marker moved and the log did not. It appends `refund_settled` now, and that append's own
    // projection row is the second write. It belongs on this arm because the snapshot is what the
    // buyer's headline reads: left where it was, the row says the refund is pending over a marker
    // that says 200.00 came back.
    expect(onO1).toHaveLength(2);
    // The first is guarded on the figure the plan read, with no ownership clause on it: this
    // write is allowed to reach a case's row.
    expect(onO1[0].where).toEqual({ id: "o1", AND: [{ refundedMinor: 20000 }, markerPin(0)] });
    // It carries the money that moved and not the figure, which is what makes it safe there.
    expect(onO1[0].data.refundedMinor).toBeUndefined();
    expect(onO1[0].data.refundSettledMinor).toEqual({ increment: 20000 });
    expect(onO1[1].where).toEqual({ id: "o1" });
    expect(onO1[1].data.stateProjection).toEqual(
      expect.objectContaining({ moneyState: "partly_refunded", refundedMinor: 20000 }),
    );
  });

  it("records nothing for a refund that is still pending, neither the figure nor a status", async () => {
    // This case used to assert the opposite: that a pending refund recorded its
    // figure while the status stayed unset, on the reasoning that the money was on
    // its way and the figure tracks it. That record is what the row was about - the
    // figure is the one a case decides its cap against, so a pending refund lowered
    // a cap on money the buyer did not have, and a refund that failed afterwards
    // left the figure standing over money that never came back. A refund counts when
    // the provider says it succeeded; until then there is nothing to record.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 40000, status: "pending", metadata: { orderId: "o2" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 40000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.filter((w: any) => w.where?.id === "o2")).toHaveLength(0);
    expect(writes.some((w: any) => w.data?.refundedMinor !== undefined)).toBe(false);
  });

  it("does not mark an order refunded when the refund covers less than its total", async () => {
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 400 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 10000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 10000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    const onO1 = writes.filter((w: any) => w.where?.id === "o1");
    expect(onO1).toHaveLength(1);
    expect(onO1[0].data).toEqual({ refundedMinor: 10000, refundSettledMinor: 10000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") });
  });

  it("splits a partial refund that names no order in proportion to the orders", async () => {
    // Two orders worth the same, one 300.00 refund and nothing saying whose: each
    // gets half, and the sum is exact.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 30000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.filter((w: any) => !(w?.data ?? w)?.stateProjection)).toEqual([
      { where: { id: "o1", AND: [{ OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }, { refundedMinor: 0 }] }, ownedByAnotherWriter(FIGURE_OWNED), markerPin(null)], ...claimWhere("re_1") }, data: { refundedMinor: 15000, refundSettledMinor: 15000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") } },
      { where: { id: "o2", AND: [{ OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }, { refundedMinor: 0 }] }, ownedByAnotherWriter(FIGURE_OWNED), markerPin(null)], ...claimWhere("re_1") }, data: { refundedMinor: 15000, refundSettledMinor: 15000, refundSettledAt: expect.any(Date), updatedAt: expect.any(Date), ...claimData("re_1") } },
    ]);
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    expect(message).toContain("recorded across order o1, o2");
    expect(message).toContain("a case can still refund what is left");
  });

  it("marks the orders when the refund list cannot be read", async () => {
    // No list in the payload and the expand fetch fails: no attribution is
    // possible, and guessing which order the money belonged to is worse than
    // asking a person.
    charges.retrieve.mockRejectedValue(new Error("stripe is down"));
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", isDeleted: false },
      data: { refundUnattributedAt: expect.any(Date), updatedAt: expect.any(Date)      },
    });
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    // This is the one a person has to act on: the money is placed nowhere, every
    // case on the payment is on hold, and the way out is the admin clear.
    expect(message).toContain("Nothing says which order it belonged to");
    expect(message).toContain("clear the mark from the case");
  });

  it("appends one refund_unattributed event per marked order, carrying the mark's own instant", async () => {
    // The write this cut exists to add was observed by nothing: removing the whole append loop left
    // every suite green. This case holds the append's shape - one row per marked order, the system as
    // the actor, a key naming the payment, the order and the instant - and the instant itself, which
    // is the field the fold reads and the one the writer would otherwise stamp with its own clock.
    charges.retrieve.mockRejectedValue(new Error("stripe is down"));
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    const marked = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w?.data?.refundUnattributedAt);
    const instant = marked.data.refundUnattributedAt as Date;
    const appended = db.order_events.create.mock.calls
      .map((c: any) => c[0].data)
      .filter((e: any) => e.kind === "refund_unattributed");

    expect(appended.map((e: any) => e.orderId).sort()).toEqual(["o1", "o2"]);
    for (const event of appended) {
      expect(event.actorType).toBe("system");
      // The writer prefixes the key with the kind and the order, so the whole stored key is asserted
      // rather than the discriminator alone: a key that lost either half would still match a `toContain`.
      expect(event.idempotencyKey).toBe(
        `refund_unattributed:${event.orderId}:unattributed:pi_1:${event.orderId}:${instant.toISOString()}`,
      );
      // The stored instant is the mark's, so a replay answers the moment the column records rather
      // than the moment the append ran after the commit.
      expect(event.at).toBe(instant);
    }
  });

  it("keeps the other orders' events when one append throws, and the mark holds on both", async () => {
    // The per-order try/catch exists so one order's failed append cannot keep the others out of the
    // log, and so a throwing append cannot take the mark down with it. Nobody had driven either half.
    charges.retrieve.mockRejectedValue(new Error("stripe is down"));
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 400 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    const creating = db.order_events.create.getMockImplementation();
    // Recorded as they succeed rather than read off `mock.calls`: a call that throws is still a call,
    // so the calls list cannot tell an appended row from an attempted one.
    const appendedFor: string[] = [];
    db.order_events.create.mockImplementation(async (args: any) => {
      if (args?.data?.orderId === "o1") throw new Error("the log is down for this order");
      if (args?.data?.kind === "refund_unattributed") appendedFor.push(args.data.orderId);
      return args?.data ?? {};
    });
    try {
      await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });
    } finally {
      db.order_events.create.mockImplementation(creating);
    }

    expect(appendedFor).toEqual(["o2"]);
    // The mark landed for every order on the payment, including the one whose event did not.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", isDeleted: false },
      data: { refundUnattributedAt: expect.any(Date), updatedAt: expect.any(Date) },
    });

    // And the catch said so. This is the half nothing read: the try/catch is right, the sentence
    // names the order, the fact and the consequence, and no case asserted that it was emitted -
    // so deleting the report left every suite green while a failed append became invisible again.
    // `logger.error` is the channel the code chose, so it is the channel the case reads.
    const reported = (logger.error as jest.Mock).mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(reported).toContain("order o1 carries the unattributed mark but its refund_unattributed event could not be appended");
    expect(reported).toContain("the column holds and the order log is short of it");
    // The cause is carried through, not replaced by a sentence about it: an operator needs the
    // error the append actually threw, not only that it threw.
    expect(reported).toContain("the log is down for this order");
    // And not for the order that worked. A report naming every order on the payment would say the
    // log is short where it is not, which is the same defect with its sign flipped.
    expect(reported).not.toContain("order o2 carries the unattributed mark");
  });

  it("does not mark a payment unattributed when its money is already recorded", async () => {
    // A replayed event, or a refund this platform issued and recorded before the
    // webhook arrived. Nothing to write, and no unattributed mark: marking here
    // would put every case on the payment on hold over money already on the books.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250, refundedMinor: 1000 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: { orderId: "o1" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
    expect(writes.some((w: any) => w.data.refundedMinor !== undefined)).toBe(false);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("still records a goods-only refund on a shipped order, and does not call it the whole charge", async () => {
    // The delivery was charged and has not come back, so this is a partial refund of that order even
    // though it is the whole of the goods. The figure still has to be recorded - the defect the fix
    // above is about is a refund with nowhere to land - so this case fails if the moved test above
    // starts dropping money it used to record.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250, shippingFeeMinor: 5000 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: { orderId: "o1" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // Each arm writes the figure its own way - one adds the movement, one raises to a total - so the
    // question this asks is the one that matters: the goods figure reached the row, and no write took
    // the row past what the buyer actually got back.
    const figures = writes
      .map((w: any) => w.data?.refundedMinor)
      .filter((v: any) => v !== undefined)
      .map((v: any) => (typeof v === "number" ? v : Number(v?.increment ?? 0)));
    expect(Math.max(...figures)).toBe(250_00);
    expect(Math.max(...figures)).toBeLessThan(300_00);
  });

  it("keeps a shipped order's delivery on that order instead of spilling it onto another one", async () => {
    // The defect, in the shape that measures it. One payment covers a shipped order and a second one,
    // and a refund covers the shipped order's whole charge - its goods plus its delivery - named to
    // it. Measured on the base: with the order's room at its goods total alone, the delivery share
    // has nowhere to land on the order it belongs to, so the plan spills it onto the OTHER order and
    // writes 50.00 of this order's refund onto a shop that has nothing to do with it. The money is
    // placed, which is why no mark fires and why the cases that watched the mark saw nothing; the
    // defect is that it is placed on the wrong order.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, shippingFeeMinor: 5000 },
      { ...order, id: "o2", total: 400, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 30000, status: "succeeded", metadata: { orderId: "o1" } }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 30000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    // Nothing of this order's refund is written against the other order...
    expect(writes.filter((w: any) => w.where?.id === "o2")).toEqual([]);
    // ...and the shipped order's own column takes the goods figure alone, because the delivery was
    // never the shop's money and every seller-side reader prices from that column.
    const figures = writes
      .filter((w: any) => w.where?.id === "o1")
      .map((w: any) => w.data?.refundedMinor)
      .filter((v: any) => v !== undefined)
      .map((v: any) => (typeof v === "number" ? v : Number(v?.increment ?? 0)));
    expect(Math.max(...figures)).toBe(250_00);
  });

  it("does not mark the orders refunded when the charge reads refunded in full and its only refund failed", async () => {
    // The shape no case had: a charge whose figure says refunded in full, with a failed
    // refund as the only thing behind that figure. Every case on this path before this one
    // put a pending refund there, or a succeeded one, so a predicate that answered "settled"
    // for failed was never contradicted - the assertion was right and the fixture was absent.
    // The charge still counts the refund in amount_refunded, because it counted it when
    // the refund was created - the same window the pending case above is about. The list
    // now says it failed, so the money never reached the buyer. Read as "not in flight"
    // that status promoted the orders to refunded, stopped every watcher, and left the
    // buyer's money with the platform while nobody was looking at the payment.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "failed", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data?.refundStatus === "refunded")).toBe(false);
    const orderWrite = writes.find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("pending");
    // Nothing is recorded as refunded: it is what a case decision caps itself at.
    expect(orderWrite.data.refundedMinor).toBeUndefined();
    // The note says what happened and what happens next. It does not send anyone to
    // confirm the refund at the provider, which is advice for a refund on its way, and it
    // does not say the retries are spent either: the sweep re-issues this row's refund and
    // overwrites the note with the provider's last words on every failed attempt, so a
    // sentence about what to do once they are spent would be advice for a state this
    // handler cannot see.
    expect(String(orderWrite.data.refundNote)).toMatch(/did not go through at the provider/i);
    expect(String(orderWrite.data.refundNote)).toMatch(/refund sweep retries it/i);
    expect(String(orderWrite.data.refundNote)).not.toMatch(/confirm it at the payment provider/i);
    expect(String(orderWrite.data.refundNote)).not.toMatch(/another way to pay/i);
    // The buyer is not told their money is back, because it is not.
    const buyerNotices = db.notifications.create.mock.calls.filter(
      (c: any) => c[0].data.title === "Your payment was refunded",
    );
    expect(buyerNotices).toHaveLength(0);
    // And the admin is told the step that works rather than one that cannot.
    const adminMessage = db.notifications.create.mock.calls
      .map((c: any) => String(c[0].data.message ?? ""))
      .join(" ");
    expect(adminMessage).toMatch(/did not go through at the provider/i);
    expect(adminMessage).toMatch(/sweep retries a cancelled order/i);
    expect(adminMessage).not.toMatch(/keeps checking until the provider settles it/i);
    expect(adminMessage).not.toMatch(/another way to pay/i);
  });

  it("still marks the orders refunded when a failed refund sits beside a full success", async () => {
    // The control for the case above, and the reason the gate reads money rather than
    // statuses: a charge can carry a failed refund for ever and still have every unit of
    // its money returned by a later refund. A status test would block it for the rest of
    // its life, which is the false positive reconciliation-sweep.spec.ts:228 exists to
    // prevent in the queue.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: {
        data: [
          { id: "re_bad", amount: 25000, status: "failed", metadata: {} },
          { id: "re_ok", amount: 25000, status: "succeeded", metadata: {} },
        ],
        has_more: false,
      },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data?.refundStatus === "refunded")).toBe(true);
  });

  it("parks a paid order on the manual state, with the failed sentence and no confirm-it tail", async () => {
    // The other half of the same branch. A cancelled order is watched by the
    // reconciliation job and gets the retry sentence; a paid one is not, so nothing will
    // pick this refund up again and a person has to settle it. Neither gets the generic
    // "confirm it at the payment provider" tail: there is nothing at the provider to
    // confirm on a refund that did not go through.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Paid" }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 25000, status: "failed", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const orderWrite = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus);
    expect(orderWrite.data.refundStatus).toBe("manual");
    expect(String(orderWrite.data.refundNote)).toMatch(
      /Nothing retries a refund on an order that was not cancelled/i,
    );
    expect(String(orderWrite.data.refundNote)).not.toMatch(/confirm it at the payment provider/i);
    expect(String(orderWrite.data.refundNote)).not.toMatch(/refund sweep retries it/i);
  });

  it("does not count a failed or canceled refund as money returned", async () => {
    // Stripe leaves these out of amount_refunded; counting them here would place
    // money the buyer never got.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: {
        data: [
          { id: "re_ok", amount: 1000, status: "succeeded", metadata: {} },
          { id: "re_bad", amount: 5000, status: "failed", metadata: {} },
          { id: "re_gone", amount: 4000, status: "canceled", metadata: {} },
        ],
        has_more: false,
      },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.map((d: any) => d.refundedMinor)).toEqual([1000]);
  });

  it("does not count a pending refund as money returned, so a case keeps its cap", async () => {
    // The money is on its way back and can still fail. Placing it raises the order's
    // refunded figure - the figure a case decides its cap against - on money the
    // buyer does not have yet.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: {
        data: [
          { id: "re_ok", amount: 1000, status: "succeeded", metadata: {} },
          { id: "re_wait", amount: 4000, status: "pending", metadata: {} },
        ],
        has_more: false,
      },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.map((d: any) => d.refundedMinor)).toEqual([1000]);
  });

  it("shows the same figures for a pending refund as for a failed one", async () => {
    // The pair that says the rule is "settled", not "not failed": the two statuses
    // are different in the provider and identical here, because neither is money the
    // buyer has.
    const figuresFor = async (status: string) => {
      db.orders.updateMany.mockClear();
      db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
      charges.retrieve.mockResolvedValue({
        id: "ch_1",
        refunds: {
          data: [
            { id: "re_ok", amount: 1000, status: "succeeded", metadata: {} },
            { id: "re_other", amount: 4000, status, metadata: {} },
          ],
          has_more: false,
        },
      });
      await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });
      return db.orders.updateMany.mock.calls.map((c: any) => c[0].data.refundedMinor);
    };

    expect(await figuresFor("pending")).toEqual([1000]);
    expect(await figuresFor("failed")).toEqual([1000]);
  });

  it("reads every page of a refund list rather than the first ten", async () => {
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }], has_more: true },
    });
    refundsApi.list.mockResolvedValue({
      data: [{ id: "re_2", amount: 500, status: "succeeded", metadata: {} }],
      has_more: false,
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1500, currency: "egp" });

    expect(refundsApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ charge: "ch_1", starting_after: "re_1" }),
      expect.any(Object),
    );
    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.map((d: any) => d.refundedMinor)).toEqual([1500]);
  });

  it("reads the list from Stripe when the payload carries an empty one but money moved", async () => {
    // A payload can carry refunds.data as an empty array while amount_refunded says
    // money moved: that is a list that was not expanded, not a list that accounts
    // for nothing. Trusting it would leave the money unplaced and hold the payment
    // for no reason.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 5000, status: "succeeded", metadata: { orderId: "o1" } }], has_more: false },
    });
    await run({
      id: "ch_1",
      payment_intent: "pi_1",
      amount_refunded: 5000,
      currency: "egp",
      refunds: { data: [], has_more: false },
    });

    expect(charges.retrieve).toHaveBeenCalledWith(
      "ch_1",
      expect.objectContaining({ expand: ["refunds"] }),
      expect.any(Object),
    );
    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.map((w: any) => w.data.refundedMinor).filter((v: any) => typeof v === "number")).toEqual([5000]);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
  });

  it("logs the drift with everything needed to act on it", async () => {
    // The charge says 10.00 moved, the order records 20.00: a warning that names
    // the charge, both figures, the difference, the order carrying it and the
    // payment, and holds nothing.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250, refundedMinor: 2000 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: { orderId: "o1" } }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).toContain("Refund drift on charge ch_1");
    expect(logged).toContain("amount_refunded 1000");
    expect(logged).toContain("the orders record 2000");
    expect(logged).toContain("difference of 1000");
    expect(logged).toContain("o1=2000");
    expect(logged).toContain("payment pi_1");
    expect(db.orders.updateMany.mock.calls.some((c: any) => c[0].data.refundUnattributedAt)).toBe(false);
  });

  it("does not lower an order that recorded a refund while the charge was being read", async () => {
    // The handler reads the orders, then waits on Stripe for the refund list. A
    // case decision records 50.00 on the same order during that round trip.
    // Writing the plan's absolute target would take the order's figure down to
    // 20.00 and re-open its cap by 30.00, so money already refunded becomes
    // payable again. The write is guarded on the value the plan was built from,
    // so it matches nothing, the plan is rebuilt from the fresh read, and the
    // order keeps the 50.00 it recorded.
    let stored = 0;
    db.orders.findMany.mockImplementation(async () => [
      { ...order, id: "o1", total: 8000, refundedMinor: stored },
    ]);
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args.data?.refundedMinor === undefined) return { count: 1 };
      const where = args.where ?? {};
      const guarded = carriesAFigureGuard(where);
      if (guarded && figureGuardOf(where) !== stored) return { count: 0 };
      stored = args.data.refundedMinor;
      return { count: 1 };
    });
    // The concurrent write lands while the handler is waiting for Stripe.
    charges.retrieve.mockImplementation(async () => {
      stored = 5000;
      return {
        id: "ch_1",
        refunds: { data: [{ id: "re_1", amount: 2000, status: "succeeded", metadata: {} }], has_more: false },
      };
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 2000, currency: "egp" });

    // Never lowered: the 50.00 the case decision recorded stands, whatever this
    // event then manages to place on top of it.
    expect(stored).toBeGreaterThanOrEqual(5000);
    // Every write of the figure is guarded on the value it was planned from, so a
    // write that arrives after another writer can only miss, never overwrite.
    const unguarded = db.orders.updateMany.mock.calls.some(
      (c: any) =>
        typeof c[0].data?.refundedMinor === "number" && !carriesAFigureGuard(c[0].where),
    );
    expect(unguarded).toBe(false);
    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).toContain("Refund drift on charge ch_1");
  });

  it("rebuilds the whole allocation after a guard misses", async () => {
    // A competing write on o2 must survive the abort, but this transaction's
    // earlier write on o1 must not. The rebuilt plan must still place the rest.
    const store: Record<string, number> = { o1: 0, o2: 0 };
    db.orders.findMany.mockImplementation(async () => [
      { ...order, id: "o1", total: 60, refundedMinor: store.o1 },
      { ...order, id: "o2", total: 40, refundedMinor: store.o2, shop: { sellerId: "seller-2" } },
    ]);
    const before = db.$transaction;
    // The version store is part of what this transaction writes, so the rollback restores it too.
    // Without that, the aborted attempt's version move survives, and the retry's append computes a
    // number the store has already passed - it then refuses to commit a duplicate seq and takes the
    // rebuilt allocation with it. A mock that cannot undo makes the retry case measure its own
    // leftovers rather than the product.
    const raw = db.$runCommandRaw;
    db.$transaction = jest.fn(async (fn: any) => {
      const firstOrderBefore = store.o1;
      const versionsBefore = new Map(raw.versions);
      try {
        return await fn(transactionView(db));
      } catch (error) {
        store.o1 = firstOrderBefore;
        raw.versions.clear();
        for (const [id, version] of versionsBefore) raw.versions.set(id, version);
        throw error;
      }
    });
    let refundWrites = 0;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args.data?.refundedMinor === undefined) return { count: 1 };
      refundWrites += 1;
      if (refundWrites === 2) {
        // The other writer recorded the same 20.00 this plan wanted, first.
        store.o2 = 2000;
        return { count: 0 };
      }
      store[args.where.id] = args.data.refundedMinor;
      return { count: 1 };
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }], has_more: false },
    });

    try {
      await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });
    } finally {
      db.$transaction = before;
    }

    expect(store.o1 + store.o2).toBe(5000);
    expect(store.o2).toBeGreaterThanOrEqual(2000);
    // Exactly one rebuild, and every write of the figure is guarded.
    //
    // Counted by what each read ASKS FOR rather than by how many there were: the plan read selects
    // the whole row and the unattributed mark's read selects `{ id: true }` alone, so a bare count
    // stops meaning "exactly one rebuild" the moment the branch reads once more. A second
    // rebuild-shaped read reds this; the mark's read does not.
    //
    // The mark's read is named by its select, so if it ever selects more than `id` this assertion
    // reports three plan reads. That is the assertion working, not a bug: it is saying it can no
    // longer tell the reads apart.
    const markReads = db.orders.findMany.mock.calls.filter((c: any) => {
      const select = c[0]?.select;
      return !!select && Object.keys(select).length === 1 && select.id === true;
    });
    const planReads = db.orders.findMany.mock.calls.filter((c: any) => !markReads.includes(c));
    expect(markReads).toHaveLength(1);
    expect(planReads).toHaveLength(2);
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => typeof w.data?.refundedMinor === "number");
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(
      writes.every((w: any) => carriesAFigureGuard(w.where)),
    ).toBe(true);
  });

  it("reports the money it planned and never wrote when both attempts conflict", async () => {
    // The order keeps changing under the handler, so both writes miss. The warning
    // a person reconciles against must be the 20.00 the plan wanted to add, not the
    // rebuilt plan's own unallocated remainder, which is 0 because the pool fitted.
    const store: Record<string, number> = { o1: 0 };
    db.orders.findMany.mockImplementation(async () => [
      { ...order, id: "o1", total: 8000, refundedMinor: store.o1 },
    ]);
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args.data?.refundedMinor === undefined) return { count: 1 };
      // Another writer keeps recording money on the order between attempts.
      store.o1 = 500;
      return { count: 0 };
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 2000, status: "succeeded", metadata: {} }], has_more: false },
    });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 2000, currency: "egp" });

    expect(store.o1).toBe(500);
    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    // The plan placed 15.00 the second time (the charge's 20.00 less the 5.00 now
    // on record), and none of it landed.
    expect(logged).toContain("1500 minor units the plan wanted to add were not written");
    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(true);
  });

  it("places a refund that names an order missing from the payment", async () => {
    // The production shape: two live orders worth 200.00 between them, a 100.00
    // refund that names an order which is not on this payment any more, and
    // amount_refunded equal to that one refund, as Stripe reports it. The money
    // has no named order to land on, so the plan spreads it across the live ones
    // and nothing is left unplaced - and the log must not claim the list failed
    // to load.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100, refundedMinor: 0 },
      { ...order, id: "o2", total: 100, refundedMinor: 0, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: {
        data: [{ id: "re_1", amount: 10000, status: "succeeded", metadata: { orderId: "o-gone" } }],
        has_more: false,
      },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 10000, currency: "egp" });

    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).not.toContain("could not be read");
    expect(logged).not.toContain("could not be placed on any live order");
    expect(logged).toContain("recorded across order o1, o2");
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => typeof w.data?.refundedMinor === "number");
    expect(writes.map((w: any) => w.data.refundedMinor)).toEqual([5000, 5000]);
  });

  it("names both figures when the refund list is ahead of the charge", async () => {
    // The list is Stripe's own refund objects, so it is the record of money that
    // moved: the write follows the list even when the charge's figure is behind,
    // which a refund landing between the event and the list read produces. The log
    // names both figures and says which one is behind, and the test pins the
    // amount actually written so the sentence cannot drift from the behaviour.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 200, refundedMinor: 0 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: {
        data: [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }],
        has_more: false,
      },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 10000, currency: "egp" });

    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).toContain("reports 10000 minor units refunded but its refund list accounts for 25000");
    expect(logged).toContain("15000 more");
    expect(logged).toContain("the write follows the list and the charge's figure is the one that is behind");
    expect(logged).toContain("the next event carries the higher figure");
    // The behaviour the sentence describes: the order records the list's money,
    // 200.00, on a charge whose own figure says 100.00 moved.
    const written = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => typeof w.data?.refundedMinor === "number");
    // The figure, then the status: 200.00 is this order's own total, so the list has
    // refunded it in full and the row has to say so - the same figure is written
    // again under a guard that keeps the status write from lowering it.
    expect(written.map((w: any) => w.data.refundedMinor)).toEqual([20000, 20000]);
    expect(written[1].data.refundStatus).toBe("refunded");
    // And the remainder the orders could not take is still named as the third
    // case, not as a list that could not be read.
    expect(logged).toContain("could not be placed on any live order");
    expect(logged).not.toContain("its refund list could not be read");
  });

  it("marks both orders when a refund fits nowhere", async () => {
    // Two orders each already recording its own total, and an unnamed 50.00 on a
    // payment that was worth 300.00. No order has room for it, so it must not look
    // placed: both orders are marked and the unplaced money is said out loud.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100, refundedMinor: 10000 },
      { ...order, id: "o2", total: 200, refundedMinor: 20000, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(true);
    expect(writes.some((w: any) => w.data.refundedMinor !== undefined)).toBe(false);
    // Both orders record their own total, so the record is 300.00 against a charge
    // of 50.00: the money was not added because the record is ahead, which is a
    // different thing from money no order had room for, and says so.
    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).toContain("the orders already record 30000 against a charge that says 5000 moved");
    expect(logged).toContain("The record is ahead of the charge, not short");
    expect(logged).not.toContain("no order had room for it");
    const message = db.notifications.create.mock.calls.map((c: any) => c[0].data.message).join(" ");
    expect(message).toContain("already record more than that");
    expect(message).not.toContain("could not be placed on any order");
  });

  it("does not mark a replayed unnamed refund whose money is already recorded", async () => {
    // The order records exactly what the charge says moved: nothing to write and
    // nothing to hold, even though the plan can no longer place the pool.
    //
    // The settled marker is what makes this a replay rather than a reservation, and
    // the row has to carry it: the webhook records the marker on the same guarded
    // write as the figure (orders.ts:2528), so a refund it recorded always leaves
    // one. A row carrying the figure with no marker is one of two shapes, and they are
    // not the same question: a case decision's reservation (a marker of 0, money
    // committed and not moved) is held rather than priced as covered
    // (refund-allocation.ts:274-287), while a row written before the column existed is
    // read by its status, which is the rule its own writer uses (settledMinorOf,
    // order-refund-record.ts). Both are pinned in webhook-refund-settled-marker.spec.ts
    // under "a row that carries the record but not the marker".
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, refundedMinor: 20000, refundSettledMinor: 20000 },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 20000, status: "succeeded", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 20000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(false);
    expect(writes.some((w: any) => w.data.refundedMinor !== undefined)).toBe(false);
  });

  it("marks the payment when the list accounts for less than the charge says moved", async () => {
    // A page that did not arrive: the plan places 100.00 of the 200.00 Stripe says
    // moved. The orders record less than the charge, so it is marked rather than
    // left looking complete.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 400 }]);
    refundsApi.list.mockResolvedValue({
      data: [{ id: "re_1", amount: 10000, status: "succeeded", metadata: {} }],
      has_more: false,
    });
    charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: true } });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 20000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(true);
  });

  it("marks the orders when the list is empty but the charge says money moved", async () => {
    // A list that read fine and names nothing while the charge reports a refund:
    // there is money with no refund object behind it, so it is marked for a person
    // rather than left looking recorded.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    // The allocation arm appends its `refund_committed` event in the same transaction, and the append's
    // own projection write lands on the same delegate: the arm's writes are what these cases are
    // about, so the fold's write is excluded here and asserted by the fold's own cases.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((w: any) => !w?.data?.stateProjection);
    expect(writes.some((w: any) => w.data.refundUnattributedAt)).toBe(true);
  });

  it("says so when the refund list accounts for less than the charge says moved", async () => {
    // A page that did not arrive, or a refund object the expand skipped: the plan
    // is built from less than Stripe says moved, and the difference must not pass
    // as a complete allocation.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }], has_more: false },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 2000, currency: "egp" });

    const logged = (logger as any).warning.mock.calls.map((c: any[]) => String(c[0])).join(" ");
    expect(logged).toContain("only accounts for 1000");
  });

  it("writes nothing when the same refund is delivered again", async () => {
    // The plan is a function of the full refund list plus what is recorded, so a
    // replayed event finds nothing to add: no write, no second notice.
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 250, refundedMinor: 1000 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 1000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "egp" });

    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0].data);
    expect(writes.some((data: any) => data.refundedMinor !== undefined)).toBe(false);
  });

  it("tells the seller and an admin", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
  });

  it("tells the buyer their money went back", async () => {
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    const buyer = notices.find((n: any) => n.receiverId === "u1");
    expect(buyer).toBeTruthy();
    expect(buyer.title).toBe("Your payment was refunded");
    expect(buyer.message).toContain("250.00");
    expect(buyer.redirect_link).toBe("/order/o1");
  });

  it("never prints a figure it could not read in the buyer's notice", async () => {
    // The order's total is what the notice is priced from, and `orderTotalMinor` answers NaN
    // for a total it cannot price. `(NaN / 100).toFixed(2)` is the string "NaN", so the notice
    // read "We refunded NaN EGP for order o1" - a sentence about money that names no money.
    // The assertion is on the rendered message rather than on the helper, because a helper
    // that still answers NaN is only harmless once nothing prints it.
    db.orders.findMany.mockResolvedValue([{ ...order, total: null }]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    // An unpriceable total must not put a figure into a buyer notice. Today it cannot:
    // `settledInFull` compares the charge's refunded figure against the sum of the order
    // totals, which is NaN for such a total, so the guard stays false and no notice is sent
    // at all. This case is the instrument on that, not a test of a fix: a later edit that
    // changes how `settledInFull` compares - reading the charge's figure alone, or defaulting
    // the sum to 0 - would make `(NaN / 100).toFixed(2)`, the string "NaN", reach the message,
    // and this case is what reds then.
    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    const buyer = notices.find((n: any) => n.receiverId === "u1");
    expect(buyer).toBeUndefined();
    const printed = notices.map((n: any) => String(n.message)).join(" ");
    expect(printed).not.toContain("NaN");
  });

  it("tells each buyer the amount of their own order, not the whole charge", async () => {
    // One payment, two shops' orders, 100.00 and 150.00, fully refunded with 250.00.
    // Each buyer's own order is what went back to them; the charge's figure is both
    // orders' money, and naming one order with the other's amount is worse than
    // saying nothing.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100, userId: "u1" },
      { ...order, id: "o2", total: 150, userId: "u2", shop: { sellerId: "seller-2" } },
    ]);
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    const toU1 = notices.filter((n: any) => n.receiverId === "u1");
    const toU2 = notices.filter((n: any) => n.receiverId === "u2");
    expect(toU1).toHaveLength(1);
    expect(toU2).toHaveLength(1);
    expect(toU1[0].message).toContain("100.00");
    expect(toU1[0].message).not.toContain("250.00");
    expect(toU1[0].redirect_link).toBe("/order/o1");
    expect(toU2[0].message).toContain("150.00");
    expect(toU2[0].message).not.toContain("250.00");
    expect(toU2[0].redirect_link).toBe("/order/o2");
  });

  it("does not repeat the notice for a second event on a charge already recorded", async () => {
    // The order is already refundStatus "refunded", so this event changes
    // nothing; a notice reading "0 order(s) are marked refunded" would look
    // like a refund nobody acted on.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("never overwrites a disputed order's state", async () => {
    // A dispute is settled by its own events. The write leaves such an order
    // alone entirely now: the amount is not raised under an open dispute either,
    // because that would state something about an outcome it has not had yet.
    db.orders.findUnique.mockResolvedValue({ refundStatus: "disputed", refundedMinor: 1000 });

    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 25000, currency: "egp" });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("flags a refund it cannot attribute instead of dropping it", async () => {
    db.orders.findMany.mockResolvedValue([]);
    await run({ id: "ch_1", payment_intent: "pi_nobody", amount_refunded: 25000, currency: "egp" });

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "needs-reconciliation", "EX", 86400);
  });

  it("flags a charge with no payment intent", async () => {
    await run({ id: "ch_1", payment_intent: null, amount_refunded: 25000, currency: "egp" });

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "needs-reconciliation", "EX", 86400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  // The allocation arm at orders.ts:3362 raises the committed figure, and the order's log has to
  // say so in the same transaction. One case, and it is the one that is proven: a second case
  // driving an allocation that adds no figure stayed green with the append moved onto that arm,
  // which means it never reached the append at all - a case that passes without exercising the arm
  // is worse than no case, so it is not here.
  it("appends refund_committed with the figure the allocation arm wrote", async () => {
    db.orders.findMany.mockResolvedValue([{ ...order, id: "o1", total: 100 }]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 4000, status: "succeeded", metadata: {} }] },
    });
    db.order_events.create.mockClear();
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 4000, currency: "egp" });

    const appended = db.order_events.create.mock.calls
      .map((c: any) => c[0]?.data)
      .filter((d: any) => d?.kind === "refund_committed");
    expect(appended).toHaveLength(1);
    expect(appended[0].orderId).toBe("o1");
    expect(appended[0].data?.amountMinor).toBe(4000);
  });

  it("does not call a multi-shop payment refunded when only one order's worth came back", async () => {
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 100 },
      { ...order, id: "o2", total: 150, shop: { sellerId: "seller-2" } },
    ]);
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", amount: 10000, status: "succeeded", metadata: {} }] },
    });
    await run({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 10000, currency: "egp" });

    // The allocation arm's own writes: the append's projection write lands on the same delegate in
    // the same transaction, and it is not one of the figures this case is about.
    const writes = db.orders.updateMany.mock.calls
      .map((c: any) => c[0].data)
      .filter((data: any) => !data?.stateProjection);
    expect(writes.every((data: any) => data.refundStatus === undefined)).toBe(true);
    // 100.00 across a 100 + 150 payment: 40.00 on the first order, 60.00 on the
    // second, and neither is marked refunded.
    expect(writes.map((data: any) => data.refundedMinor)).toEqual([4000, 6000]);
  });
});

// A declined attempt and a canceled intent are not the same thing. Canceled is
// final, so the orders behind it are closed and their stock goes back now.
// Declined is not: the same intent can be paid on a retry, so the failure is
// recorded and the lifecycle sweep keeps ownership of closing the order.
describe("payment_intent.payment_failed and payment_intent.canceled", () => {
  const intent = {
    id: "pi_1",
    metadata: { sessionId: "sess-1", userId: "u1" },
    last_payment_error: { code: "card_declined", message: "Your card was declined." },
    cancellation_reason: "abandoned",
  };

  // The session is what says which intent is current: the orders keep the
  // original one stamped until the succeeded handler writes the paying one. A
  // test that expects a cancellation to close orders has to store the intent on
  // the session, the way create-payment-intent does.
  const sessionStores = (paymentIntentId: string | null) =>
    cache.get.mockResolvedValue(
      paymentIntentId ? JSON.stringify({ paymentIntentId }) : null,
    );

  it("records a declined payment on the orders still waiting", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 2 });
    const { res } = await run(intent, "payment_intent.payment_failed");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { sessionId: "sess-1", status: "pending_payment", isDeleted: false },
      data: {
        lastPaymentError: "card_declined: Your card was declined.",
        paymentFailureCount: { increment: 1 },
           },
    });
    // Nothing is cancelled and no stock is released: the intent can be paid.
    const data = JSON.stringify(db.orders.updateMany.mock.calls.map((c: any) => c[0].data));
    expect(data).not.toContain("Cancelled");
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
  });

  it("cancels the orders of a canceled intent and gives their stock back", async () => {
    sessionStores("pi_1");
    db.orders.findMany.mockResolvedValue([
      { id: "o1", items: [{ productId: "p1", quantity: 2 }] },
      { id: "o2", items: [{ productId: "p2", quantity: 1 }] },
    ]);
    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    const closeCall = db.orders.updateMany.mock.calls.find(
      (c: any) => c[0]?.data?.status === "Cancelled",
    );
    // The shared arms travel with this door: the row it read carries no refund
    // decision, so the close asks for exactly that rather than closing on id and
    // status alone.
    expect(closeCall[0].where.id).toBe("o1");
    expect(closeCall[0].where.status).toBe("pending_payment");
    // The arm is written out here rather than built from the helper, because an
    // assertion that calls the code it checks cannot fail: it passes whatever the
    // helper says, including a shape this door must not carry. The third arm is the
    // cancel cut's own change - a Paid order whose last refund attempt wrote "failed"
    // is cancellable again - and it is spelled as a literal for the same reason the
    // other two are.
    expect(closeCall[0].where.AND).toContainEqual({
      OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }, { refundStatus: "failed" }],
    });
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "sess-1",
      items: [
        { productId: "p1", quantity: 2 },
        { productId: "p2", quantity: 1 },
      ],
      reason: expect.stringContaining("canceled"),
    });
  });

  // The door's refusal, driven through the where rather than asserted from its shape: a
  // pending order that already carries a refund decision does not match the close, so it is
  // left where it is. The fake answers the way Mongo does - a row carrying a refund decision
  // fails an arm that asks for none - so removing the arm from the door makes this case close
  // the row and reds.
  //
  // The stock, though, comes back (row 1461). The close is refused because the status write
  // would sit beside a refund decision; the hold is not the status's to keep, and nothing else
  // releases it - the abandonment sweep only closes orders still waiting for payment, so a row
  // this door declines to close holds its units for ever and a seller's stock disappears with
  // nothing saying why. The release is session-scoped and idempotent, so the sweep's later
  // release of the same session finds nothing to give back.
  it("leaves a pending order that carries a refund decision open, and gives its stock back", async () => {
    sessionStores("pi_1");
    const row = {
      id: "o1",
      items: [{ productId: "p1", quantity: 2 }],
      deliveryStatus: "Ordered",
      refundStatus: "pending",
    };
    db.orders.findMany.mockResolvedValue([row]);
    db.orders.updateMany.mockImplementation(async (args: any) => {
      const arms = (args?.where?.AND ?? []) as any[];
      const requiresNoRefund = arms.some(
        (arm) =>
          arm?.OR?.some((o: any) => o?.refundStatus === null) &&
          arm?.OR?.some((o: any) => o?.refundStatus?.isSet === false),
      );
      if (requiresNoRefund && row.refundStatus) return { count: 0 };
      return { count: 1 };
    });

    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    const closed = db.orders.updateMany.mock.calls.some(
      (c: any) => c[0]?.data?.status === "Cancelled" && c[0]?.where?.id === "o1",
    );
    expect(closed).toBe(true);
    // The claim asked and lost: the arm that asks for no refund decision matched nothing, so the
    // row kept its status. The count is what says so, not the presence of the call.
    const claim = db.orders.updateMany.mock.calls.findIndex(
      (c: any) => c[0]?.data?.status === "Cancelled" && c[0]?.where?.id === "o1",
    );
    expect(await db.orders.updateMany.mock.results[claim].value).toEqual({ count: 0 });
    // And its stock is released anyway, because the session is dead and the hold is not the
    // status's to keep.
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "sess-1",
      items: [{ productId: "p1", quantity: 2 }],
      reason: expect.stringContaining("canceled"),
    });
  });

  it("releases nothing when a repeated delivery finds the orders already closed", async () => {
    sessionStores("pi_1");
    // A redelivery asks the same question the first delivery did, and the answer is the empty set:
    // the query filters on `status: "pending_payment"`, so an order the first delivery closed is not
    // in it. The first release already gave the session's hold back.
    db.orders.findMany.mockResolvedValue([]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run(intent, "payment_intent.canceled");

    expect(releaseReservation).not.toHaveBeenCalled();
  });

  // A session can hold a replacement: when its intent can no longer be paid,
  // create-payment-intent mints a new one keyed on the intent it replaces. The
  // orders keep the original intent stamped, so an event for the superseded one
  // must not close orders the live intent is about to charge.
  it("leaves the orders open when a newer intent has replaced the canceled one", async () => {
    sessionStores("pi_2");
    db.orders.findMany.mockResolvedValue([{ id: "o1", items: [{ productId: "p1", quantity: 2 }] }]);

    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("on payment pi_2"));
    // Acknowledged and marked done: a redelivery of a superseded cancellation
    // has nothing to redo either.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
  });

  // The sweep abandons orders whose session window ran out, so an event that
  // arrives after the session is gone strands nothing by doing nothing.
  it("closes nothing when the session is no longer stored", async () => {
    sessionStores(null);
    db.orders.findMany.mockResolvedValue([{ id: "o1", items: [{ productId: "p1", quantity: 2 }] }]);

    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("no longer stored"));
  });

  // A read that failed says nothing about which intent is current. Acked as
  // "the session is gone", it marked the event processed, so Stripe stopped
  // retrying and the session's orders stayed open holding their stock until the
  // lifecycle sweep found them hours later - while the log said the session was
  // no longer stored when it was there.
  it("does not acknowledge the event when the session cannot be read", async () => {
    cache.get.mockRejectedValue(new Error("redis is down"));
    db.orders.findMany.mockResolvedValue([{ id: "o1", items: [{ productId: "p1", quantity: 2 }] }]);

    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(500);
    // The claim is handed back, or Stripe's retry inside the minute would be
    // answered as a duplicate of an event that was never handled.
    expect(cache.del).toHaveBeenCalledWith("stripe-event:evt_r1");
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_r1", "processed", "EX", 86400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("redis is down"));
  });

  // A stored session that cannot be parsed is the same answer as a failed read:
  // nothing here knows which intent is current, so the event must not be acked.
  it("retries when the stored session cannot be parsed", async () => {
    cache.get.mockResolvedValue("not json");

    const { res } = await run(intent, "payment_intent.canceled");

    expect(res.status).toHaveBeenCalledWith(500);
    expect(cache.del).toHaveBeenCalledWith("stripe-event:evt_r1");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

// A duplicate charge used to end as one admin notice and a 24h key that nothing
// re-read. It is now also queued where the reconciliation sweep can find it and
// re-check the money at Stripe.
describe("payment_intent.succeeded, a second charge for a session", () => {
  it("queues the duplicate payment for the reconciliation sweep", async () => {
    // The any-order branch reads the session's orders directly; the pre-split read
    // finds nothing to complete.
    db.orders.findMany.mockImplementation(async (args: any) =>
      args?.where?.sessionId && !args.where.status
        ? [{ id: "o1", paymentIntentId: "pi_other", status: "Paid", refundStatus: null }]
        : [],
    );

    const { res } = await run(
      { id: "pi_2", metadata: { sessionId: "sess-1", userId: "u1" }, amount: 25000 },
      "payment_intent.succeeded",
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_r1", "needs-reconciliation", "EX", 86400);
    expect(cache.hset).toHaveBeenCalledWith("stripe-reconciliation:pending", "evt_r1", expect.any(String));
    const queued = JSON.parse(cache.hset.mock.calls[0][2]);
    expect(queued).toMatchObject({ eventId: "evt_r1", intentId: "pi_2", sessionId: "sess-1", amountMinor: 25000 });
    expect(queued.kind).toContain("second paid intent");
  });
});
