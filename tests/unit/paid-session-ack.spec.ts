// The webhook may only mark a paid session's Stripe event processed when the
// completion path actually dealt with the money. A held session that is acked
// is a charged card with nothing coming back to it.
import { paidSessionSettled } from "../../apps/order-service/src/utils/paid-session-ack";

describe("a paid session the completion path refused", () => {
  it("acks the event when the path did its job", () => {
    expect(paidSessionSettled("refunded")).toBe(true);
  });

  it("does not ack while a case holds the money", () => {
    expect(paidSessionSettled("held")).toBe(false);
  });

  it("does not ack when the payment could not be read before refunding", () => {
    expect(paidSessionSettled("unread")).toBe(false);
  });
});
