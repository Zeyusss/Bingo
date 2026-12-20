// The payment-success page may only call a payment successful when the server's
// order says so. A query string is not evidence: the page used to trust
// redirect_status=succeeded, empty the cart and throw confetti for a crafted or
// stale link, and a card order still waiting as pending_payment looked placed.
//
// The same rule now covers redirect_status=failed, which used to decide a failed
// view on its own, and ?method=cod, which used to decide whether a Pending order
// counted as placed. Neither is read any more; the page spec in
// tests/unit/payment-success-page.spec.tsx holds the rendered half.
import {
  decideView,
  placedOrder,
  successCopy,
} from "../../apps/user-ui/src/app/(routes)/payment-success/view";
import { isCashOnDelivery } from "@packages/utils/payment-method";

describe("isCashOnDelivery (the predicate the order service also uses)", () => {
  it("recognises every spelling a row can carry", () => {
    expect(isCashOnDelivery("Cash on Delivery")).toBe(true);
    expect(isCashOnDelivery("Cash-on-Delivery")).toBe(true);
    expect(isCashOnDelivery("cash_on_delivery")).toBe(true);
    expect(isCashOnDelivery("COD")).toBe(true);
  });

  it("does not mistake a card order, or a missing method, for cash", () => {
    expect(isCashOnDelivery("Credit Card")).toBe(false);
    expect(isCashOnDelivery(null)).toBe(false);
    expect(isCashOnDelivery(undefined)).toBe(false);
    expect(isCashOnDelivery("")).toBe(false);
  });
});

describe("decideView", () => {
  it("keeps looking while the session has no order at all", () => {
    expect(decideView([])).toBe("processing");
  });

  it("a card order is a success only once it is Paid", () => {
    expect(decideView([{ status: "Paid", paymentMethod: "Credit Card" }])).toBe("success");
    expect(decideView([{ status: "pending_payment", paymentMethod: "Credit Card" }])).toBe("processing");
    expect(decideView([{ status: "Pending", paymentMethod: "Credit Card" }])).toBe("unconfirmed");
    expect(decideView([{ status: "Cancelled", paymentMethod: "Credit Card" }])).toBe("unconfirmed");
  });

  it("a cash order is placed as Pending, judged from its own row", () => {
    expect(decideView([{ status: "Pending", paymentMethod: "Cash on Delivery" }])).toBe("success");
    expect(decideView([{ status: "Paid", paymentMethod: "Cash on Delivery" }])).toBe("success");
    expect(decideView([{ status: "pending_payment", paymentMethod: "Cash on Delivery" }])).toBe("processing");
    expect(decideView([{ status: "Cancelled", paymentMethod: "Cash on Delivery" }])).toBe("unconfirmed");
  });

  it("reads a hyphenated row as cash, the way the server does", () => {
    expect(decideView([{ status: "Pending", paymentMethod: "Cash-on-Delivery" }])).toBe("success");
    expect(decideView([{ status: "Pending", paymentMethod: "COD" }])).toBe("success");
  });

  it("one placed order is enough when a session made several", () => {
    expect(
      decideView([
        { status: "Cancelled", paymentMethod: "Cash on Delivery" },
        { status: "Paid", paymentMethod: "Credit Card" },
      ]),
    ).toBe("success");
  });

  it("a cash order and a card order in one session are each read by their own method", () => {
    // The card row is still waiting, the cash row is placed: the buyer did place one.
    expect(
      decideView([
        { status: "pending_payment", paymentMethod: "Credit Card" },
        { status: "Pending", paymentMethod: "Cash on Delivery" },
      ]),
    ).toBe("success");
  });
});

