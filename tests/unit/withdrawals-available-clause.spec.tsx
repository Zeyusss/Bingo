import { availableClauseOf, explainAvailable } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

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

describe("a payload that did not carry the pending-release figure", () => {
  // The verifier produced this by removing `pendingReleaseMinor` from the wallet payload: the
  // balance still read 94.80 - correct, it is the endpoint's own available figure - and the
  // sentence "3,460.80 is earned but not released yet" disappeared, replaced by the courier
  // remittance sentence. No NaN, no dash, no refusal: a different true fact took its place, and
  // 3,460.80 of unreleased earnings went unmentioned on the screen that exists to explain it.
  const absent = {
    heldMinor: 0,
    awaitingRemittanceMinor: 5000,
    pendingReleaseMinor: undefined,
    withdrawnMinor: 0,
  };

  it("refuses to rank the buckets rather than ranking a missing figure as zero", () => {
    expect(explainAvailable(absent)).toEqual({ bucket: "pendingReleaseUnread" });
  });

  it("does not let the remittance sentence stand in for it", () => {
    const explanation = explainAvailable(absent);

    // The larger bucket is not the explanation while one of the buckets cannot be read: naming
    // it is a true fact offered in place of the one the seller needs.
    expect(explanation).not.toEqual({ bucket: "awaitingRemittance", amountMinor: 5000 });
  });

  it("says the figure could not be read, and names no amount", () => {
    const sentence = availableClauseOf("pendingReleaseUnread", "");

    expect(sentence).toMatch(/could not be read/);
    expect(sentence).toMatch(/still waiting to be released/);
    // No figure, because the page has none to give: a number here would be invented.
    expect(sentence).not.toMatch(/\d/);
  });

  it("still ranks normally when the figure is there", () => {
    expect(explainAvailable({ ...absent, pendingReleaseMinor: 346080 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 346080,
    });
  });

  it("is reached from the page, which passes the figure through as absent", () => {
    // The module alone is not the fix: the page defaulted the figure to zero before calling it,
    // so the unread branch was unreachable - the same shape as the balance's own `?? 0`.
    const page = require("fs").readFileSync(
      require("path").join(
        __dirname,
        "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
      ),
      "utf8",
    ) as string;

    expect(page).toContain("pendingReleaseMinor: pendingReleaseMinorOf(wallet.data)");
    expect(page).not.toContain("pendingReleaseMinor: Number(wallet.data?.pendingReleaseMinor ?? 0)");
  });
});
