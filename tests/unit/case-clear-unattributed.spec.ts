// The way out of an unattributed refund. The webhook marks every order on a
// payment it cannot place, which puts every case on them on hold; an admin who
// settles it in Stripe clears the mark here, and the amount has to go with it or
// the next decision pays the whole total again.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  // payment_drifts is declared here rather than defaulted to an empty object on purpose: a member
  // this double does not have is a TypeError, and a member that answers undefined is a route that
  // takes its "no drift on this payment" arm. Either is loud; silently gaining the member is what
  // this double must not do, because a suite that proves the mock proves nothing.
  const tx = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    payment_drifts: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The order's own log: the attribution appends its settlement in this same transaction.
    order_events: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // The write on these fixtures lands on 1: the row they carry has no stateVersion, so the
    // writer reads it as a row with no version and computes 1 - and the pipeline's own answer for
    // such a row is 1. Answering 2 told it the row had moved past the number it computed, which is
    // the shape the guard refuses.
    $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    payment_drifts: { findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
// The ledger writer is observed, not stubbed out: everything else in the module stays
// real, because this route reads heldMinorForShop and reservedRefundHoldMinorForShop
// from it.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], refusals: [], dropped: null })),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  // One `info` for every logger this module builds, so a case can read the line that reports how
  // many sibling stamps went with a clear. Nothing here asserts on the other levels.
  const info = jest.fn();
  return { createLogger: () => ({ info, error: jest.fn(), debug: jest.fn() }), __info: info };
});

import prisma from "@packages/libs/prisma";
// The line the route logs after the commit, reachable because the mock above hands every logger the
// same `info`. Read through the module rather than imported by name: the name is the mock's, not the
// real module's.
const logInfo: jest.Mock = (require("@packages/libs/logs/structured-logger") as any).__info;
import { clearUnattributedRefund } from "../../apps/order-service/src/controllers/order";
import { syncSellerLedgerInTransaction } from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  reversalEntryFor,
  walletBalanceOf,
  type OrderForLedger,
} from "@packages/utils/seller-ledger";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const tx = db.__tx;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (body: Record<string, any>) => {
  const res = makeRes();
  // Two arguments, because that is the handler's shape: it answers through res and
  // never calls next. A third argument here compiled only because ts-jest runs with
  // diagnostics off, which is the same hole that let a spec in another lane ship green
  // and red.
  await clearUnattributedRefund(
    { params: { id: "case-1" }, body, user: { id: "admin-1" } } as any,
    res
  );
  return res;
};

const marked = {
  id: "order-1",
  total: 80,
  refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
};

