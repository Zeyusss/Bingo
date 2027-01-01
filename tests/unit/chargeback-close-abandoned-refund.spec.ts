// The lost-chargeback close, on a row whose queued refund owed nothing.
//
// The close asks the provider whether a pending refund is still live, and when
// it answers "none" it cancels the queued refund and says so in the receipt.
// The amount it says it cancelled is `refundStillOwedMinor`: the cap the queue
// recorded, less what has already gone back. Reading the raw column instead
// reported money that had already been refunded as a refund this close
// abandoned, and the receipt then printed it - a person reading "the queued
// refund of 300.00 was cancelled" over a refund that had already settled has no
// way to tell it apart from one that was really stopped.
//
// The zero case is the other half: a refund that owed nothing is not "a queued
// refund of 0.00 was cancelled". No clause at all, and the field that carries
// the same fact carries 0.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "5f2b8c1e9a7d4b0012ab34cd": 3 }),
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The close reads the order's own chargeback debit back out of the ledger on a row that names
    // no dispute, and the figure it writes is that debit rather than the request's. These cases are
    // about the abandoned-refund arm, so the default answers "no debit".
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    // The close writes the loss onto the order's own log, in the same transaction as the
    // columns. These cases assert on the columns, so the fake answers a fresh append.
    order_events: {
      findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    // The abandoned arm asks how many cases are holding money in the pooled figure before
    // it assigns from the marker. These fixtures carry no case rows, which is one holder at
    // most; the case that refuses lives in lost-chargeback-close.spec.ts.
    order_cases: { aggregateRaw: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

// The provider is asked whether the pending refund is still live. Every case
// below answers "none": nothing is in flight and nothing was ever paid.
const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: jest.fn(async (order: any) => ({
    state: await refundStateAtProvider(order),
  })),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import { DISPUTE_RECONCILIATION_REASON, disputeStampWhere } from "@packages/utils/reconciliation-reason";
import { unset } from "@packages/libs/mongo/unset";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
import { guardSharedDouble } from "../helpers/shared-double-guard";

// The mocked client is created once at module load, so its members outlive a case. This file has no
// beforeEach: every case arms what it needs through closeOnce, which installs a fresh answer on
// orders.findUnique and a fresh implementation on $transaction for each call - so neither is watched,
// and a member a case installs there cannot outlive it. The transaction handle itself is built inside
// closeOnce, so it is per-case and needs no guard.
guardSharedDouble("chargeback-close-abandoned client", prisma as any, [
  "orders.updateMany",
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "audit_logs.create",
  "order_cases.aggregateRaw",
  "order_cases.count",
]);

const ORDER_ID = "5f2b8c1e9a7d4b0012ab34cd";

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  isDeleted: false,
  shopId: "shop-1",
  userId: "buyer-1",
  status: "Paid",
  total: 300,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  needsReconciliationAt: new Date("2026-11-02T10:00:00Z"),
  reconciliationKind: "dispute",
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  // A refund the queue committed and a person has not sent.
  refundStatus: "pending",
  refundOwedMinor: 30000,
  // What the row records as the loss. The close reads this back after its own ledger sync and
  // reports it instead of echoing the request, so a fixture without it would make every receipt
  // here name a 0.00 loss.
  chargebackLostMinor: 30000,
  ...over,
});

