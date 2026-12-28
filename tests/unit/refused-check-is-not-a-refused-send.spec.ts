// A refused CHECK is not a refused SEND.
//
// The cancel door's pre-flight `refunds.list` read can answer permanently - the provider refused to
// answer, not the refund. Nothing was sent, so nothing was refused. That arm used to write
// `refundProviderRefusedAt` anyway, and three readers take that stamp as "the provider answered and
// said it will not send this refund": the buyer's failed-refund line, the admin's `manual_refused`
// word, and the operator's caveat sentence.
//
// These cases drive the readers on the two rows side by side, because the defect was that one row
// could not be told from the other. The door's own writes are pinned in `cancel-order.spec.ts` (no
// stamp on the refused-check arm, and the truthful `manualReason`), and the case door's mapping in
// `case-decision.spec.ts` (a permanent read failure records `unverified`, which is settled through
// the acknowledgement route rather than queued as a hand payout).
import { providerRefusedRefund } from "@packages/utils/refund-refusal";
import { operatorRefundCaveatOf } from "@packages/utils/operator-refund-copy";
import { refundStatusOf } from "@packages/utils/refund-status";
import { refundLineFor } from "@packages/utils/refund-copy";

const refusedCheck = {
  refundStatus: "manual",
  refundProviderRefusedAt: null,
  paymentMethod: "card",
  total: 500,
  refundedMinor: 0,
};

const refusedSend = {
  ...refusedCheck,
  refundProviderRefusedAt: new Date("2026-12-28T08:00:00Z"),
};

describe("a provider that refused to answer the check", () => {
  it("leaves no stamp for the readers, so no surface calls the refund refused", () => {
    expect(providerRefusedRefund(refusedCheck)).toBe(false);
    expect(operatorRefundCaveatOf(refusedCheck)).toBeNull();
    // The admin's word and the buyer's sentence both come from this one reader: the projection
    // sends `manual_refused` only where `providerRefusedRefund` is true (`orders.ts:5597`), and the
    // buyer's status is `refundStatusOf`, which is the same pairing. So the row's own word stays the
    // hand-refund word it earned - a person still has to check the provider and send it.
    expect(refundStatusOf(refusedCheck)).toBe("manual");
    expect(refundStatusOf(refusedCheck)).not.toBe("manual_refused");
    expect(refundLineFor("manual")).not.toMatch(/refused/i);
  });

  it("still reads as refused on a row where a send really was refused", () => {
    expect(providerRefusedRefund(refusedSend)).toBe(true);
    expect(operatorRefundCaveatOf(refusedSend)).not.toBeNull();
    expect(refundStatusOf(refusedSend)).toBe("manual_refused");
    // The sentence a refusal earns, on the same row: a person checks before anything is paid.
    expect(refundLineFor("manual_refused")).toMatch(/refused/i);
  });
});
