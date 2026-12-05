import {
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

  it("says nothing on an order that was not cancelled", () => {
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: "pending" })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Pending", refundStatus: null })).toBe(null);
  });

  it("says nothing when the row carries no state it understands", () => {
    expect(refundStatusOf({ ...card, refundStatus: null })).toBe(null);
    expect(refundStatusOf({ ...card, refundStatus: "disputed" })).toBe(null);
  });
});

describe("the buyer-facing words", () => {
  it("never tells a buyer their money is back while it is still pending", () => {
    const line = refundLine("pending").toLowerCase();
    expect(line).toContain("not settled");
    expect(line).toContain("will tell you when it clears");
    expect(line).not.toContain("has been refunded");
    expect(line).not.toContain("money is back");
  });

  it("promises the team took the manual case, not a mechanism", () => {
    const line = refundLine("manual").toLowerCase();
    expect(line).toContain("our team has been told");
    expect(line).not.toContain("by hand");
    expect(line).not.toContain("right now");
  });

  it("gives each state a distinct label for the list", () => {
    const labels = ["refunded", "pending", "manual"].map((s) => refundLabel(s as any));
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(["Refunded", "Refund pending", "Refund being handled"]);
  });
});