const closeOnce = async (order: any) => {
  // The close's own write, and the projection write the event append makes after it: the
  // append folds the row's snapshot forward, so the transaction client needs a read and an
  // event collection as well as the conditional update.
  // The version the row holds is the one the shared double last answered, because this close
  // appends twice in one transaction (the abandoned movement, then the loss) and each append
  // reads the row before it writes. A constant 3 here made the second append compute a number
  // the store had already passed, and the writer refused it by name - which is the guard doing
  // its job on a fixture that did not model the row.
  const raw = require("../helpers/raw-command").rawCommandDouble({ [ORDER_ID]: 3 });
  const txOrders: any = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    // Two reads, two answers: the append asks for the row's version, and the close asks for the
    // figure it just recorded. Answering one shape for both made the second read a version number.
    findUnique: jest.fn(async (args: any) =>
      args?.select?.chargebackLostMinor
        ? { chargebackLostMinor: order.chargebackLostMinor ?? null }
        : { stateVersion: raw.versions.get(ORDER_ID) ?? 3 },
    ),
  };
  (prisma.orders.findUnique as jest.Mock).mockResolvedValue(order);
  (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) =>
    // `audit_logs` is here because the close writes its audit row inside this
    // transaction and asks it to throw on failure (row 1247). A transaction client
    // without the collection makes that write throw, so the close 500s on a fixture
    // gap rather than on the behaviour under test.
    fn(asTransactionHandle({
      orders: txOrders,
      // The close reads the order's own chargeback debit out of the ledger on a row that names no
      // dispute, and writes that capped figure instead of the request's. These fixtures name a
      // dispute, so the legacy read answers "no debit" and the figure comes from the row's own
      // column.
      ledger_entries: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
      audit_logs: { create: jest.fn(async () => ({})) },
      // The abandoned arm counts the cases holding money in the pooled figure before it
      // assigns from the marker. No case rows here, so the count is zero and the guard
      // does not refuse; the refusing case lives in lost-chargeback-close.spec.ts.
      order_cases: { aggregateRaw: caseRowsAggregateRaw([]), count: jest.fn().mockResolvedValue(0) },
      $runCommandRaw: raw,
      order_events: {
        findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
        findUnique: jest.fn(async () => null),
        // What the close appends, kept so a case can read it: the log is the record, and these
        // cases assert on it rather than on the columns alone.
        create: jest.fn(async (args: any) => {
          (txOrders.__events ??= []).push(args?.data ?? {});
          return args?.data ?? {};
        }),
      },
    })),
  );
  refundStateAtProvider.mockResolvedValue("none");

  const req: any = {
    user: { id: "admin-1", role: "admin" },
    params: { orderId: ORDER_ID },
    body: {
      reason: "The bank decided the dispute for the cardholder after review.",
      amountMinor: 30000,
    },
    requestId: "req-1",
  };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await closeLostChargeback(req, res, next);
  expect(next).not.toHaveBeenCalled();
  return { body: res.json.mock.calls[0]?.[0], txOrders };
};

