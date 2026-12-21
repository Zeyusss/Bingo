// A cancelled order whose card payment was captured and never refunded is not "nothing to
// claim for".
//
// The paid-intent webhook arm finds a payment that landed on an order already cancelled, with
// nothing completed and no refund recorded, and stamps the order with the
// `cancelled_after_payment` reconciliation kind (apps/order-service/src/controllers/order/orders.ts).
// Both buyer doors then read that stamp instead of the status alone: the help request is allowed,
// because the buyer's message is the only route they have, and the case gate still refuses - the
// reconciliation queue already owns the decision - but in words that are true of the money.
//
// Both directions are asserted, because the whole risk of this cut is loosening the cancellation
// refusal for the wrong rows: a cancelled order with a refund recorded, an ordinary cancelled
// order, and a dispute must all keep the refusal they have today.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    help_requests: { findFirst: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn() },
    order_items: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
  };
  return { __esModule: true, default: prisma };
});

import {
  BUYER_REASON_SENTENCES,
  buyerReasonSentence,
  caseEligibility,
} from "../../apps/order-service/src/utils/case-rules";
import { helpRequestRefusal } from "../../apps/order-service/src/utils/order-support";
import { CANCELLED_AFTER_PAYMENT_REASON, DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

const now = new Date("2026-12-21T10:00:00.000Z");
const helpRequest = { createdAt: new Date("2026-12-19T10:00:00.000Z"), type: "not_received" };

const cancelledOrder = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "Cancelled",
  refundStatus: null,
  refundedMinor: 0,
  refundOwedMinor: 0,
  paymentIntentId: "pi_1",
  createdAt: new Date("2026-12-10T10:00:00.000Z"),
  needsReconciliationAt: null,
  reconciliationKind: null,
  reconciliationReason: null,
  ...over,
});

const moneyHeld = {
  needsReconciliationAt: new Date("2026-12-11T10:00:00.000Z"),
  reconciliationKind: "cancelled_after_payment",
  reconciliationReason: CANCELLED_AFTER_PAYMENT_REASON,
};

describe("a cancelled order that took the buyer's money", () => {
  it("lets the buyer message, because that is the only route they have", () => {
    expect(helpRequestRefusal(cancelledOrder(moneyHeld) as any)).toBeNull();
  });

  it("still refuses a case, in words that are true of the money", () => {
    const eligibility = caseEligibility({
      order: cancelledOrder(moneyHeld) as any,
      helpRequest: helpRequest as any,
      now,
    });

    expect(eligibility.allowed).toBe(false);
    expect(eligibility.reason).toBe("order_cancelled_money_held");
    const sentence = buyerReasonSentence(eligibility.reason);
    expect(sentence).toBe(BUYER_REASON_SENTENCES.order_cancelled_money_held);
    expect(sentence).toContain("with us and has not been refunded");
    expect(sentence).not.toContain("nothing to claim for");
  });
});

describe("the rows this cut must not loosen", () => {
  it("refuses a cancelled order whose refund was recorded after the stamp", () => {
    const order = cancelledOrder({ ...moneyHeld, refundStatus: "refunded" });

    expect(helpRequestRefusal(order as any)).toBe("This order was cancelled, so there is nothing to claim for.");
    expect(
      caseEligibility({ order: order as any, helpRequest: helpRequest as any, now }).reason,
    ).toBe("order_cancelled");
  });

  it("refuses a cancelled order whose refund is on the record only as an amount", () => {
    const order = cancelledOrder({ ...moneyHeld, refundedMinor: 5000 });

    expect(helpRequestRefusal(order as any)).toBe("This order was cancelled, so there is nothing to claim for.");
    expect(
      caseEligibility({ order: order as any, helpRequest: helpRequest as any, now }).reason,
    ).toBe("order_cancelled");
  });

  it("refuses an ordinary cancelled order that took nothing", () => {
    const order = cancelledOrder();

    expect(helpRequestRefusal(order as any)).toBe("This order was cancelled, so there is nothing to claim for.");
    expect(
      caseEligibility({ order: order as any, helpRequest: helpRequest as any, now }).reason,
    ).toBe("order_cancelled");
  });

  it("does not read a chargeback as money we are holding", () => {
    const order = cancelledOrder({
      needsReconciliationAt: new Date("2026-12-11T10:00:00.000Z"),
      reconciliationKind: "dispute",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });

    expect(helpRequestRefusal(order as any)).toBe("This order was cancelled, so there is nothing to claim for.");
    expect(
      caseEligibility({ order: order as any, helpRequest: helpRequest as any, now }).reason,
    ).toBe("order_cancelled");
  });
});
