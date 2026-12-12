// What a row still owes is the cap less the money that settled against it. The cap
// is incremental for a case decision - what THIS decision still owes - and the
// settled marker is the order's whole history, so the marker alone charges the
// decision for refunds that went back before it existed (row 1300). The base the
// cap was written beside is what tells the two apart.
import {
  owedAgainstRecordedCapMinor,
  refundStillOwedMinor,
} from "../../packages/utils/order-status";

describe("what a row with a cap still owes", () => {
  it("owes the whole decision when the money went back before the decision", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
        refundSettledBaseMinor: 500_00,
      })
    ).toBe(300_00);
  });

  it("owes nothing when the money went back after the decision", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(0);
  });

  it("owes the decision less what settled since it was made", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 100_00,
      })
    ).toBe(200_00);
  });

  it("keeps a residual cap on the same arithmetic when the base is zero", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 0,
      })
    ).toBe(600_00);
  });

  it("prices a row written before the base existed exactly as it did before", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 300_00,
        refundSettledMinor: 500_00,
      })
    ).toBe(300_00);
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 800_00,
        refundSettledMinor: 500_00,
      })
    ).toBe(500_00);
  });

  it("ignores a base on a row that records no cap", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: null, 
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 100_00,
      })
    ).toBe(800_00);
  });

  it("owes nothing on a refunded or disputed order, base or no base", () => {
    const row = {
      total: 1000,
      refundOwedMinor: 300_00,
      refundSettledMinor: 100_00,
      refundSettledBaseMinor: 0,
    };
    expect(refundStillOwedMinor({ ...row, refundStatus: "refunded" })).toBe(0);
    expect(refundStillOwedMinor({ ...row, refundStatus: "disputed" })).toBe(0);
  });
});

// The shapes that made a wrong number rather than a missing one: a base outliving the
// cap it was written for, and a new cap written without its own base.
describe("a cap is priced against the marker it was written beside", () => {
  it("prices a cancellation made after a case was reopened and a refund settled", () => {
    // Card order, 1,000.00. A 300.00 decision while nothing had settled, so its base is
    // 0. The case is reopened, which clears the cap (and, on this build, the base with
    // it). A 200.00 provider refund settles. The order is then cancelled, which writes
    // 800.00 of cap - the whole order less what already went back - with the marker as
    // it stands, 200.00.
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(800_00);
    // The same row with the case's base left behind reads 600.00, and the buyer is sent
    // 200.00 short with nothing saying so. That is the number this pair of writes exists
    // to prevent, and it is why the base is cleared with the cap and rewritten with the
    // next one.
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "pending",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 0,
      })
    ).toBe(600_00);
  });

  it("prices a rewritten cap from its own base, not the one before it", () => {
    expect(
      refundStillOwedMinor({
        total: 1000,
        refundStatus: "manual",
        refundOwedMinor: 800_00,
        refundSettledMinor: 200_00,
        refundSettledBaseMinor: 200_00,
      })
    ).toBe(800_00);
  });
});

// A row with no refund event on it has no obligation, and that is a different fact
// from a queued row whose writer recorded no cap. Null is what the column holds for an
// order no refund path has touched, and one writer uses it deliberately: the lost
// chargeback at order-cancel.ts:200-208 writes "no refund status, no owed amount"
// because the bank already returned the payment. Reading both shapes as a cap of the
// whole order is what made a seller's payments tile add up to the sum of every healthy
// paid order.
describe("a row with no refund obligation at all", () => {
  it("owes nothing on a paid order no refund path has touched", () => {
    expect(refundStillOwedMinor({ total: 900, refundStatus: null, refundOwedMinor: null })).toBe(0);
  });

  it("owes nothing when the lost chargeback said the cancellation owes nothing", () => {
    // The writer's own reasoning, as its comment puts it: the bank already returned this
    // payment, so the cancellation owes nothing - no refund status, no owed amount.
    expect(
      refundStillOwedMinor({
        total: 900,
        refundStatus: null,
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundSettledMinor: 0,
      })
    ).toBe(0);
  });

  it("owes nothing on a row that has no total either", () => {
    expect(refundStillOwedMinor({ refundStatus: null })).toBe(0);
  });

  it("still caps at the order on a queued row whose writer recorded no cap", () => {
    // The fallback this clause must not swallow: a refund is queued, so an obligation
    // exists, and the whole order is what a person would owe if the retries stop helping.
    expect(refundStillOwedMinor({ total: 1000, refundStatus: "pending", refundOwedMinor: null })).toBe(
      100_000
    );
    expect(refundStillOwedMinor({ total: 1000, refundStatus: "manual" })).toBe(100_000);
    expect(refundStillOwedMinor({ total: 1000, refundStatus: "manual_pending" })).toBe(100_000);
  });

  it("answers the cap on a statusless row that somehow carries one", () => {
    expect(refundStillOwedMinor({ total: 1000, refundStatus: null, refundOwedMinor: 300_00 })).toBe(
      300_00
    );
    expect(refundStillOwedMinor({ refundStatus: null, refundOwedMinor: 300_00 })).toBe(300_00);
  });

  it("keeps answering zero on a refunded or disputed row", () => {
    expect(refundStillOwedMinor({ total: 1000, refundStatus: "refunded", refundOwedMinor: 300_00 })).toBe(0);
    expect(refundStillOwedMinor({ total: 1000, refundStatus: "disputed", refundOwedMinor: 300_00 })).toBe(0);
  });
});