describe("the lost chargeback close, on a queued refund", () => {
  it("cancels the amount still owed, not the cap the queue recorded", async () => {
    // 100.00 of the 300.00 cap already went back through the provider.
    const { body } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    expect(body.refundAbandoned).toEqual({ amountMinor: 20000, status: "pending" });
    expect(body.message).toContain("200.00 EGP was cancelled and will not be sent");
    expect(body.message).not.toContain("300.00 EGP was cancelled");
  });

  it("cancels the whole cap when nothing has gone back", async () => {
    const { body, txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: null }),
    );
    expect(body.refundAbandoned).toEqual({ amountMinor: 30000, status: "pending" });
    expect(body.message).toContain("300.00 EGP was cancelled and will not be sent");

    // And the movement this arm made is a fact on the order's log, in the same commit. The arm
    // assigns the marker over the committed figure - 30,000 down to nothing - so the fold has to
    // hear about it, or it goes on reporting a commitment the row no longer carries.
    const appended = (txOrders as any).__events ?? [];
    expect(appended).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "refund_released",
          actorType: "admin",
          actorId: "admin-1",
          idempotencyKey: `refund_released:${ORDER_ID}:close:${ORDER_ID}:abandoned`,
          data: { amountMinor: 30000 },
        }),
      ]),
    );
  });

  it("prints no owed clause at zero when the money had already gone back", async () => {
    const { body } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 30000 }),
    );
    // The fact survives as a field...
    expect(body.refundAbandoned).toEqual({ amountMinor: 0, status: "pending" });
    // ...and not as a money sentence: "a queued refund of 0.00 was cancelled" is
    // a false sentence about money either way it is read.
    // A zero amount, not the "0.00" inside "300.00".
    expect(body.message).not.toMatch(/(?:^|[^0-9.])0\.00 EGP/);
    expect(body.message).not.toContain("queued refund");
    expect(body.message).not.toContain("was cancelled");
    expect(body.message).toContain("nothing was moved");
  });

  // The committed figure has to end where the marker says the money ended. This close
  // cancels a refund nobody will send, so the only refunded money that stays recorded is
  // money that really left earlier - the marker. Leaving the committed figure where the
  // parking writer put it keeps a reservation counted as a refund that never moved, which
  // depresses the seller's revenue and keeps a hold the close was supposed to end. A
  // release priced by subtraction would compute zero on exactly these rows, because this
  // same write nulls the base it would price from.
  it("ends the committed figure at the marker, on a row where some money did move", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundedMinor).toBe(10000);
  });

  // Row 4,439: this close ends a queued refund, and it used to end it by nulling the status - which
  // erased a refund the row's own figure records. `netRevenueOf` subtracts a refund only when the
  // status says "refunded", so a row carrying real money with a null status was priced as though
  // nothing had gone back and the seller was credited for it. The guard is the figure, not the path:
  // above zero the close keeps the refund priced and says on the row that the provider reported none.
  it("keeps a real refund priced, and stamps that the provider said none", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    // The two facts on one row: the money the marker says moved, and the provider's answer that
    // contradicts it. Both are true and both are the record.
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundSettledMinor).toBe(10000);
    expect(data.refundProviderSaidNoneAt).toBeInstanceOf(Date);
    // And the obligations this close ends are still ended.
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
  });

  it("clears the status exactly as before on a row that records no refund", async () => {
    // Zero on the row, a queued cap still owed: nothing went back, so there is nothing to keep
    // priced and the plain clear is still the right write - the guard is on the figure, and this is
    // the arm that proves it did not become a path rule.
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 0, refundSettledMinor: null }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundStatus).toBeNull();
    expect(data.refundSettledMinor).toBeUndefined();
    expect(data.refundProviderSaidNoneAt).toBeUndefined();
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
  });

  it("ends the committed figure at the marker even when the marker is the whole figure", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 30000 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundedMinor).toBe(30000);
    // The obligations this branch ends are still ended: the release is not conditional on the
    // figures differing, or the ordinary row would skip it.
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
    // And the status is NOT cleared here any more, which is row 4,439. This case used to assert
    // `null` on this exact row - the marker says the whole 300.00 moved - and that assertion was
    // the erasure in miniature: `netRevenueOf` subtracts a refund only when the status says
    // "refunded", so a row whose own record says 300.00 went back was priced as though nothing
    // had, and the seller was credited for money the buyer had. The close keeps the refund priced
    // now, and stamps that the provider reported none so the contradiction is on the row rather
    // than only in the log.
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundSettledMinor).toBe(30000);
    expect(data.refundProviderSaidNoneAt).toBeInstanceOf(Date);
  });

  it("takes the committed figure with it when there is no marker at all", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: null }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundedMinor).toBeNull();
  });

  it("writes zero when the marker says nothing moved", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 0 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundedMinor).toBe(0);
  });

  it("refuses to write the figure over a marker that moved since the read", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    const where = txOrders.updateMany.mock.calls[0][0].where;
    // The value written is the marker the read saw, so the write matches on that marker:
    // a marker that moved in between makes this match nothing rather than writing a stale
    // figure over a fresher one.
    //
    // Asserted as placement, not as the field name appearing somewhere in the where: the
    // name survives inside a wrong OR, which is how this shipped once. The stamp's own arms
    // are compared to the builder's, and the pin to the one term it should be.
    expect(where.OR).toEqual(disputeStampWhere().OR);
    expect(where.AND).toEqual([{ refundSettledMinor: 10000 }]);
  });

  it("keeps the dispute stamp when the pin answers with an OR of its own", async () => {
    // An absent marker is matched by unset(), which is an OR. Spread beside the stamp it
    // replaced the stamp's four arms, and this write then matched any row carrying the same
    // id, status, stamp time and refund status - the guard the comment above the where
    // exists to keep, dropped on exactly the rows that carry no marker. It has to be nested
    // in AND, which is what unset's own header asks for.
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: null }),
    );
    const where = txOrders.updateMany.mock.calls[0][0].where;
    expect(where.OR).toEqual(disputeStampWhere().OR);
    expect(where.AND).toEqual([unset("refundSettledMinor")]);
  });

  it("ends the queued refund on the order in the same commit", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    // What this close ends is the queue's row: the cap and the base go. The refund itself stays
    // priced, because the row's own marker says 100.00 really went back (row 4,439) - the status
    // that used to be cleared here is what erased it from every revenue reader.
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundSettledMinor).toBe(10000);
    // The bank's figure, written here on purpose: the ledger writer caps the order's debit by it.
    // What the row keeps afterwards is the debit read back after the sync.
    expect(data.chargebackLostMinor).toBe(30000);
  });
});
