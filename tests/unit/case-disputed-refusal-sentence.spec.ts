// Row 1104. The case gate refuses on any non-null refundStatus, which is right, and
// every one of those states was described to the buyer as "This order was already
// refunded." - including "disputed", where the buyer's bank is taking the payment
// back and no refund of ours exists to wait for. The refusal stays; the disputed one
// gets its own reason and its own sentence, and the sentence is read from the one
// place that holds it rather than from a copy on each screen.
// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the module graph does not need the image service configured.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
import { caseEligibility, buyerReasonSentence, BUYER_REASON_SENTENCES } from "../../apps/order-service/src/utils/case-rules";
import { helpRequestRefusal } from "../../apps/order-service/src/utils/order-support";
import {
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";

jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    help_requests: { findFirst: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn() },
    // Row 221: the gate reads the order's products for the return window the delivered
    // clock counts from. No items, so the window stays on the estimate plus 30 here.
    order_items: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

const prisma = require("@packages/libs/prisma").default;
const { createHelpRequest, openCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

const now = new Date("2026-12-08T12:00:00Z");
const helpRequest = {
  id: "req-1",
  orderId: "order-1",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  type: "damaged",
  message: "the box arrived crushed and the screen is cracked down the left side",
};
const order = (refundStatus: string | null) => ({
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  refundStatus,
  estimatedDeliveryAt: new Date("2026-11-20T00:00:00Z"),
});

describe("a case refused on a disputed order", () => {
  it("answers with its own reason, not the refunded one", () => {
    const eligibility = caseEligibility({ order: order("disputed"), helpRequest, openCase: null, now });
    expect(eligibility).toEqual({ allowed: false, reason: "order_disputed" });
  });

  it("says the bank took the payment back, and never that the order was refunded", () => {
    const sentence = buyerReasonSentence("order_disputed");
    expect(sentence).toBe(BUYER_REASON_SENTENCES.order_disputed);
    expect(sentence).toContain("chargeback");
    expect(sentence).not.toContain("already refunded");
  });

  it("answers a chargeback stamped on an order that kept its own refund state", () => {
    // The dispute handler does not overwrite pending, manual or manual_pending: those
    // orders keep the status and carry the stamp instead, and the gate read them as
    // refunded - the same sentence over the same clawback (row 1104).
    const stamped = {
      ...order("pending"),
      needsReconciliationAt: new Date("2026-12-07T00:00:00Z"),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    };
    expect(caseEligibility({ order: stamped, helpRequest, openCase: null, now })).toEqual({
      allowed: false,
      reason: "order_disputed",
    });
  });

  it("leaves a stamped order on its own refund state's sentence when the stamp is not a dispute", () => {
    // A released-stock stamp is a different decision with a different way out, and it is
    // not a clawback: reading it as one would put a bank's figure on an order no bank
    // touched. The words are the refund state's own - here the in-flight one, because the
    // order's column says `pending` - and never the chargeback sentence.
    const stamped = {
      ...order("pending"),
      needsReconciliationAt: new Date("2026-12-07T00:00:00Z"),
      reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON,
    };
    expect(caseEligibility({ order: stamped, helpRequest, openCase: null, now })).toEqual({
      allowed: false,
      reason: "order_refund_in_flight",
    });
  });

  it("keeps the refunded sentence for the states it is true of", () => {
    // The refusal is the same for every refund state and the words are not. This loop used to
    // carry `pending` and `manual` as well, which is how the defect survived: a case asserting
    // the wrong sentence for a state is a case enforcing it. `refunded` is the state the
    // sentence is about; `manual_settled` and `failed` are case-row states that never reach this
    // reader, and they fall through to the same words.
    for (const state of ["refunded", "manual_settled", "failed"]) {
      expect(caseEligibility({ order: order(state), helpRequest, openCase: null, now })).toEqual({
        allowed: false,
        reason: "order_refunded",
      });
    }
  });

  it("tells a buyer whose refund the provider would not send that a person is sending it", () => {
    // `manual` is the other half of the class order-status.ts calls refunds the provider would
    // not send, and it was answering "This order was already refunded" - money the buyer has not
    // got and a person still has to send. The refusal is unchanged; the words are the hand-payout
    // ones manual_pending already had.
    expect(caseEligibility({ order: order("manual"), helpRequest, openCase: null, now })).toEqual({
      allowed: false,
      reason: "order_refund_owed",
    });
    expect(buyerReasonSentence("order_refund_owed")).toBe(
      "This order already has a refund approved and it is being paid out by hand, so you cannot open another case.",
    );
  });

  it("tells a buyer whose refund is still being retried that it is on its way, not that it arrived", () => {
    // `pending` is a refund the job is retrying: the provider has the money and has not paid it
    // out. The screen that printed "This order was already refunded" over it also printed "Not
    // yet back" three lines below, and both sentences were on the same page.
    expect(caseEligibility({ order: order("pending"), helpRequest, openCase: null, now })).toEqual({
      allowed: false,
      reason: "order_refund_in_flight",
    });
    const sentence = buyerReasonSentence("order_refund_in_flight")!;
    expect(sentence).toContain("on its way back to you");
    expect(sentence).toContain("has not arrived yet");
    expect(sentence).not.toContain("already refunded");
  });

  it("says the same two things on the help-request path, which reads the same sentences", () => {
    // The second reader of the rule. Both paths name the state, so the page and the gate cannot
    // disagree about what the buyer's money is doing.
    expect(helpRequestRefusal({ refundStatus: "manual" })).toBe(BUYER_REASON_SENTENCES.order_refund_owed);
    expect(helpRequestRefusal({ refundStatus: "pending" })).toBe(BUYER_REASON_SENTENCES.order_refund_in_flight);
    expect(helpRequestRefusal({ refundStatus: "manual_pending" })).toBe(BUYER_REASON_SENTENCES.order_refund_owed);
    expect(helpRequestRefusal({ refundStatus: "refunded" })).toBe(BUYER_REASON_SENTENCES.order_refunded);
  });

  it("tells a buyer whose hand payout is owed that it is owed, not that it was paid", () => {
    // Row 1460. The gate is unchanged - one refund decision per order, so a second
    // case cannot open - and only the sentence was wrong: "This order was already
    // refunded" over manual_pending tells a cash buyer their money came back when
    // nobody has sent it.
    expect(caseEligibility({ order: order("manual_pending"), helpRequest, openCase: null, now })).toEqual({
      allowed: false,
      reason: "order_refund_owed",
    });
    expect(buyerReasonSentence("order_refund_owed")).toBe(
      "This order already has a refund approved and it is being paid out by hand, so you cannot open another case.",
    );
  });

  it("tells the buyer that on the help-request path", async () => {
    prisma.orders.findUnique.mockResolvedValue(order("disputed"));
    const r = res();
    await createHelpRequest(
      { body: { orderId: "order-1", type: "damaged", message: "the screen is cracked down the left side" }, user: { id: "buyer-1" } } as any,
      r,
    );
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toBe(BUYER_REASON_SENTENCES.order_disputed);
  });

  it("tells the buyer that on the case-open path, which reads the sentence from case-rules", async () => {
    prisma.orders.findUnique.mockResolvedValue(order("disputed"));
    prisma.help_requests.findFirst.mockResolvedValue(helpRequest);
    prisma.order_cases.findFirst.mockResolvedValue(null);
    const r = res();
    await openCase({ body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any, r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toBe(BUYER_REASON_SENTENCES.order_disputed);
  });
});
