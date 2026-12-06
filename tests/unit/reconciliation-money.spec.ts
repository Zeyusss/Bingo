// The money decides whether a stamped order may be completed, not the stamp.
//
// A hand refund in the payment provider writes no status on the order, so the
// clear route's claim still matched and the order completed with the buyer
// already paid back. These are the four answers that stop it, and the one that
// lets the completion through.
import { refundAlreadyReturned } from "../../apps/order-service/src/utils/reconciliation-money";

describe("refundAlreadyReturned", () => {
  it("refuses when the order records money already refunded", () => {
    expect(refundAlreadyReturned({ refundedMinor: 48700 }, "none")).toMatch(/already recorded/);
  });

  it("refuses for every state that means the money is going back", () => {
    for (const refundStatus of ["pending", "manual", "manual_pending", "refunded"]) {
      expect(refundAlreadyReturned({ refundStatus, refundedMinor: 0 }, "none")).toMatch(
        /already in the refund path/,
      );
    }
  });

  it("refuses when the provider shows the refund the order does not know about", () => {
    expect(refundAlreadyReturned({}, "succeeded")).toMatch(/provider shows a refund/);
    expect(refundAlreadyReturned({}, "inflight")).toMatch(/in flight/);
  });

  it("lets the completion through when nothing has gone back", () => {
    expect(refundAlreadyReturned({ refundedMinor: 0, refundStatus: null }, "none")).toBeNull();
    // A provider that cannot be asked is not a refusal: the order's own record is
    // what the caller has to go on.
    expect(refundAlreadyReturned({}, "unknown")).toBeNull();
    // A status nobody recognises is not a refund either.
    expect(refundAlreadyReturned({ refundStatus: "unattributed" }, "none")).toBeNull();
  });
});
