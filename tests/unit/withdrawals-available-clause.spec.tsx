import { explainAvailable } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

/**
 * The clause names ONE bucket, and which one is a judgement, not an accident: a seller whose
 * available figure is lower than they expected gets the bucket that took the most, and a tie
 * goes to the hold because nothing else on the page mentions it.
 */
const none = {
  heldMinor: 0,
  awaitingRemittanceMinor: 0,
  pendingReleaseMinor: 0,
  withdrawnMinor: 0,
};

describe("explainAvailable", () => {
  it("names nothing when every bucket is zero", () => {
    expect(explainAvailable(none)).toBeNull();
  });

  it("names the hold when a case is holding money", () => {
    expect(explainAvailable({ ...none, heldMinor: 18000 })).toEqual({
      bucket: "held",
      amountMinor: 18000,
    });
  });

  it("names cash a courier has not remitted", () => {
    expect(explainAvailable({ ...none, awaitingRemittanceMinor: 45000 })).toEqual({
      bucket: "awaitingRemittance",
      amountMinor: 45000,
    });
  });

  it("names earnings whose release has not come round", () => {
    expect(explainAvailable({ ...none, pendingReleaseMinor: 30000 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 30000,
    });
  });

  it("names a payout already made", () => {
    expect(explainAvailable({ ...none, withdrawnMinor: 90000 })).toEqual({
      bucket: "withdrawn",
      amountMinor: 90000,
    });
  });

  it("names the larger of two non-zero buckets instead of concatenating them", () => {
    expect(explainAvailable({ ...none, heldMinor: 5000, pendingReleaseMinor: 30000 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 30000,
    });
  });

  it("breaks a tie in favour of the hold, the one bucket nothing else on the page mentions", () => {
    expect(explainAvailable({ ...none, withdrawnMinor: 12000, heldMinor: 12000 })).toEqual({
      bucket: "held",
      amountMinor: 12000,
    });
    expect(
      explainAvailable({ ...none, withdrawnMinor: 12000, awaitingRemittanceMinor: 12000 }),
    ).toEqual({ bucket: "awaitingRemittance", amountMinor: 12000 });
  });

  it("treats a negative or unusable amount as nothing to name", () => {
    expect(
      explainAvailable({
        heldMinor: -500,
        awaitingRemittanceMinor: Number.NaN,
        pendingReleaseMinor: 0,
        withdrawnMinor: 0,
      }),
    ).toBeNull();
  });
});
