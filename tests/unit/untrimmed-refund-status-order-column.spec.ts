// The case gate on an order whose refund status carries whitespace.
//
// `caseEligibility` decides whether a buyer may open a case, and three of its arms name a refund
// state: the dispute gets its own reason and its own sentence, the two hand-pay states get one, and
// a retrying refund gets a third. Each is a membership test or an equality on `orders.refundStatus`,
// read through `stateOf` / `isRefundState`. Padded, a "disputed " order fell to the general refusal
// and the buyer was told their money was already refunded while the bank was taking it back.
import { caseEligibility } from "../../apps/order-service/src/utils/case-rules";

const now = new Date("2026-12-21T10:00:00.000Z");
const helpRequest = { createdAt: new Date("2026-12-19T10:00:00.000Z"), type: "not_received" };

const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "Paid",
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

const reasonFor = (refundStatus: string) =>
  caseEligibility({ order: order({ refundStatus }) as any, helpRequest: helpRequest as any, now });

describe("the case gate reads the refund column through the one normaliser", () => {
  it("gives a padded dispute the dispute's own reason", () => {
    for (const refundStatus of ["disputed", "disputed ", " disputed", "disputed\t"]) {
      const eligibility = reasonFor(refundStatus);
      expect({ refundStatus, allowed: eligibility.allowed, reason: eligibility.reason }).toEqual({
        refundStatus,
        allowed: false,
        reason: "order_disputed",
      });
    }
  });

  it("gives a padded hand-pay state the owed reason, not the refunded one", () => {
    for (const refundStatus of ["manual_pending ", " manual", "manual\t"]) {
      const eligibility = reasonFor(refundStatus);
      expect({ refundStatus, reason: eligibility.reason }).toEqual({
        refundStatus,
        reason: "order_refund_owed",
      });
    }
  });

  it("gives a padded retrying refund the in-flight reason", () => {
    expect(reasonFor("pending ").reason).toBe("order_refund_in_flight");
    expect(reasonFor(" pending").reason).toBe("order_refund_in_flight");
  });
});
