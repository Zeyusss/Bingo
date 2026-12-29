// The lost-chargeback close, when its transaction loses a write conflict.
//
// Another writer got there first and the close's transaction aborted having written nothing. The
// route answered that as an unrecognised error, so the operator got a 500 and the generic sentence
// on a money screen - with no way to tell whether the loss had been recorded.
//
// What the cases hold is the distinction the sentence rests on, not only the status code. A write
// conflict wrote nothing and is answered with the sentence. A transaction the client cannot say
// committed or not (P2028) is not a write conflict and must never reach that sentence: it may have
// committed, so "nothing was changed" would be a false statement about money. That second family
// is three fixtures, not one, because the same P2028 reaches the conflict predicate by three
// different spellings - a code, a transient label, and prose - and the first version of this file
// pinned only a P2028 whose message happened not to match any of them, so it passed for the reason
// its fixture avoided the hazard.
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(),
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    order_events: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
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

const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: jest.fn(async (order: any) => ({ state: await refundStateAtProvider(order) })),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

const ORDER_ID = "5f2b8c1e9a7d4b0012ab34cd";

const stampedOrder = () => ({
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
  refundStatus: null,
  refundOwedMinor: null,
});

const closeOnce = async (transactionError: unknown) => {
  (prisma.orders.findUnique as jest.Mock).mockResolvedValue(stampedOrder());
  (prisma.$transaction as jest.Mock).mockRejectedValue(transactionError);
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
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

describe("the lost chargeback close, when its transaction lost a write conflict", () => {
  it("answers the sentence the copy module holds, and the words are the ones it pins", () => {
    // The sentence is read from the module the route sends from, and pinned once against the
    // literal here. A table that only read the constant would compare the module to itself: reword
    // it into something untrue and this file stays green. A literal only would drift the other way
    // if the module's entry were moved or renamed.
    expect(MONEY_REFUSALS.chargebackCloseWriteConflict).toBe(
      "Another change to this order was saved at the same moment as this close, so nothing was changed by this click and the loss is not recorded by it. Open the order again: if the loss is on it, the other change recorded it and there is nothing left to do; if it is not, close it again.",
    );
  });

  it("answers 409 with that sentence, not a bare 500", async () => {
    const { status, body, next } = await closeOnce({
      code: "P2034",
      message: "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
    });

    expect(next).not.toHaveBeenCalled();
    expect(status).toBe(409);
    expect(body.message).toBe(MONEY_REFUSALS.chargebackCloseWriteConflict);
    // The two things the operator needs: that this click changed nothing, and what to read to find
    // out whether the close landed from the other write.
    expect(body.message).toContain("nothing was changed by this click");
    expect(body.message).toContain("Open the order again");
  });

  it("answers the driver's own spelling of the same fact the same way", async () => {
    const { status, body } = await closeOnce({
      code: 112,
      codeName: "WriteConflict",
      message: "WriteConflict: the transaction was aborted",
    });
    expect(status).toBe(409);
    expect(body.message).toBe(MONEY_REFUSALS.chargebackCloseWriteConflict);
  });

  it("does not claim nothing changed on an aborted transaction, whose commit may have landed", async () => {
    const { status, body, next } = await closeOnce({
      code: "P2028",
      message: "Transaction API error: Transaction already closed",
    });
    expect(status).toBeUndefined();
    expect(body).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
    expect((next.mock.calls[0][0] as any).code).toBe("P2028");
  });

  it("does not claim it on a P2028 whose prose names a write conflict", async () => {
    // The shape the shared predicate answers true for through its message arm: a transaction the
    // client cannot say committed or not, wearing the words of a conflict.
    const { status, body, next } = await closeOnce({
      code: "P2028",
      message: "Transaction API error: Transaction failed due to a write conflict or a deadlock",
    });
    expect(status).toBeUndefined();
    expect(body).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not claim it on a P2028 carrying the transient label", async () => {
    // The spelling a reader would not think of: no code in the conflict's list, no prose to match,
    // and still a conflict to the predicate's code arm because the label is checked there.
    const { status, body, next } = await closeOnce({
      code: "P2028",
      message: "Transaction API error: Transaction already closed",
      errorLabels: ["TransientTransactionError"],
    });
    expect(status).toBeUndefined();
    expect(body).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("leaves every other failure loud through next(error)", async () => {
    const { status, body, next } = await closeOnce(new Error("the log claim refused"));
    expect(status).toBeUndefined();
    expect(body).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
    expect((next.mock.calls[0][0] as Error).message).toBe("the log claim refused");
  });
});
