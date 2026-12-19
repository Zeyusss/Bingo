// A `pending` refund means two different things and only one of them was read.
//
// One row the provider accepted and has not settled; another the provider could not be asked about
// at all. The second used to inherit the first's sentence - "The refund has been accepted by the
// payment provider and can take <window> to appear on your statement" - which is false twice over:
// nothing accepted it, and there is no window to name. The door that knows the read failed passes
// `unreadable`, and the flag defaults false so every existing caller keeps its current words.
import { buyerRefundCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";
import { REFUND_PENDING_SENTENCE } from "../../packages/utils/refund-copy";

const order = (extra: Record<string, unknown> = {}) => ({
  id: "o1",
  orderNumber: "ORD-1042",
  paymentMethod: "Credit Card",
  status: "Cancelled",
  total: 500,
  refundStatus: "pending",
  ...extra,
});

describe("the unreadable door says the read failed, not that the provider accepted it", () => {
  it("keeps the current sentence when the flag is not passed", () => {
    const copy = buyerRefundCopy.pending({ order: order() } as never);
    expect(copy.title).toBe("We are still confirming your refund");
    expect(copy.message).not.toContain("could not reach your payment provider");
  });

  it("names the failed read and promises nothing on the unreadable arm", () => {
    const copy = buyerRefundCopy.pending({ order: order(), unreadable: true } as never);
    expect(copy.title).toBe("We are still checking your refund");
    expect(copy.message).toContain(REFUND_PENDING_SENTENCE);
    // The two claims the unread arm must not make: that a provider accepted it, and a window.
    expect(copy.message).not.toContain("accepted by the payment provider");
    expect(copy.message).not.toContain("statement");
  });

  it("does not borrow the unverified sentence's promise of a retry and an updating page", () => {
    const copy = buyerRefundCopy.pending({ order: order(), unreadable: true } as never);
    expect(copy.message).not.toContain("this page will show the answer");
  });

  it("selects before the method arm, so a cash order at the door loses the hand-payment promise", () => {
    // The cash arm is the one carrying the second false promise: "Our team pays these back by hand
    // rather than through your payment method" tells that buyer a person has the money in hand on a
    // read nobody made. The flag routes it away with the card arm.
    const copy = buyerRefundCopy.pending({
      order: order({ paymentMethod: "Cash on Delivery" }),
      method: "cash",
      unreadable: true,
    } as never);
    expect(copy.message).toContain(REFUND_PENDING_SENTENCE);
    expect(copy.message).not.toContain("pays these back by hand");
    expect(copy.title).toBe("We are still checking your refund");
  });

  it("keeps the hand-payment promise on the cash arm when the flag is not passed", () => {
    const copy = buyerRefundCopy.pending({
      order: order({ paymentMethod: "Cash on Delivery" }),
      method: "cash",
    } as never);
    expect(copy.message).toContain("pays these back by hand");
    expect(copy.title).toBe("We are still arranging your refund");
  });
});

describe("the manual arm on an unreadable read stops promising the money back", () => {
  it("prints the check-before-sending sentence instead of the hand-refund promise", () => {
    const copy = buyerRefundCopy.manual({ order: order(), unreadable: true } as never);
    expect(copy.title).toBe("We are still checking your refund");
    expect(copy.message).toContain("Our team will check with the provider before sending anything.");
    expect(copy.message).not.toContain("You will still be refunded");
  });

  it("moves the cash arm too, where the promise was the one thing that was true", () => {
    const copy = buyerRefundCopy.manual({
      order: order({ paymentMethod: "Cash on Delivery" }),
      method: "cash",
      unreadable: true,
    } as never);
    expect(copy.message).toContain("Our team will check with the provider before sending anything.");
    expect(copy.message).not.toContain("We will arrange the refund with you");
  });

  it("keeps the promise when the flag is not passed, on both methods", () => {
    expect(buyerRefundCopy.manual({ order: order() } as never).message).toContain("You will still be refunded");
    expect(
      buyerRefundCopy.manual({ order: order({ paymentMethod: "Cash on Delivery" }), method: "cash" } as never).message,
    ).toContain("You will still be refunded");
  });
});