describe("a clear that adds nothing", () => {
  it("unmarks the order on a fully refunded order instead of refusing the amount", async () => {
    // The admin is only saying none of this refund belonged to the order. The order
    // is already refunded in full, and "there is nothing left to refund" is an
    // answer to a question they did not ask.
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 80_00 });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 80_00,
      refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
    });

    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 0, refundedMinor: 80_00 });
    // the mark is cleared and the event recorded, but nothing is added to the total
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "order-1" }),
      data: expect.objectContaining({ refundUnattributedAt: null }),
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "refund_attributed", amountMinor: 0 }),
    });
  });
});

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  db.orders.findUnique.mockResolvedValue({ ...marked });
  // the read inside the transaction is the authoritative one
  tx.orders.findUnique.mockResolvedValue({
    refundedMinor: null,
    refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
  });
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("recording what the order still owes, on the same clear", () => {
  it("leaves the answer and the write exactly as they were when no figure is sent", async () => {
    // The compatibility half, asserted rather than described: a caller that has never sent this
    // field gets the response it always got and an update with no figure on it.
    const res = await run({ amountMinor: 0 });

    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 0, refundedMinor: 0 });
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data).toEqual(expect.objectContaining({ refundUnattributedAt: null }));
    expect(data).not.toHaveProperty("refundOwedMinor");
  });

  it("records the figure in metadata as the set direction, so a reader can tell a set from a clear", async () => {
    // The clear route writes { from: <figure>, to: null } and this one writes the other
    // direction, and from #1742 onward that pair is the only thing that tells the two apart in
    // the log: the amount field is not a discriminator, because a record can legitimately write
    // amountMinor: 0 while recording a figure ("Use 0 if none of it did"). A reader querying
    // who changed what an order owes depends on this half, and until this case existed a later
    // edit could drop the spread with every test still green.
    tx.case_events.create.mockResolvedValue({ id: "evt-meta" });

    await run({ amountMinor: 0, refundOwedMinor: 30_00 });

    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: { refundOwedMinor: { from: null, to: 30_00 } },
      }),
    });
  });

  it("rolls the clear back when the commitment's log entry matches no row", async () => {
    // The safety property of the append: a cap the fold cannot see is money nobody is told the shop
    // owes. `recordOrderEventOnly` answers `count: 0, seq: null` when its version move on the order
    // matched no row - the row moving under this transaction - and that is the one arm this route
    // must refuse rather than commit the figure alone. `count: 0` WITH a seq is the other arm and is
    // a redelivery, which appends nothing on purpose.
    //
    // Targeted by shape rather than by call order: the write that misses here is the append's
    // version move, which is the only `orders.updateMany` in this transaction carrying a
    // `stateProjection`. Counting calls was the first attempt and it reddened the clear's own
    // earlier write instead, which the route answers 409 rather than 500.
    tx.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.stateProjection === undefined ? { count: 1 } : { count: 0 }
    );

    const res = await run({ amountMinor: 10_00, refundOwedMinor: 20_00 });

    // Refused, and refused as a failure an admin can read: the handler answers 500 and says nothing
    // was saved. Then the two writes that follow the append are checked directly, because a 500 is
    // also what a throw from anywhere later in this transaction produces.
    expect(res.status).toHaveBeenCalledWith(500);
    expect(tx.payment_drifts.updateMany).not.toHaveBeenCalled();
    expect(
      tx.order_events.create.mock.calls.map((c: any[]) => c[0]?.data?.kind)
    ).not.toContain("refund_attributed");
  });

  it("commits the person's cap to the log as a movement the fold can read back", async () => {
    // The cap used to be a column and nothing else, so a surface reading the order's fold reported
    // no obligation on a row that carries one. The fold adds each `refund_committed` to a running
    // figure that already stands at the row's pre-clear settled total, and the clear raises that
    // total by its own amount in the same write. So the movement that leaves
    // `committedMinor - refundedMinor` equal to the figure the person typed is the cap PLUS this
    // clear's amount: the cap alone leaves the clear's own movement uncovered, and a total
    // overshoots by the pre-clear figure.
    // The three figures are deliberately all different: with `refundedBefore === amountMinor` a
    // total and a movement price the same and this case cannot tell them apart - which is how the
    // first version of it passed the wrong value.
    const refundedBefore = 30_00;
    const amountMinor = 10_00;
    const owedMinor = 20_00;
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: refundedBefore });
    // The write re-reads the row inside its transaction, so the pre-clear total has to be there too:
    // with the transaction client answering undefined the route priced the total at this clear's own
    // amount, and a total and a movement then cost the same.
    tx.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: refundedBefore });

    await run({ amountMinor, refundOwedMinor: owedMinor });

    const committed = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_committed");
    expect(committed).toHaveLength(1);
    expect(committed[0].data.amountMinor).toBe(owedMinor + amountMinor);
    // The invariant the row exists for, in the numbers this route wrote: the fold's commitment
    // (the pre-clear total plus this movement) less the settled total after the clear is the figure
    // the person recorded, not a figure off by the money that had already gone back.
    expect(refundedBefore + committed[0].data.amountMinor - (refundedBefore + amountMinor)).toBe(owedMinor);
  });

  it("writes the figure in the same operation that clears the mark", async () => {
    tx.case_events.create.mockResolvedValue({ id: "evt-3" });
    const res = await run({ amountMinor: 20_00, refundOwedMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      cleared: true,
      amountMinor: 20_00,
      refundedMinor: 20_00,
    });
    // One write: the row cannot end up cleared with no amount, or priced with the mark still on it.
    const clear = tx.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundUnattributedAt === null,
    );
    expect(clear[0].data).toEqual(
      expect.objectContaining({
        refundUnattributedAt: null,
        refundOwedMinor: 30_00,
        // The base lands in the same write, from the marker the transaction read.
        refundSettledBaseMinor: 0,
      }),
    );
    // The case's own timeline has to say what was recorded, or a clear that added nothing reads as
    // "0.00 EGP" on the case that carries the figure. The figure is printed the one way admin prints
    // money, so a reader compares it with the order page without translating the format.
    const note = tx.case_events.create.mock.calls[0][0].data.note;
    expect(note).toContain("30.00 EGP");
    expect(note).toContain("still owes");
  });

  it("moves the money and leaves the refund status alone, because no word is true for this row", async () => {
    // The attribution records money that moved on an order whose case may still be open, in an amount
    // that may be part of the total - and every word in the vocabulary claims something else:
    // `refunded` says the whole order came back, `pending` says a refund is still coming,
    // `manual_settled` says a person paid (and row 2617 is why that word is spent: two closes write
    // it while paying nobody). A false summary in the column other readers treat as authoritative is
    // worse than an absent one, because the absent one is visible.
    //
    // So this pins the deliberate gap rather than a fix. What the status should mean is the split
    // row's question - todo-01MA4HWS47SR3H21KKQGWS5DH8 - and this case does not settle it.
    tx.case_events.create.mockResolvedValue({ id: "evt-status" });
    const res = await run({ amountMinor: 20_00 });
    expect(res.status).toHaveBeenCalledWith(200);

    const clear = tx.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundUnattributedAt === null,
    );
    expect(clear).toBeTruthy();
    expect(clear[0].data).not.toHaveProperty("refundStatus");
  });

  it("does not print a zero as a figure when the clear attributes nothing", async () => {
    // "0.00 EGP of it is added" is the sentence this note was extended to stop printing on a clear
    // that recorded a figure, because a zero in a timeline reads as a fact about the money. A clear
    // that attributes nothing says what it did instead.
    const res = await run({ amountMinor: 0, refundOwedMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const note = tx.case_events.create.mock.calls[0][0].data.note;
    // Not the settled sentence with a zero in front of it: "0.00 EGP of it is added" is the shape
    // that reads as a fact about the money.
    expect(note).not.toContain("EGP of it is added");
    expect(note).toContain("cleared");
    expect(note).toContain("30.00 EGP");
  });

  it("reads the base inside the transaction, not from the row the route read first", async () => {
    // The two reads disagree on purpose. The route reads the order before the transaction; a
    // settlement can land between that read and this write, and a base taken from the earlier one
    // prices the cap against an obligation older than the figure it records (row 1300). So the
    // fixture answers 500 to the route's read and 800 inside the transaction, and the base written
    // is 800. Swapping the two - `order.refundSettledMinor` for `fresh.refundSettledMinor` - leaves
    // every other case green because they all agree, and reds this one.
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 0, refundSettledMinor: 500 });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: null,
      refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
      refundSettledMinor: 800,
    });

    await run({ amountMinor: 0, refundOwedMinor: 10_00 });

    const clear = tx.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundUnattributedAt === null,
    );
    expect(clear[0].data.refundSettledBaseMinor).toBe(800);
  });

  it("pins the figure the bound was priced from, so a decision that moves it refuses the clear", async () => {
    // The bound is computed from the route's read; the write commits later. A decision that lands
    // in between moves refundedMinor, and a cap recorded after that is priced against a remainder
    // that is no longer there. So the clear matches the figure it was priced from.
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 60_00 });
    await run({ amountMinor: 0, refundOwedMinor: 10_00 });

    const clear = tx.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundUnattributedAt === null,
    );
    expect(clear[0].where).toEqual(expect.objectContaining({ id: "order-1", refundedMinor: 60_00 }));

    // When the clear adds money the row is at the figure the add left, which is the same one the
    // promotion pins: the amount this clear moved is included.
    jest.clearAllMocks();
    db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
    db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 0 });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: null,
      refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
    });
    tx.orders.updateMany.mockResolvedValue({ count: 1 });
    tx.case_events.create.mockResolvedValue({ id: "evt-9" });
    await run({ amountMinor: 20_00, refundOwedMinor: 10_00 });
    const clearWithMoney = tx.orders.updateMany.mock.calls.find(
      (call: any[]) => call[0]?.data?.refundUnattributedAt === null,
    );
    expect(clearWithMoney[0].where).toEqual(expect.objectContaining({ refundedMinor: 20_00 }));
  });

  it("refuses a figure it cannot accept, and clears nothing", async () => {
    for (const refundOwedMinor of [0, -1, "abc", 12.5, 80_01]) {
      jest.clearAllMocks();
      db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
      db.orders.findUnique.mockResolvedValue({ ...marked, refundedMinor: 0 });
      tx.orders.findUnique.mockResolvedValue({
        refundedMinor: null,
        refundUnattributedAt: new Date("2026-12-01T10:00:00Z"),
      });
      tx.orders.updateMany.mockResolvedValue({ count: 1 });

      const res = await run({ amountMinor: 0, refundOwedMinor });

      expect(res.status).toHaveBeenCalledWith(400);
      // Nothing cleared: no write, no event. A refusal that half-applied would leave the row in a
      // state neither the caller nor the queue can name.
      expect(tx.orders.updateMany).not.toHaveBeenCalled();
      expect(tx.case_events.create).not.toHaveBeenCalled();
    }
  });
});

