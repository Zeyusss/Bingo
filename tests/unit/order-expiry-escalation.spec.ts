// Row 1193. An order the abandonment sweep cannot settle is not abandoned and not left
// silent: it is stamped into the reconciliation queue with a reason code, and the order's
// stamp and the queue row are written together or not at all.
//
// These cases are about the hand-off's own rules. The sweep's two branches are exercised
// through the job in order-lifecycle-abandon-order.spec.ts, because a rule proved here alone
// cannot show that the sweep ever calls it.
import {
  ORDER_EXPIRY_QUEUE,
  PAYMENT_UNCONFIRMED_AT_EXPIRY,
  PROVIDER_UNREACHABLE_AT_EXPIRY,
  escalateUnsettledOrder,
  orderExpiryReasonSentence,
} from "../../apps/order-service/src/utils/order-expiry-escalation";
import {
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
  RECONCILIATION_KINDS,
  isPaymentUnconfirmedAtExpiry,
  isProviderUnreachableAtExpiry,
  reconciliationKindOf,
} from "@packages/utils/reconciliation-reason";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const makeTx = (overrides: any = {}) => ({
  reconciliation_work_items: {
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: "q_1" }),
  },
  orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  ...overrides,
});

const makeDeps = (tx: any) => ({
  prisma: { $transaction: jest.fn(async (fn: any) => fn(asTransactionHandle(tx))) },
  logger: { warning: jest.fn() },
});

const now = new Date("2026-12-09T02:00:00Z");

describe("escalating an order the sweep could not settle", () => {
  it("stamps the order and writes the queue row in one transaction", async () => {
    const tx = makeTx();
    const deps = makeDeps(tx);

    const written = await escalateUnsettledOrder(deps as any, {
      orderId: "order-1",
      reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY,
      now,
    });

    expect(written).toBe(true);
    expect(deps.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: "pending_payment",
        AND: [expect.objectContaining({ OR: expect.any(Array) })],
      },
      data: {
        needsReconciliationAt: now,
        reconciliationKind: PAYMENT_UNCONFIRMED_AT_EXPIRY,
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
           },
    });
    expect(tx.reconciliation_work_items.create).toHaveBeenCalledWith({
      data: {
        queue: ORDER_EXPIRY_QUEUE,
        subjectId: "order-1",
        reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY,
        dueAt: now,
      },
    });
  });

  it("leaves an order that is already queued alone, rather than asking the question twice", async () => {
    const tx = makeTx({
      reconciliation_work_items: {
        findUnique: jest.fn().mockResolvedValue({ id: "q_1", decidedAt: null }),
        create: jest.fn(),
      },
    });

    const written = await escalateUnsettledOrder(makeDeps(tx) as any, {
      orderId: "order-1",
      reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY,
      now,
    });

    expect(written).toBe(false);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.reconciliation_work_items.create).not.toHaveBeenCalled();
  });

  it("does not reopen a row a person has already decided", async () => {
    const tx = makeTx({
      reconciliation_work_items: {
        findUnique: jest.fn().mockResolvedValue({ id: "q_1", decidedAt: new Date("2026-12-09T01:00:00Z") }),
        create: jest.fn(),
      },
    });

    const written = await escalateUnsettledOrder(makeDeps(tx) as any, {
      orderId: "order-1",
      reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY,
      now,
    });

    expect(written).toBe(false);
    expect(tx.reconciliation_work_items.create).not.toHaveBeenCalled();
  });

  it("writes no queue row for an order that moved on between the sweep's read and here", async () => {
    const tx = makeTx({ orders: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) } });

    const written = await escalateUnsettledOrder(makeDeps(tx) as any, {
      orderId: "order-1",
      reasonCode: PROVIDER_UNREACHABLE_AT_EXPIRY,
      now,
    });

    expect(written).toBe(false);
    expect(tx.reconciliation_work_items.create).not.toHaveBeenCalled();
  });

  it("fails soft: a queue write that throws leaves the order in the sweep and says so", async () => {
    const deps = {
      prisma: { $transaction: jest.fn().mockRejectedValue(new Error("mongo down")) },
      logger: { warning: jest.fn() },
    };

    const written = await escalateUnsettledOrder(deps as any, {
      orderId: "order-1",
      reasonCode: PAYMENT_UNCONFIRMED_AT_EXPIRY,
      now,
    });

    expect(written).toBe(false);
    expect(deps.logger.warning).toHaveBeenCalledWith(expect.stringContaining("order-1"));
    expect(deps.logger.warning).toHaveBeenCalledWith(expect.stringContaining("next run tries again"));
  });

  it("gives the two codes two sentences, each recognisable on its own", () => {
    expect(orderExpiryReasonSentence(PAYMENT_UNCONFIRMED_AT_EXPIRY)).toBe(PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON);
    expect(orderExpiryReasonSentence(PROVIDER_UNREACHABLE_AT_EXPIRY)).toBe(PROVIDER_UNREACHABLE_AT_EXPIRY_REASON);
    expect(PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON).not.toBe(PROVIDER_UNREACHABLE_AT_EXPIRY_REASON);
    // A screen that cannot tell them apart asks one person to do both jobs. The kind decides,
    // because row 1189 made the kind the thing readers compare and left the sentence as history.
    expect(isPaymentUnconfirmedAtExpiry({ reconciliationKind: PAYMENT_UNCONFIRMED_AT_EXPIRY })).toBe(true);
    expect(isPaymentUnconfirmedAtExpiry({ reconciliationKind: PROVIDER_UNREACHABLE_AT_EXPIRY })).toBe(false);
    expect(isProviderUnreachableAtExpiry({ reconciliationKind: PROVIDER_UNREACHABLE_AT_EXPIRY })).toBe(true);
    expect(isProviderUnreachableAtExpiry({ reconciliationKind: PAYMENT_UNCONFIRMED_AT_EXPIRY })).toBe(false);
    // And a row stamped by a build that only wrote the sentence still answers, which is what
    // puts these two sentences in row 1189's sentence map rather than beside it.
    expect(isPaymentUnconfirmedAtExpiry({ reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON })).toBe(true);
    expect(isProviderUnreachableAtExpiry({ reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON })).toBe(false);
  });

  it("puts both expiry kinds in row 1189's vocabulary, so no reader has to know their prose", () => {
    // A kind this module writes but that vocabulary does not list is a row every reader has to
    // fall back to the sentence for - and a writer whose typo the classifier then has to rescue.
    expect(RECONCILIATION_KINDS).toContain(PAYMENT_UNCONFIRMED_AT_EXPIRY);
    expect(RECONCILIATION_KINDS).toContain(PROVIDER_UNREACHABLE_AT_EXPIRY);
    expect(reconciliationKindOf({ reconciliationKind: PAYMENT_UNCONFIRMED_AT_EXPIRY })).toBe(
      PAYMENT_UNCONFIRMED_AT_EXPIRY,
    );
    expect(reconciliationKindOf({ reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON })).toBe(
      PROVIDER_UNREACHABLE_AT_EXPIRY,
    );
  });
});
