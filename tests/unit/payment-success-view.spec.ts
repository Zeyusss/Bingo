// The payment-success page may only call a payment successful when the server's
// order says so. A query string is not evidence: the page used to trust
// redirect_status=succeeded, empty the cart and throw confetti for a crafted or
// stale link, and a card order still waiting as pending_payment looked placed.
//
// The same rule now covers redirect_status=failed, which used to decide a failed
// view on its own, and ?method=cod, which used to decide whether a Pending order
// counted as placed. Neither is read any more; the page spec in
// tests/unit/payment-success-page.spec.tsx holds the rendered half.
import { decideView } from "../../apps/user-ui/src/app/(routes)/payment-success/view";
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