// The split exists because one caller needs the arithmetic without the status gate, and
// another needs to know whether the row RECORDS a debt at all. Both were one function
// until the reconciliation clear asked the wrong question of it (row: the buyer card and
// the clear on a partly settled loss).
describe("the arithmetic without the status gate", () => {
  it("answers the same as the gated reader on a row that records a cap", () => {
    const row = {
      total: 300,
      refundStatus: "manual",
      refundOwedMinor: 300_00,
      refundSettledMinor: 200_00,
    };
    expect(owedAgainstRecordedCapMinor(row)).toBe(100_00);
    expect(refundStillOwedMinor(row)).toBe(100_00);
  });

  it("answers on a row the gate zeroes, which is why the clear asks it", () => {
    // A status flipped to "refunded" with the debt left on the row: the gate answers zero
    // because the refund is done, and the clear still has to see the debt.
    const row = {
      total: 300,
      refundStatus: "refunded",
      refundOwedMinor: 300_00,
      refundSettledMinor: 200_00,
    };
    expect(owedAgainstRecordedCapMinor(row)).toBe(100_00);
    expect(refundStillOwedMinor(row)).toBe(0);
  });

  it("records no debt when no cap was recorded, where the gated reader falls back to the order", () => {
    // The gated reader answers "what might a person still have to send", so a row whose
    // writer recorded no cap caps at the order itself. The clear asks "does this row
    // record a debt", and a column nobody wrote records none - without this every decided
    // row read as owing its whole total and the clear stopped naming the status it found.
    const row = { total: 300, refundStatus: "pending", refundedMinor: 300_00 };
    expect(owedAgainstRecordedCapMinor(row)).toBe(0);
    expect(refundStillOwedMinor(row)).toBe(300_00);
  });

  it("subtracts from the base, which the answer would change without", () => {
    // The discriminating shape: cap 150, base 100, marker 200. Based, what settled since
    // the cap was written is 100 and the answer is 50. Without the base the legacy
    // fallback is min(150, 300 - 200) = 100 - so this case can tell the two formulas
    // apart, where cap 100 / base 200 / marker 240 cannot (both give 100).
    const based = {
      total: 300,
      refundStatus: "manual",
      refundOwedMinor: 150_00,
      refundSettledMinor: 200_00,
      refundSettledBaseMinor: 100_00,
    };
    expect(owedAgainstRecordedCapMinor(based)).toBe(50_00);
    const { refundSettledBaseMinor, ...withoutBase } = based;
    expect(refundSettledBaseMinor).toBe(100_00);
    expect(owedAgainstRecordedCapMinor(withoutBase)).toBe(100_00);
  });

  it("answers the same on the cap and base the current expiry writer records", () => {
    // settle-pending-refund.ts computes the debt first (:313) and writes it with the marker it
    // stood at as the base (:519-524): 100.00 owed, base 200.00, marker 200.00. The base is what
    // stops a settle that lands after the decision being subtracted a second time, so the cap is
    // the answer here and the arithmetic must not take the earlier refund off twice.
    const row = {
      total: 300,
      refundStatus: "manual",
      refundOwedMinor: 100_00,
      refundSettledMinor: 200_00,
      refundSettledBaseMinor: 200_00,
    };
    expect(owedAgainstRecordedCapMinor(row)).toBe(100_00);
    expect(refundStillOwedMinor(row)).toBe(100_00);
  });

  it("keeps the base arithmetic for a cap written beside a marker", () => {
    const row = {
      total: 1000,
      refundStatus: "manual",
      refundOwedMinor: 300_00,
      refundSettledMinor: 500_00,
      refundSettledBaseMinor: 500_00,
    };
    expect(owedAgainstRecordedCapMinor(row)).toBe(300_00);
  });
});