describe("an order whose total cannot be priced", () => {
  it("refuses the figure, because there is no bound to check it against", async () => {
    // The bound is `total - refunded - amount`, and with an unpriceable total it is NaN: every
    // `owedMinor > NaN` is false, so the cap this route exists for would pass any figure through and
    // clear the mark. The route refuses before the comparison instead, and writes nothing - a
    // half-applied refusal would leave the row in a state neither the caller nor the queue can name.
    db.orders.findUnique.mockResolvedValue({ ...marked, total: Number.POSITIVE_INFINITY, refundedMinor: 0 });

    const res = await run({ amountMinor: 0, refundOwedMinor: 500 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });
});

describe("the shop's side of a clear", () => {
  it("writes the seller's debit inside the same transaction, keyed by the event it just wrote", async () => {
    // Row 1789: this route paid the buyer back and wrote nothing on the seller's
    // ledger, so the order's entry never carried the debit and a hand payout could be
    // priced off an order whose refund the shop was never charged for.
    tx.case_events.create.mockResolvedValue({ id: "evt-1" });
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledTimes(1);
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledWith(
      "order-1",
      tx,
      { refundSettled: true, refundEventId: "case-clear:evt-1" }
    );
  });

  it("does not write a debit for a clear that adds nothing", async () => {
    // Zero means none of the refund belonged to this order: no money moved on this
    // order, so there is nothing for the shop to give back.
    tx.case_events.create.mockResolvedValue({ id: "evt-2" });
    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(syncSellerLedgerInTransaction).not.toHaveBeenCalled();
  });
});

describe("what the debit does to the wallet", () => {
  // A PARTIAL clear, because a full one cannot prove the flag is load-bearing: a full
  // clear promotes the status to "refunded" by itself, so the reversal would be written
  // with or without `refundSettled`. The partial is the population this commit exists
  // for - the status stays manual_pending, and only the flag's view opens the gate.
  const day = 24 * 60 * 60 * 1000;
  const delivered = new Date(Date.now() - 30 * day);
  const order: OrderForLedger = {
    id: "order-1",
    shopId: "shop-1",
    status: "Paid",
    isDeleted: false,
    paymentMethod: "Card",
    total: 500,
    platformFeeMinor: 5000,
    // 400.00 of the 500.00 has gone back, and the row is still manual_pending: the
    // provider answered by hand and the status was never promoted.
    refundedMinor: 400_00,
    refundStatus: "manual_pending",
    refundUnattributedAt: null,
    // Stated because the ledger row type requires it. Nothing has settled on this row in the
    // reading these cases make - the field was absent before, which the fold priced the same.
    refundSettledMinor: null,
    fundsHeldBy: "platform",
    deliveryStatus: "Delivered",
    deliveredAt: delivered,
    deliveryConfirmedAt: null,
    cashRemittedAt: null,
  };
  const creditedNet = 45_000; // 500.00 taken, 50.00 kept by the platform
  // What the writer reads the order with when the caller says the money settled
  // (settledViewOf): the same object with the status its refund earned.
  const view = { ...order, refundStatus: "refunded" };
  const reversal = reversalEntryFor(view, creditedNet, {
    reversalSeq: 1,
    refundEventId: "case-clear:evt-1",
  }) as any;
  const earning = {
    entryType: "earning",
    direction: "credit",
    amountMinor: creditedNet,
    availableAt: delivered,
    orderId: order.id,
  };
  const rows = [{ ...reversal, orderId: order.id }, earning];
  const now = new Date();

  it("writes the debit only because the caller says the money settled", () => {
    // The gate is the status (seller-ledger.ts:308), not the marker: on the row as it
    // stands the reversal is null, and that is the partial clear a bare sync would leave
    // unwritten.
    expect(reversalEntryFor(order, creditedNet, { reversalSeq: 1 })).toBeNull();
    expect(reversal).not.toBeNull();
    // The share the seller gives back: what the ledger credited, less what the
    // unrefunded part of the order still earns them (100.00 kept, 90.00 net).
    expect(reversal.direction).toBe("debit");
    expect(reversal.amountMinor).toBe(36_000);
    // Keyed by the case_events row, so a second clear on this order writes its own
    // reversal instead of colliding with this one.
    expect(reversal.idempotencyKey).toContain("case-clear:evt-1");
  });

  it("leaves the seller's available figure where the hold had already put it", () => {
    // Before the debit lands the share is held out of available by the reservation hold
    // (reservedRefundHoldMinorForShop), which is why nothing was withdrawable meanwhile.
    // The reversal row replaces that hold with a real debit: the same figure, on the
    // books this time.
    const held = walletBalanceOf([earning], {
      now,
      heldMinor: 0,
      pendingRequestMinor: 0,
      refundReservedMinor: 36_000,
    });
    const debited = walletBalanceOf(rows, {
      now,
      heldMinor: 0,
      pendingRequestMinor: 0,
      refundReservedMinor: 0,
    });
    expect(held.reversedMinor).toBe(0);
    expect(debited.reversedMinor).toBe(36_000);
    expect(debited.availableMinor).toBe(held.availableMinor);
  });

  it("pays the seller money the buyer got back when the debit is not written", () => {
    // The state this commit ends, and the state a bare sync would leave for every
    // partial clear: no reversal row, and the books say the seller still holds the net
    // share of money the buyer has already been given back.
    const withoutTheDebit = walletBalanceOf([earning], {
      now,
      heldMinor: 0,
      pendingRequestMinor: 0,
      refundReservedMinor: 0,
    });
    expect(withoutTheDebit.reversedMinor).toBe(0);
    expect(withoutTheDebit.availableMinor).toBe(creditedNet);
  });
});

describe("clearing an unattributed refund", () => {
  it("records the attributed money in the order's own log, in the same transaction", async () => {
    // The buyer's page folds the order's log for its money line, and this route attributed the money
    // on the case's stream alone: the page read the refund as pending over money that had gone back
    // and a person had attributed. The event carries the attributed amount, the case it was
    // attributed to, and the marker this write raises.
    await run({ amountMinor: 30_00 });

    const settled = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0].data).toMatchObject({
      amountMinor: 30_00,
      caseId: "case-1",
      // Null because this drift row names no refund - the shape every row stamped before the column
      // existed has. The cases below carry the id when the row names one, and the log then says the
      // same thing the movement does.
      refundKey: null,
    });
    // The case's own identity for this attribution, so it cannot collide with a decision's, a
    // settle's, a sweep's or a provider path's event.
    expect(settled[0].idempotencyKey).toContain("case-attributed:case-1:3000");
  });

  it("reads full from the marker, not from the committed figure", async () => {
    // The row a reservation leaves behind: 100.00 committed, no marker, and a 200.00 attribution on
    // a 300.00 order. The add brings the committed figure to the order's total, while the marker this
    // write raises lands at 200.00 - so `full` from the committed figure would say the order was
    // refunded in full and `full` from the marker says part of the money has not been recorded as
    // settled. The marker is the answer, because the marker is what a hand payout is priced from.
    //
    // The double is stateful on purpose: a static `findUnique` would hand the re-read the pre-write
    // row, and the assertion would then be about the mock rather than about the row this write
    // leaves. Here the write's own increment lands in `state`, and the re-read answers what it left.
    const state: Record<string, any> = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date(),
    };
    db.orders.findUnique.mockResolvedValue({ ...state });
    tx.orders.findUnique.mockImplementation(async () => ({ ...state }));
    tx.orders.updateMany.mockImplementation(async ({ data }: any) => {
      for (const [key, value] of Object.entries(data ?? {})) {
        if (value && typeof value === "object" && "increment" in (value as any)) {
          state[key] = Number(state[key] ?? 0) + Number((value as any).increment);
        } else if (value !== undefined) {
          state[key] = value;
        }
      }
      return { count: 1 };
    });

    await run({ amountMinor: 200_00 });

    const settled = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0].data.amountMinor).toBe(200_00);
    // The row the write left: the committed figure at the total, the marker below it.
    expect(state.refundedMinor).toBe(300_00);
    expect(state.refundSettledMinor).toBe(200_00);
    expect(settled[0].data.full).toBe(false);
  });

  it("reads full from the row the write left, on a marker that crosses the order's total", async () => {
    // The crossing row, and the only shape that tells the two reads apart: 200.00 already in the
    // marker, 100.00 committed, a 200.00 attribution on a 300.00 order. The marker write takes it to
    // 400.00, above the total, because money that moved can exceed what the order was worth - the
    // edge the body states. `full` is true from that row and false from the row as the route read it
    // before the write, so the case pins which read the word comes from.
    const state: Record<string, any> = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 200_00,
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date(),
    };
    db.orders.findUnique.mockResolvedValue({ ...state });
    tx.orders.findUnique.mockImplementation(async () => ({ ...state }));
    tx.orders.updateMany.mockImplementation(async ({ data }: any) => {
      for (const [key, value] of Object.entries(data ?? {})) {
        if (value && typeof value === "object" && "increment" in (value as any)) {
          state[key] = Number(state[key] ?? 0) + Number((value as any).increment);
        } else if (value !== undefined) {
          state[key] = value;
        }
      }
      return { count: 1 };
    });

    await run({ amountMinor: 200_00 });

    expect(state.refundSettledMinor).toBe(400_00);
    const settled = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0].data.full).toBe(true);
  });

  it("refuses to count a payment the marker already counts", async () => {
    // The identity bound, and the shape the amount cannot see: the marker already counts this
    // payment's refund, so attributing it again would put the same money in the marker twice. The
    // figures agree with each other afterwards and no pricing layer can tell - only the identity can.
    // The identity is the money: the payment and the cumulative provider figure, which a retry
    // restates and a second refund moves.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 200_00,
      // The episode, on its own list: a drift key is not a refund id and the failure arm must
      // never try to match one, so it lives where only the refusal reads it.
      refundAttributedDriftKeys: ["drift:pi_1:20000"],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(JSON.stringify(res.json.mock.calls)).toContain("already counted in this order's settled refunds");
    // The half that makes a stale key worse than one refusal: the route answers before any write, so
    // `clearedAt` is never set - the payment stays drifted and every case on it is refused until a
    // person edits the database. The release is what removes the key; the refusal never does.
    expect(tx.payment_drifts.updateMany).not.toHaveBeenCalled();
    // Nothing moved: no marker write, no event.
    expect(tx.order_events.create).not.toHaveBeenCalled();
    expect(tx.orders.updateMany.mock.calls.map((c: any[]) => c[0].data?.refundSettledMinor).filter(Boolean)).toHaveLength(0);
  });

  it("admits the clear once the release has taken the drift key off the order", async () => {
    // The payoff of the release: the row the lowering writer left carries no episode key, so the
    // guard has nothing to refuse and the clear that used to answer `already_counted` goes through -
    // the figure is recorded, the episode is recorded again, and the payment stops being drifted.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
      refundAttributedDriftKeys: [],
    };
    // Set here rather than inherited: this case has to pass on its own, not only after the ones
    // above it have primed the doubles.
    db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMinor !== undefined);
    expect(markerWrite.data.refundSettledMinor).toEqual({ increment: 100_00 });
    // The episode is recorded on the clear that counted it, so the next restatement of the same
    // cumulative is still refused - the guard is not weakened by the release, it is emptied.
    expect(markerWrite.data.refundAttributedDriftKeys).toEqual({ push: ["drift:pi_1:20000"] });
    // And the payment stops being drifted in the same transaction.
    expect(tx.payment_drifts.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ paymentIntentId: "pi_1" }),
      data: expect.objectContaining({ clearedAt: expect.any(Date) }),
    });
  });

  it("records the payment's identity on the marker with the figure it counts", async () => {
    // The other half: the identity rides the write, so the next attempt at the same payment meets it.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });

    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });
    const res = await run({ amountMinor: 100_00 });
    expect(res.status).toHaveBeenCalledWith(200);

    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMinor);
    // The money is recorded as a movement with no provider id, because this drift row names no
    // refunds - the shape every row stamped before the column existed has. The failure arm then
    // releases it by the amount the failure itself carries, which is the fallback the cases below
    // narrow: a row that names one refund gives the movement that name instead.
    expect(markerWrite.data.refundSettledMovements).toEqual({
      push: [
        {
          refundId: null,
          amountMinor: 100_00,
          landedMinor: 100_00,
          paymentIntentId: "pi_1",
          // The episode rides the movement that counted it, so the release can drop the identity
          // with the money instead of leaving it refusing the same episode for ever.
          driftKey: "drift:pi_1:20000",
        },
      ],
    });
    // And the drift key is nowhere among the provider refund ids: a derived string there is a name
    // the failure arm cannot match and a reader would take for a refund this marker counted.
    expect(markerWrite.data.refundSettledIds).toBeUndefined();
    expect(markerWrite.data.refundAttributedDriftKeys).toEqual({ push: ["drift:pi_1:20000"] });
  });

  it("records the provider's own name for the refund it attributes", async () => {
    // The identity this route could not record before the drift row carried it. The movement used to
    // be an amount and nothing else, and an amount is what a failure of the wrong refund takes off and
    // what a second refund of the same figure cannot be told apart from. The payment row names one
    // refund, so the clear records that one.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({
      clearedAt: null,
      providerMinor: 20000,
      recordedMinor: 0,
      refundIds: ["re_1"],
    });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMinor);
    const movement = markerWrite.data.refundSettledMovements.push[0];
    expect(movement.refundId).toBe("re_1");
    // The drift key still goes to its own list, and the provider id is still not in the settled ids:
    // this route counts an episode, and the id rides the movement that names the money.
    expect(markerWrite.data.refundSettledIds).toBeUndefined();
    // The order's own log says the same thing the movement does. It wrote a null here whatever the
    // row named, under a comment claiming the route never names a refund - so the log and the marker
    // disagreed about which refund an attribution was, and the next reader was told the identity did
    // not exist on this path.
    // The log and the movement name the SAME refund. They are two records of one attribution, and a
    // case that asserts each in isolation is how they came to disagree: the movement carried the id
    // while the event wrote a null under a comment saying this route never names a refund.
    const settledEvent = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settledEvent).toHaveLength(1);
    expect(settledEvent[0].data.refundKey).toBe(movement.refundId);
  });

  it("leaves the movement id-less when the payment row names two refunds it cannot tell apart", async () => {
    // Two refunds of the same amount on one payment are ordinary, and the drift row names both. A clear
    // that picked one would name a refund nobody chose, so it records an amount as it always did and
    // the failure arm falls back to the payment and the amount - refusing when that is ambiguous rather
    // than taking the best-looking entry.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({
      clearedAt: null,
      providerMinor: 20000,
      recordedMinor: 0,
      refundIds: ["re_1", "re_2"],
    });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMinor);
    const movement = markerWrite.data.refundSettledMovements.push[0];
    expect(movement.refundId).toBeNull();
    // And the log names none either, for the same reason and by the same comparison: two refunds are
    // not one identity, so neither record picks one.
    const settledEvent = tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settledEvent[0].data.refundKey).toBe(movement.refundId);
  });

  it("names the second refund on a payment whose first one this order already counts", async () => {
    // The second clear on one payment. The row names both refunds and this order already counts the
    // first, so the one left is the refund this clear is answering - recording it again would give two
    // movements one name, and a failure of that refund would release the wrong one.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 200_00,
      refundSettledMinor: 100_00,
      refundSettledIds: ["re_1"],
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 100_00, landedMinor: 100_00, paymentIntentId: "pi_1" },
      ],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({
      clearedAt: null,
      providerMinor: 20000,
      recordedMinor: 0,
      refundIds: ["re_1", "re_2"],
    });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMovements);
    expect(markerWrite.data.refundSettledMovements.push[0].refundId).toBe("re_2");
  });

  it("refuses a retry when the episode was attributed before this column existed", async () => {
    // The row the deploy actually has. Before `refundAttributedDriftKeys` existed the drift key rode
    // `refundSettledIds`, so an order attributed on an earlier build holds its episode there and in
    // nothing else; the new list on that row is empty. A restated drift re-marks the orders and
    // clears the drift row's own clearedAt in the same transaction, so the episode looks new - and a
    // guard that read only the new list would find nothing and count the same money again.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 200_00,
      // The old home, and the only one this row has.
      refundSettledIds: ["drift:pi_1:20000"],
      refundAttributedDriftKeys: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T11:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.order_events.create).not.toHaveBeenCalled();
    expect(tx.orders.updateMany.mock.calls.map((c: any[]) => c[0]?.data?.refundSettledMinor).filter(Boolean)).toHaveLength(0);
  });

  it("refuses a retry of the same drift even after the drift row was restated", async () => {
    // The shape the guard exists for, and the one `clearedAt` cannot cover: a restated drift event
    // re-marks the order and clears the drift row's own clearance in the same transaction, so the
    // episode looks new - the order carries the mark again and the row carries no clearedAt. Only
    // the key this order already recorded tells this from a second refund.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 200_00,
      refundAttributedDriftKeys: ["drift:pi_1:20000"],
      refundStatus: "manual_pending",
      // Re-marked by the restated event.
      refundUnattributedAt: new Date("2026-12-10T11:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    // Restated: the clearance is gone and the cumulative is the same, because a retry restates it.
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.order_events.create).not.toHaveBeenCalled();
    expect(tx.orders.updateMany.mock.calls.map((c: any[]) => c[0]?.data?.refundSettledMinor).filter(Boolean)).toHaveLength(0);
  });

  it("accepts a second, different drift on the same payment", async () => {
    // The other half of the same guard: a genuinely new refund moves the cumulative, so the key
    // differs and the episode is a new one. Without this the guard would be a refusal of every
    // second attribution rather than of the retry.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 100_00,
      refundAttributedDriftKeys: ["drift:pi_1:10000"],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T11:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    tx.orders.findUnique.mockResolvedValue({ ...row });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const markerWrite = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => args?.data?.refundSettledMinor);
    expect(markerWrite.data.refundAttributedDriftKeys).toEqual({ push: ["drift:pi_1:20000"] });
  });

  it("claims the figure the marker write left, not the figure a later read shows", async () => {
    // The rule #1938 paid for, on this route: the append's claim names what the write left. The
    // builder knows that figure; a re-read answers what the row holds at that moment, and another
    // writer can move the marker between the write and the read - the write's guard pins
    // `refundedMinor`, not the marker, so that interleaving is not excluded. Here the re-read is made
    // to answer a different figure, and the claim must still name the builder's.
    const row = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...row });
    // Driven by the stored marker rather than by a queue of return values: every read before the
    // write answers 0.00, the marker write itself moves the stored figure to 250.00 - standing in for
    // another writer landing between the write and the re-read - and the re-read then answers that.
    // A queue would have had to grow by one when this cut added a read inside the transaction, and
    // would go on matching only today's read count; this does not care how many reads precede the
    // write, only what they answer.
    let storedMarkerMinor = 0;
    tx.orders.findUnique.mockImplementation(async () => ({ ...row, refundSettledMinor: storedMarkerMinor }));
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.refundSettledMinor) storedMarkerMinor = 250_00;
      return { count: 1 };
    });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });

    await run({ amountMinor: 200_00 });

    const claim = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0].where)
      .filter((where: any) => where && "refundSettledMinor" in where)
      .pop();
    // 0.00 carried plus the 200.00 this write moved: the figure the write left, not the 250.00 the
    // re-read shows.
    expect(claim.refundSettledMinor).toBe(200_00);
  });

  it("refuses from the read inside the transaction, not the route's outer one", async () => {
    // Two concurrent clears both pass the route's read. The refusal has to come from the episode list
    // read inside the transaction, so the outer row here carries none and the transaction row does -
    // a check that reads the outer row would let the second clear through and push the same money
    // twice.
    const outer = {
      id: "order-1",
      total: 300,
      refundedMinor: 100_00,
      refundSettledMinor: 200_00,
      refundSettledIds: [],
      refundStatus: "manual_pending",
      refundUnattributedAt: new Date("2026-12-10T09:00:00.000Z"),
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue({ ...outer });
    tx.orders.findUnique.mockResolvedValue({ ...outer, refundAttributedDriftKeys: ["drift:pi_1:20000"] });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 20000, recordedMinor: 0 });

    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(JSON.stringify(res.json.mock.calls)).toContain("already counted in this order's settled refunds");
    expect(tx.order_events.create).not.toHaveBeenCalled();
  });

  it("clears the mark, adds the amount to the order and names the admin who did it", async () => {
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    // the amount is added by the one writer, guarded on what it read
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }],
        // The census write pins the settled marker to the figure its own read took; this fixture's
        // row carries none, so the pin is the unset pair.
        AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }],
      },
      data: { refundedMinor: 30_00, updatedAt: expect.any(Date)      },
    });
    // and the mark is cleared in the same transaction, never without the amount
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "order-1" }),
      data: { refundUnattributedAt: null, updatedAt: expect.any(Date)      },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        caseId: "case-1",
        actorType: "admin",
        actorId: "admin-1",
        kind: "refund_attributed",
        amountMinor: 30_00,
      }),
    });
  });

  it("adds to what the order already had refunded, so the cap does not jump back up", async () => {
    // 20.00 was already recorded on this order and the unattributed refund was
    // another 10.00. Assigning 10.00 over the 20.00 would leave the cap at 70.00
    // when only 30.00 had gone back, and the next full refund would pay the buyer
    // 20.00 more than the order was worth.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 20_00, AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }] },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "refund_attributed",
        amountMinor: 10_00,
        note: expect.stringContaining("now 30.00 EGP"),
      }),
    });
  });

  it("keeps the sum when a decision writes refundedMinor between the read and the write", async () => {
    // The window the review found: the admin reads 20.00, a case decision writes
    // 30.00, and an assigning write would put 30.00 back to 30.00 and lose the
    // 20.00. The guarded increment matches nothing on the stale value, so the
    // clear re-reads and adds to the fresh one instead.
    // the mark is read inside the transaction too, so the value moves on the
    // second attempt and not on the second call
    let phase = 0;
    tx.orders.findUnique.mockImplementation(async () => ({
      refundedMinor: phase === 0 ? 20_00 : 30_00,
      refundUnattributedAt: new Date(),
    }));
    tx.orders.updateMany.mockImplementation(async () => {
      const result = phase === 0 ? { count: 0 } : { count: 1 };
      phase = 1;
      return result;
    });

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    // the first attempt was guarded on the stale 20.00 and wrote nothing
    expect(tx.orders.updateMany.mock.calls[0][0].where).toEqual({ id: "order-1", refundedMinor: 20_00, AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }] });
    expect(tx.orders.updateMany.mock.calls[0][0].data.refundedMinor).toEqual({ increment: 10_00 });
    // the second is guarded on the fresh 30.00, and the total it reports is the sum
    expect(tx.orders.updateMany.mock.calls[1][0].where).toEqual({ id: "order-1", refundedMinor: 30_00, AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }] });
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 10_00, refundedMinor: 40_00 });
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: expect.stringContaining("now 40.00 EGP") }),
    });
  });

  it("retries when Mongo refuses the write as a conflict instead of failing the admin", async () => {
    // On a real replica set the guarded write matches inside the snapshot and the
    // conflict only shows up at commit, as P2034. That is the same race, so it has
    // to take the retry path, not escape as a 500 with Prisma's message.
    db.$transaction
      .mockRejectedValueOnce(Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" }))
      .mockImplementationOnce(async (fn: any) => fn(tx));

    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
  });

  it("answers a real failure with a plain sentence, not Prisma's message", async () => {
    db.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Invalid prisma.orders.updateMany() invocation at /app/src/orders.ts:12"), { code: "P2010" })
    );

    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "Could not clear the refund mark. Nothing was saved, so try again.",
    });
  });

  it("says the money is already recorded when the log already holds it", async () => {
    // The repeat an admin actually hits: the first clear recorded the money, and the second finds
    // the log's own dedupe answering with the seq of the event that did. The count is 0 in this
    // state and in the row-moved state alike, which is why the old arm told them the order had
    // changed - a reload that shows them the same true thing.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    // The writer's courtesy read: the event is already in the log.
    tx.order_events.findUnique.mockResolvedValue({ seq: 4 });

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message:
        "This refund is already counted in this order's settled refunds, so clearing it again would count the same money twice. Nothing was cleared.",
    });
    // The sentence for a row that moved must not be the one this state gets.
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain("This order changed while the refund was being recorded");
  });

  it("still says the order changed when the log refused the record and nothing was recorded", async () => {
    // The other half of the same count: no seq means no event holds this money, so the row moved
    // between this request's read and its write and reloading is the only thing that can succeed.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    tx.order_events.findUnique.mockResolvedValue(null);
    tx.orders.updateMany
      .mockResolvedValue({ count: 1 })
      .mockResolvedValueOnce({ count: 1 }) // the amount add
      .mockResolvedValueOnce({ count: 1 }) // the mark clear
      .mockResolvedValueOnce({ count: 1 }) // the marker the clear writes beside them
      .mockResolvedValueOnce({ count: 1 }) // the settled marker
      .mockResolvedValueOnce({ count: 0 }); // the claim the order-event append makes

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This order changed while the refund was being recorded. Nothing was written; reload and read it again.",
    });
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain("already counted in this order's settled refunds");
  });

  it("answers the clear as a conflict when the order row is gone before the mark can be cleared", async () => {
    // The clear's where is a bare id, so its count is the only thing that says the
    // mark actually came off. Here the amount add matches and the clear does not:
    // committing would put the amount on the books with the mark still on the
    // order, which is the queue state this endpoint exists to end, and the next
    // admin to clear it would count the same refund twice.
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});
    tx.orders.updateMany
      .mockResolvedValueOnce({ count: 1 }) // the amount add
      .mockResolvedValueOnce({ count: 0 }); // the mark clear

    const res = await run({ amountMinor: 30_00 });

    // the transaction is rolled back, so nothing is reported as cleared - and it is answered as a
    // conflict rather than a fault, because the row moved rather than the server failing: a 500
    // tells an admin to try again with the same figure, which cannot succeed
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      status: "error",
      message: "This order changed while the refund was being recorded. Nothing was written; reload and read it again.",
    });
    expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ cleared: true }));
    // And it is not logged as a fault: the conflict arm answers before `console.error`, so a moved
    // row leaves no error line behind. The response is what carries the reason now, which is why
    // the old assertion on the logged error's code and message is gone rather than retargeted - a
    // conflict that wrote a fault log would be the noise this arm exists to stop.
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("refuses the second of two concurrent clears, because the mark is read in the transaction", async () => {
    // Both requests pass the read outside the transaction. The second finds the
    // mark already cleared inside its own transaction, so it neither adds an
    // amount nor writes a second refund_attributed event.
    let reads = 0;
    tx.orders.findUnique.mockImplementation(async () => {
      reads += 1;
      // first clear: the mark is there, 20.00 recorded. Four reads belong to it - the route's own,
      // the precondition inside the transaction, the marker read the append's `full` needs, and the
      // in-transaction mark read this cut adds. The budget is written out rather than derived from
      // the code, so a fifth read reds here instead of quietly shifting which clear it belongs to.
      if (reads <= 4) return { refundedMinor: 20_00, refundUnattributedAt: new Date() };
      // second clear: the first one has cleared the mark and recorded 40.00
      return { refundedMinor: 40_00, refundUnattributedAt: null };
    });

    const first = await run({ amountMinor: 20_00 });
    const second = await run({ amountMinor: 20_00 });

    expect(first.status).toHaveBeenCalledWith(200);
    expect(second.status).toHaveBeenCalledWith(409);
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
    // the amount add, the mark clear, the settled marker, the claim the order-event append makes, and
    // the row update the refund_attributed append adds in this cut
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(5);
  });

  it("gives up rather than writing over a total that keeps moving", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 20_00, refundUnattributedAt: new Date() });
    tx.orders.updateMany.mockResolvedValue({ count: 0 });

    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.case_events.create).not.toHaveBeenCalled();
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(3);
  });

  it("adds on top of what a decision recorded earlier, in sequence", async () => {
    // A decision refunded 30.00 and wrote it; the clear then adds its 10.00 to that
    // 30.00 and the order stands at 40.00, not 10.00.
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 30_00, AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }] },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 10_00, refundedMinor: 40_00 });
  });

  it("accepts an amount that brings the order exactly to its total", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 70_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 10_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 70_00, AND: [{ OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] }] },
      data: { refundedMinor: { increment: 10_00 }, updatedAt: expect.any(Date)      },
    });
  });

  it("accepts zero, for a refund that belonged to another order on the payment", async () => {
    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 0, refundedMinor: 0 });
    // nothing is added to the order's total: the clear of the mark, and the row update the
    // refund_attributed append makes - no amount write, which is the claim this case is about.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "order-1" }),
      data: expect.objectContaining({ refundUnattributedAt: null }),
    });
  });

  it("refuses to clear the mark without an amount, so the order cannot be refunded twice", async () => {
    const res = await run({});

    expect(res.status).toHaveBeenCalledWith(400);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an amount that would take the order past its total, and says how much room is left", async () => {
    tx.orders.findUnique.mockResolvedValue({ refundedMinor: 70_00, refundUnattributedAt: new Date() });
    const res = await run({ amountMinor: 20_00 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("10.00 EGP left to refund") })
    );
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the order is not marked, rather than writing an amount nothing asked for", async () => {
    db.orders.findUnique.mockResolvedValue({ id: "order-1", total: 80 });
    const res = await run({ amountMinor: 30_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

// The hold reads the payment row, so a drift that lives only there has to be clearable through this
// route or the case it holds has no way out. The order column is null throughout this case: nothing
// on the order says anything is wrong, which is exactly the state the payment-level stamp creates.
describe("a drift that lives only on the payment", () => {
  it("clears the payment row and names it, with no mark on the order at all", async () => {
    const paymentOrder = { ...marked, paymentIntentId: "pi_drift_1", refundUnattributedAt: null };
    db.orders.findUnique.mockResolvedValue({ ...paymentOrder });
    db.payment_drifts.findUnique.mockResolvedValue({
      paymentIntentId: "pi_drift_1",
      clearedAt: null,
      providerMinor: 200_00,
      recordedMinor: 0,
    });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 0,
      refundUnattributedAt: null,
      refundSettledMinor: 0,
      refundStatus: "manual_pending",
    });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 200_00, recordedMinor: 0 });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });
    tx.orders.updateMany.mockResolvedValue({ count: 1 });
    tx.case_events.create.mockResolvedValue({});

    const res = await run({ amountMinor: 50_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    // The payment row is the thing cleared, and it is cleared by a person.
    expect(tx.payment_drifts.updateMany).toHaveBeenCalledWith({
      where: {
        paymentIntentId: "pi_drift_1",
        // The two-arm form: a drift the webhook stamped carries no clearedAt at all.
        OR: [{ clearedAt: null }, { clearedAt: { isSet: false } }],
      },
      data: expect.objectContaining({ clearedAt: expect.any(Date), clearedBy: "admin-1" }),
    });
    // The audit line names the payment and the two figures the webhook stamped, so a person
    // reading the case timeline can find the charge without querying for it.
    const event = tx.case_events.create.mock.calls
      .map(([args]: any[]) => args?.data)
      .find((data: any) => data?.kind === "refund_attributed");
    expect(event.note).toContain("pi_drift_1");
    expect(event.note).toContain("200.00 EGP");
    expect(event.note).toContain("0.00 EGP");
  });

  it("refuses when neither the order nor the payment is marked, so the route does not clear what is not there", async () => {
    const cleanOrder = { ...marked, paymentIntentId: "pi_clean_1", refundUnattributedAt: null };
    db.orders.findUnique.mockResolvedValue({ ...cleanOrder });
    db.payment_drifts.findUnique.mockResolvedValue(null);
    tx.payment_drifts.findUnique.mockResolvedValue(null);

    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.payment_drifts.updateMany).not.toHaveBeenCalled();
  });
});

