import {
  REFUND_STATES,
  orderAfterCancel,
  refundLabel,
  refundLine,
  refundStatusOf,
} from "../../apps/user-ui/src/shared/refund-status";

const card = { paymentMethod: "Credit Card", status: "Cancelled" };

describe("refundStatusOf", () => {
  it("shows each of the three states the server records", () => {
    expect(refundStatusOf({ ...card, refundStatus: "refunded" })).toBe("refunded");
    expect(refundStatusOf({ ...card, refundStatus: "pending" })).toBe("pending");
    expect(refundStatusOf({ ...card, refundStatus: "manual" })).toBe("manual");
  });

  it("says nothing about a cash on delivery order, even when the row says manual", () => {
    // The dispute cancel path records refundStatus "manual" for a cash order
    // because the cash sits with the seller. Nothing was paid online, so a
    // refund line would be about money the buyer never sent.
    expect(refundStatusOf({ paymentMethod: "Cash on Delivery", status: "Cancelled", refundStatus: "manual" })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "COD", status: "Cancelled", refundStatus: "manual" })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "cash-on-delivery", status: "Cancelled", refundStatus: "pending" })).toBe(null);
  });

  it("shows the refund on a paid order, because a dashboard refund leaves it Paid", () => {
    // A refund made in Stripe sets refundStatus and never touches status, so
    // gating this on Cancelled hid the buyer's own refund from them.
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: "refunded" })).toBe("refunded");
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: "pending" })).toBe("pending");
  });

  it("says nothing when there is no refund recorded", () => {
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Pending", refundStatus: null })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: null })).toBe(null);
  });

  it("says nothing when the row carries no state it understands", () => {
    expect(refundStatusOf({ ...card, refundStatus: null })).toBe(null);
    // Row 538: "disputed" used to be in this list, which is how a chargeback in
    // flight stayed silent to the buyer. A state the server writes is not an
    // unknown state; an unknown state still says nothing.
    expect(refundStatusOf({ ...card, refundStatus: "disputed" })).toBe("disputed");
    expect(refundStatusOf({ ...card, refundStatus: "chargeback" })).toBe(null);
  });
});

describe("orderAfterCancel", () => {
  // The cancel response carries the refund outcome; the page must show the
  // refund line from it, so the buyer sees it the moment they cancel, not
  // after a reload.
  it("shows the pending line right after a cancel whose refund is still unconfirmed", () => {
    const paid = { paymentMethod: "Credit Card", status: "Paid", refundStatus: null };
    const cancelled = orderAfterCancel(paid, { refunded: false, pending: true });
    expect(cancelled.status).toBe("Cancelled");
    expect(refundStatusOf(cancelled)).toBe("pending");
  });

  it("shows the refunded line right after a cancel whose refund the provider accepted", () => {
    const paid = { paymentMethod: "Credit Card", status: "Paid", refundStatus: null };
    expect(refundStatusOf(orderAfterCancel(paid, { refunded: true }))).toBe("refunded");
  });

  it("shows the manual line right after a cancel the provider refused", () => {
    const paid = { paymentMethod: "Credit Card", status: "Paid", refundStatus: null };
    expect(refundStatusOf(orderAfterCancel(paid, { refunded: false, pending: false }))).toBe("manual");
  });

  it("still shows no line for a cash on delivery cancel", () => {
    const cod = { paymentMethod: "Cash on Delivery", status: "Pending", refundStatus: null };
    expect(refundStatusOf(orderAfterCancel(cod, undefined))).toBe(null);
  });
});

describe("the buyer-facing words", () => {
  it("never tells a buyer their money is on its way while it is still pending", () => {
    const line = refundLine("pending").toLowerCase();
    expect(line).toContain("confirming");
    expect(line).toContain("confirmed");
    expect(line).toContain("within a day");
    expect(line).not.toContain("has it");
    expect(line).not.toContain("settl");
    expect(line).not.toContain("clears");
    expect(line).not.toContain("has been refunded");
    expect(line).not.toContain("money is back");
    expect(line).not.toContain("on its way");
  });

  it("gives the refunded wait in business days, not a vague few days", () => {
    const line = refundLine("refunded").toLowerCase();
    expect(line).toContain("issued");
    expect(line).toContain("5 to 10 business days");
    expect(line).not.toContain("a few days");
  });

  it("promises the team reviews the manual case, not a mechanism", () => {
    const line = refundLine("manual").toLowerCase();
    expect(line).toContain("our team has been told");
    expect(line).toContain("review");
    expect(line).not.toContain("by hand");
    expect(line).not.toContain("right now");
  });

  it("tells a disputed buyer the bank is handling it, not that our team was told", () => {
    const line = refundLine("disputed") ?? "";
    expect(line).toMatch(/dispute/i);
    expect(line).not.toMatch(/team has been told/i);
  });

  it("does not tell a hand-pending buyer the automatic refund failed", () => {
    const line = refundLine("manual_pending") ?? "";
    expect(line).not.toMatch(/could not be refunded automatically/i);
    expect(line).toMatch(/waiting for our team to send it/i);
    expect(line).not.toMatch(/is being sent/i);
  });

  it("gives each state a distinct label for the list", () => {
    const labels = ["refunded", "pending", "manual"].map((s) => refundLabel(s as any));
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(["Refund issued", "Refund pending", "Refund needs review"]);
  });

  it("starts every line as a sentence that stands after the Refund: label", () => {
    for (const s of ["refunded", "pending", "manual"] as const) {
      const line = refundLine(s);
      expect(/^[A-Z]/.test(line)).toBe(true);
      expect(line.endsWith(".")).toBe(true);
    }
  });
});

describe("the states this module accepts", () => {
  it("gives every accepted state a line and a label", () => {
    for (const state of REFUND_STATES) {
      expect(refundLine(state)).toMatch(/^[A-Z].*\.$/);
      expect(refundLabel(state).length).toBeGreaterThan(0);
    }
  });
});