describe("the success sentence", () => {
  it("promises no future payment for a cash order that already reads Paid", () => {
    const copy = successCopy({ status: "Paid", paymentMethod: "Cash on Delivery" });
    expect(copy.title).toBe("Order Placed");
    // The buyer paid at the door; asking them to pay again on delivery is the worst
    // sentence this page can print.
    expect(copy.text).not.toMatch(/pay in cash when it is delivered/);
    expect(copy.text).toMatch(/already paid/);
  });

  it("promises no future payment on a Pending cash order either, because Pending is not unpaid", () => {
    // A courier can remit the cash on a delivered order without the status moving
    // (wallet.ts:251-278 records the money and :288-294 calls that normal before receipt
    // confirmation), so "you will pay in cash when it is delivered" tells a buyer who has
    // already handed the money over to hand it over again. Nothing the buyer's payload
    // carries proves the cash is still due, and the wallet's bookkeeping is not the
    // buyer's to read, so the stronger sentence cannot be earned - this case pins the
    // neutral one instead, and says why.
    const copy = successCopy({ status: "Pending", paymentMethod: "Cash on Delivery" });
    expect(copy.title).toBe("Order Placed");
    expect(copy.text).not.toMatch(/pay in cash when it is delivered/);
    expect(copy.text).toMatch(/cash-on-delivery order/);
    // Neutral in both directions: the page cannot tell whether the cash is still due, so
    // it may not say it is due and it may not say it has been paid either.
    expect(copy.text).not.toMatch(/already paid/);
  });

  it("keeps the card sentence for a card order", () => {
    const copy = successCopy({ status: "Paid", paymentMethod: "Credit Card" });
    expect(copy.title).toBe("Payment Successful");
    expect(copy.text).not.toMatch(/cash/);
  });

  it("chooses from the row that qualified, not from a cash sibling", () => {
    // decideView already says success here; the question this pins is WHICH row the
    // sentence comes from. The cancelled cash row did not make the screen a success.
    const orders = [
      { id: "a", status: "Cancelled", paymentMethod: "Cash on Delivery" },
      { id: "b", status: "Paid", paymentMethod: "Credit Card" },
    ];
    expect(decideView(orders)).toBe("success");
    const qualifier = placedOrder(orders);
    expect(qualifier?.id).toBe("b");
    expect(successCopy(qualifier).title).toBe("Payment Successful");
    expect(successCopy(qualifier).text).not.toMatch(/cash/);
  });

  it("chooses the cash sentence when the cash row is the one that qualified", () => {
    const orders = [
      { id: "a", status: "pending_payment", paymentMethod: "Credit Card" },
      { id: "b", status: "Pending", paymentMethod: "Cash on Delivery" },
    ];
    expect(placedOrder(orders)?.id).toBe("b");
    expect(successCopy(placedOrder(orders)).text).toMatch(/cash-on-delivery order/);
  });

  it("has no qualifier when nothing is placed", () => {
    expect(placedOrder([{ id: "a", status: "pending_payment", paymentMethod: "Credit Card" }])).toBeNull();
    expect(placedOrder([])).toBeNull();
  });
});

describe("the fold, when the column and the log disagree", () => {
  // The shape that reached a buyer: a card order whose column still reads Paid and whose
  // log ends with an admin cancellation. One list row carries both facts, and the screen
  // printed the success sentence from the column while the order's own page printed
  // "Cancelled" from the fold. The fold decides, because it is the one that read the log.
  const paidColumnCancelledLog = {
    id: "ord_split",
    status: "Paid",
    paymentMethod: "Credit Card",
    orderStage: "cancelled" as const,
  };

  it("does not call a cancelled order a success, whatever its column says", () => {
    expect(decideView([paidColumnCancelledLog])).toBe("unconfirmed");
    // And no row qualifies, so the success sentence has nothing to be chosen from and the
    // cart is not emptied for an order that was cancelled.
    expect(placedOrder([paidColumnCancelledLog])).toBeNull();
  });

  it("vetoes the cash arm the same way, since the column is stale there too", () => {
    expect(decideView([{ status: "Pending", paymentMethod: "Cash on Delivery", orderStage: "cancelled" }])).toBe(
      "unconfirmed",
    );
    expect(decideView([{ status: "Paid", paymentMethod: "Cash on Delivery", orderStage: "cancelled" }])).toBe(
      "unconfirmed",
    );
  });

  it("does not keep checking a cancelled order whose column is still waiting for the webhook", () => {
    // Nothing is coming for this order, so the settle window would spend its looks
    // learning what the fold already said.
    expect(
      decideView([{ status: "pending_payment", paymentMethod: "Credit Card", orderStage: "cancelled" }]),
    ).toBe("unconfirmed");
  });

  it("still reaches success on a normal paid row, because the fold cannot grant a success", () => {
    // The fold's stages say where the order's life stands, not whether the money landed:
    // a card order is in_progress from the redirect until it is delivered, so requiring a
    // positive word from the fold would refuse every just-paid order.
    expect(decideView([{ status: "Paid", paymentMethod: "Credit Card", orderStage: "in_progress" }])).toBe(
      "success",
    );
    expect(decideView([{ status: "Paid", paymentMethod: "Credit Card", orderStage: "completed" }])).toBe("success");
  });

  it("behaves exactly as before when the payload carries no stage at all", () => {
    // A payload older than the field, or a row the fold could not classify: the column is
    // the only truth an order without a readable history has, so it decides as it did.
    expect(decideView([{ status: "Paid", paymentMethod: "Credit Card" }])).toBe("success");
    expect(decideView([{ status: "pending_payment", paymentMethod: "Credit Card" }])).toBe("processing");
    expect(decideView([{ status: "Paid", paymentMethod: "Credit Card", orderStage: null }])).toBe("success");
  });

  it("qualifies a genuinely placed sibling rather than the cancelled row beside it", () => {
    const orders = [
      { id: "a", status: "Paid", paymentMethod: "Credit Card", orderStage: "cancelled" as const },
      { id: "b", status: "Paid", paymentMethod: "Credit Card", orderStage: "in_progress" as const },
    ];
    expect(decideView(orders)).toBe("success");
    expect(placedOrder(orders)?.id).toBe("b");
  });
});
