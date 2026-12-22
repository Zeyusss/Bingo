// A refund status is not the same thing as money that came back.
//
// The cancelled-order doors tell the buyer "This order was cancelled, so there is nothing to claim
// for" unless the record shows the money coming back, and they read that as "the refund status
// column holds any word at all". Three states mean the opposite of money coming back: `manual` and
// `manual_pending` are refunds the provider would not send and a person still has to, and `failed`
// is an attempt that moved nothing and that a person settles by hand. On all three the buyer's
// money is with us, and the cancellation sentence tells them it is not - the same false sentence
// buyer-claim-on-cancelled-order.spec.ts closed one route over, reached by a different route.
//
// Both directions are asserted, because a predicate narrowed to the wrong list passes a
// one-directional case: a refund that went back keeps the cancellation sentence, and the three
// states where a person still owes the money open the message door and take the money-held words on
// the case gate. The last describe is the other half of that: the states this cut did NOT move must
// keep the sentence they have today, so a list that grew to every state is red too.
//
// Put `Boolean(order?.refundStatus)` back into `refundRecordedOnOrder` and the three states below
// go red on both doors - which is the point of the cut.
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
import { CANCELLED_AFTER_PAYMENT_REASON, refundRecordedOnOrder } from "@packages/utils/reconciliation-reason";
import type { RefundState } from "@packages/utils/refund-copy";

const now = new Date("2026-12-21T10:00:00.000Z");
const helpRequest = { createdAt: new Date("2026-12-19T10:00:00.000Z"), type: "not_received" };

/** A cancelled order that took the buyer's money and was stamped as such by the webhook. */
const cancelledAfterPayment = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "Cancelled",
  refundStatus: null,
  refundedMinor: 0,
  refundOwedMinor: 0,
  paymentIntentId: "pi_1",
  createdAt: new Date("2026-12-10T10:00:00.000Z"),
  needsReconciliationAt: new Date("2026-12-11T10:00:00.000Z"),
  reconciliationKind: "cancelled_after_payment",
  reconciliationReason: CANCELLED_AFTER_PAYMENT_REASON,
  ...over,
});

const NOTHING_TO_CLAIM_FOR = "This order was cancelled, so there is nothing to claim for.";

/** Both doors, answered together: the message door, and the case gate's reason and words. */
const doorsOf = (order: Record<string, any>) => {
  const eligibility = caseEligibility({ order: order as any, helpRequest: helpRequest as any, now });
  return {
    messageDoor: helpRequestRefusal(order as any),
    reason: eligibility.reason,
    sentence: buyerReasonSentence(eligibility.reason),
  };
};

/**
 * The three states where the buyer's money is still with us.
 *
 * Typed against `RefundState` so a state that stops being one is a compile error here, and named
 * one by one rather than derived, because this list is the claim this cut makes about three
 * particular words the product writes.
 */
const MONEY_STILL_HERE: RefundState[] = ["manual", "manual_pending", "failed"];

describe.each(MONEY_STILL_HERE)("a cancelled order whose refund is %s", (state) => {
  it("lets the buyer message, because their money is still here", () => {
    const doors = doorsOf(cancelledAfterPayment({ refundStatus: state }));

    expect(doors.messageDoor).toBeNull();
  });

  it("refuses a case in words that are true of the money", () => {
    const doors = doorsOf(cancelledAfterPayment({ refundStatus: state }));

    expect(doors.reason).toBe("order_cancelled_money_held");
    expect(doors.sentence).toBe(BUYER_REASON_SENTENCES.order_cancelled_money_held);
    expect(doors.sentence).toContain("with us and has not been refunded");
    expect(doors.sentence).not.toContain("nothing to claim for");
  });

  it("is not a refund on the record, asked of the predicate on its own", () => {
    expect(refundRecordedOnOrder({ refundStatus: state, refundedMinor: 0 })).toBe(false);
  });
});

describe.each(["refunded", "manual_settled"] as RefundState[])(
  "a cancelled order whose refund is %s",
  (state) => {
    it("keeps the cancellation sentence on both doors, because the money went back", () => {
      const doors = doorsOf(cancelledAfterPayment({ refundStatus: state }));

      expect(doors.messageDoor).toBe(NOTHING_TO_CLAIM_FOR);
      expect(doors.reason).toBe("order_cancelled");
      expect(doors.sentence).toBe(NOTHING_TO_CLAIM_FOR);
      expect(refundRecordedOnOrder({ refundStatus: state, refundedMinor: 0 })).toBe(true);
    });
  },
);

describe("the states this cut did not move", () => {
  // Each of these is a refund the buyer does not have to chase: at the provider, at a provider
  // nobody could read (the sweep selects the row on every pass), or taken by the bank. All three
  // keep the sentence they have today, so a list that grew to every state is red here.
  it.each(["pending", "unverified", "disputed"] as RefundState[])(
    "%s keeps the cancellation sentence",
    (state) => {
      const doors = doorsOf(cancelledAfterPayment({ refundStatus: state }));

      expect(doors.messageDoor).toBe(NOTHING_TO_CLAIM_FOR);
      expect(doors.reason).toBe("order_cancelled");
      expect(refundRecordedOnOrder({ refundStatus: state, refundedMinor: 0 })).toBe(true);
    },
  );

  it("reads a padded status as the state it is, not as a word nobody decided", () => {
    // The column is trimmed once, by `stateOf`, before any list is asked about it. A raw comparison
    // would read " manual " as a state the list does not hold and print the money-held sentence over
    // a refusal that says the same thing - the padded-value family the page already paid for once.
    expect(refundRecordedOnOrder({ refundStatus: " manual ", refundedMinor: 0 })).toBe(false);
    expect(doorsOf(cancelledAfterPayment({ refundStatus: " manual " })).reason).toBe(
      "order_cancelled_money_held",
    );
  });

  it("still reads an amount on the record as a refund, with no status at all", () => {
    // Unchanged by this cut, and asserted so a later narrowing of the figure arm has to say so here.
    expect(refundRecordedOnOrder({ refundStatus: null, refundedMinor: 5000 })).toBe(true);
    expect(doorsOf(cancelledAfterPayment({ refundedMinor: 5000 })).reason).toBe("order_cancelled");
  });
});