// The stamp is a copy of the payment's fact (`packages/utils/payment-drift.ts`), and the queue hides
// the copies while the payment row speaks for them. Once the payment is cleared the row stops
// speaking, so a copy left standing is a payment that reads clear with two money routes still
// refusing on it: `case-decision.ts:1159` and the hand-payout route at `orders.ts:8727`.
describe("the copies of the payment's fact on its other orders", () => {
  const clearOnDriftedPayment = async (siblingCount: number) => {
    const paymentOrder = { ...marked, paymentIntentId: "pi_drift_1", refundUnattributedAt: null };
    db.orders.findUnique.mockResolvedValue({ ...paymentOrder });
    db.payment_drifts.findUnique.mockResolvedValue({
      paymentIntentId: "pi_drift_1",
      clearedAt: null,
      providerMinor: 200_00,
      recordedMinor: 0,
    });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 0,
      refundUnattributedAt: null,
      refundSettledMinor: 0,
      refundStatus: "manual_pending",
    });
    tx.payment_drifts.findUnique.mockResolvedValue({ clearedAt: null, providerMinor: 200_00, recordedMinor: 0 });
    tx.payment_drifts.updateMany.mockResolvedValue({ count: 1 });
    // The order's own mark first, then the copies on the payment. The count answers what the
    // fixture says the payment carries, which is the number the route reports.
    // Answered by the write's own `where` rather than by call order: this route writes the orders
    // model several times (the refunded figure, the mark, the settled marker), and a queue of return
    // values would make this case depend on that order instead of on the write it is about.
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      const where = args?.where ?? {};
      return { count: where.paymentIntentId && where.refundUnattributedAt ? siblingCount : 1 };
    });
    tx.case_events.create.mockResolvedValue({});
    return run({ amountMinor: 50_00 });
  };

  it("clears the copies on the payment, because the fact they copy has ended", async () => {
    const res = await clearOnDriftedPayment(3);

    expect(res.status).toHaveBeenCalledWith(200);
    // The second write on the orders model is the siblings, and its shape is the stamp writer's own
    // (`orders.ts:3841`) read backwards: the same payment, the same live-order filter, and only a
    // stamp that is actually there.
    // Selected by its own `where` rather than by position: the marker write lands after it.
    const siblings = tx.orders.updateMany.mock.calls
      .map(([args]: any[]) => args)
      .find((args: any) => args?.where?.paymentIntentId === "pi_drift_1");
    expect(siblings).toEqual({
      where: { paymentIntentId: "pi_drift_1", isDeleted: false, refundUnattributedAt: { not: null } },
      data: { refundUnattributedAt: null, updatedAt: expect.any(Date) },
    });
    // Only the flag goes: the figure the person recorded stays on the order they named, and a copy of
    // it on a sibling would be the same money counted on several orders.
    expect(siblings.data).not.toHaveProperty("refundedMinor");
    expect(siblings.data).not.toHaveProperty("refundOwedMinor");
    expect(siblings.data).not.toHaveProperty("refundSettledMinor");
    expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("3 other order stamp(s)"));
  });

  it("answers the clear when the payment has no other order on it", async () => {
    // A zero is the ordinary single-order payment, not a miss. Asserting this count would refuse a
    // clear that did everything the person asked, which is why it is reported instead.
    const res = await clearOnDriftedPayment(0);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, amountMinor: 50_00, refundedMinor: 50_00 });
    expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("0 other order stamp(s)"));
  });
});
