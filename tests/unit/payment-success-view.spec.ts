// The payment-success page may only call a payment successful when the server's
// order says so. A query string is not evidence: the page used to trust
// redirect_status=succeeded, empty the cart and throw confetti for a crafted or
// stale link, and a card order still waiting as pending_payment looked placed.
import { decideView, viewFromParams } from "../../apps/user-ui/src/app/(routes)/payment-success/view";

describe("viewFromParams", () => {
  it("does not call a returned card payment a success on its own", () => {
    expect(viewFromParams("succeeded")).toBe("checking");
    expect(viewFromParams("processing")).toBe("checking");
  });

  it("shows a failed payment as failed without asking the server", () => {
    expect(viewFromParams("failed")).toBe("failed");
    expect(viewFromParams("requires_payment_method")).toBe("failed");
  });

  it("checks when the page is opened with no redirect_status at all", () => {
    expect(viewFromParams(null)).toBe("checking");
  });
});

describe("decideView", () => {
  it("a direct visit to a succeeded URL is not a success without a paid order", () => {
    expect(decideView([], false)).toBe("processing");
    expect(decideView([{ status: "pending_payment" }], false)).toBe("processing");
    expect(decideView([{ status: "Pending" }], false)).toBe("unconfirmed");
    expect(decideView([{ status: "Cancelled" }], false)).toBe("unconfirmed");
  });

  it("a card order is a success only once it is Paid", () => {
    expect(decideView([{ status: "Paid" }], false)).toBe("success");
  });

  it("a cash order is placed as Pending, and paid when settled at the door", () => {
    expect(decideView([{ status: "Pending" }], true)).toBe("success");
    expect(decideView([{ status: "Paid" }], true)).toBe("success");
    expect(decideView([{ status: "pending_payment" }], true)).toBe("processing");
    expect(decideView([{ status: "Cancelled" }], true)).toBe("unconfirmed");
  });

  it("a cash redirect with no order is not a success", () => {
    expect(decideView([], true)).toBe("unconfirmed");
  });

  it("one paid order is enough when a session made several", () => {
    expect(decideView([{ status: "Cancelled" }, { status: "Paid" }], false)).toBe("success");
  });
});
