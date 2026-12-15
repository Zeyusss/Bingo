// One rule for "what went back", so three screens cannot each invent one (row 913).
//
// The invariant is the row's own arithmetic: the figure printed must equal the amount the
// row's earning was netted by. netRevenueOf nets a "refunded" status by the cap whatever the
// marker says, every other row by what settled, and a reservation by nothing - so the
// reading is status-first, and each branch below is one of those arms.
import { refundedReading } from "@packages/utils/order-status";

describe("refundedReading", () => {
  it("answers with the cap on a refunded row with no marker", () => {
    expect(refundedReading({ refundStatus: "refunded", refundedMinor: 5000, refundSettledMinor: null })).toEqual({
      kind: "cap",
      refundedMinor: 5000,
    });
  });

  it("answers with the cap on a refunded row whose marker is below it", () => {
    // The status arm subtracts the cap whatever the marker says, so printing the marker
    // would show 200.00 beside an earning netted by 500.00.
    expect(refundedReading({ refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 20000 })).toEqual({
      kind: "cap",
      refundedMinor: 50000,
    });
  });

  it("answers nothing on a refunded row with no cap, rather than zero", () => {
    // The refundUnattributedAt shape: the money moved and nobody could place it, so there is
    // no figure this row can claim. A dash says that; 0.00 would say nothing went back.
    expect(refundedReading({ refundStatus: "refunded", refundedMinor: null, refundSettledMinor: null })).toEqual({
      kind: "none",
    });
  });

  it("answers nothing for a reservation on a status that does not claim the money went back", () => {
    expect(refundedReading({ refundStatus: "manual", refundedMinor: 20000, refundSettledMinor: null })).toEqual({
      kind: "none",
    });
  });

  it("answers with the settled figure on every other row", () => {
    expect(refundedReading({ refundStatus: "manual", refundedMinor: 50000, refundSettledMinor: 20000 })).toEqual({
      kind: "settled",
      refundedMinor: 20000,
    });
    expect(refundedReading({ refundSettledMinor: 20000 })).toEqual({ kind: "settled", refundedMinor: 20000 });
  });
});
