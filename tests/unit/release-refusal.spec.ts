// The words the admin queue puts on a held order, tested without a browser.
//
// The three fields the release writes are facts; what an operator reads is a
// sentence plus the code, the case and the moment, and that is all this file
// decides. It must never turn an absence into a claim - a row with no case id
// prints no case, a row with no date prints no date - and it must never put a
// machine code where the operator needs to know what they can do.
import {
  RELEASE_REFUSAL_UNKNOWN_SENTENCE,
  RELEASE_REFUSED_EARNING_UNKNOWN,
  RELEASE_REFUSED_FEE_ABOVE_KEPT,
  hasReleaseRefusal,
  isKnownReleaseRefusalReason,
  releaseRefusalCase,
  releaseRefusalOrderLabel,
  releaseRefusalOrigin,
  releaseRefusalSentence,
  releaseRefusalWhen,
} from "../../packages/utils/release-refusal";

describe("whether an order's release was refused", () => {
  it("is true when the row carries a reason, which is what the release writes", () => {
    expect(hasReleaseRefusal({ releaseRefusedReason: RELEASE_REFUSED_EARNING_UNKNOWN })).toBe(true);
  });

  it("is false when the row carries nothing, an empty string or only spaces", () => {
    expect(hasReleaseRefusal(null)).toBe(false);
    expect(hasReleaseRefusal(undefined)).toBe(false);
    expect(hasReleaseRefusal({})).toBe(false);
    expect(hasReleaseRefusal({ releaseRefusedReason: null })).toBe(false);
    expect(hasReleaseRefusal({ releaseRefusedReason: "" })).toBe(false);
    expect(hasReleaseRefusal({ releaseRefusedReason: "   " })).toBe(false);
  });
});

describe("the reason in words", () => {
  it("says what has to happen for the one reason a person is asked to settle", () => {
    const sentence = releaseRefusalSentence("earning_unknown");

    expect(sentence).toContain("seller's earning");
    expect(sentence).toContain("no platform fee");
    // The token is not what an operator reads.
    expect(sentence).not.toContain("earning_unknown");
    expect(isKnownReleaseRefusalReason("earning_unknown")).toBe(true);
  });

  // Two branches write a refusal a person has to settle, and they are different
  // orders to go and fix: one has no fee recorded, the other has a fee bigger than
  // what the order kept. One sentence covered both and sent an operator looking for
  // a missing fee on an order that has one.
  it("says the fee is bigger than what the order kept, rather than that no fee is recorded", () => {
    const sentence = releaseRefusalSentence(RELEASE_REFUSED_FEE_ABOVE_KEPT);

    expect(sentence).toContain("larger than the amount the order kept");
    expect(sentence).not.toContain("no platform fee");
    expect(sentence).not.toContain("earning_unknown");
    expect(isKnownReleaseRefusalReason(RELEASE_REFUSED_FEE_ABOVE_KEPT)).toBe(true);
  });

  // The shipped line printed the token as the sentence:
  // "The release was refused: release_refused_because_...". That put a code where
  // a person needs to know whether they can act, and it did not say the one thing
  // the screen actually knows - that it has no sentence for this reason.
  it("says the screen does not recognise an unknown reason, instead of printing its code as the reason", () => {
    const token = "release_refused_because_the_platform_fee_was_never_recorded";

    const sentence = releaseRefusalSentence(token);

    expect(sentence).toBe(RELEASE_REFUSAL_UNKNOWN_SENTENCE);
    expect(sentence).toBe(
      "Refused for a reason this screen does not recognise yet, so no control on this screen releases the money.",
    );
    expect(sentence).not.toContain(token);
    expect(sentence).not.toContain("release_refused");
    expect(isKnownReleaseRefusalReason(token)).toBe(false);
  });

  it("says nothing when the row carries no reason", () => {
    expect(releaseRefusalSentence(null)).toBe("");
    expect(releaseRefusalSentence("  ")).toBe("");
  });
});

describe("the code, the case and the moment", () => {
  it("keeps an unknown reason diagnosable by putting its code on the origin line", () => {
    const origin = releaseRefusalOrigin({
      releaseRefusedReason: "fee_marker_missing",
      releaseRefusedCaseId: "6512a1b2c3d4e5f607182990",
      releaseRefusedAt: new Date("2026-12-08T12:00:00Z"),
    });

    expect(origin).toMatch(/^code: fee_marker_missing - case #182990 - 8 Dec 2026/);
  });

  it("leaves the code off a reason the sentence already explains", () => {
    const origin = releaseRefusalOrigin({
      releaseRefusedReason: RELEASE_REFUSED_EARNING_UNKNOWN,
      releaseRefusedCaseId: "6512a1b2c3d4e5f607182944",
      releaseRefusedAt: new Date("2026-12-08T12:00:00Z"),
    });

    expect(origin).toMatch(/^case #182944 - 8 Dec 2026/);
    expect(origin).not.toContain("earning_unknown");
    expect(origin).not.toContain("code:");
  });

  it("prints the tail the order tables print, in the same six characters", () => {
    expect(releaseRefusalCase("6512a1b2c3d4e5f607182944")).toBe("case #182944");
  });

  it("prints no case when the row does not name one", () => {
    expect(releaseRefusalCase(null)).toBe("");
    expect(releaseRefusalCase("")).toBe("");
    expect(releaseRefusalCase("   ")).toBe("");
  });

  it("formats the moment a person can read", () => {
    const printed = releaseRefusalWhen(new Date("2026-12-08T12:00:00Z"));

    expect(printed).toMatch(/8 Dec 2026/);
    expect(printed).toMatch(/\d{1,2}:\d{2}/);
  });

  it("prints nothing rather than a made-up date", () => {
    expect(releaseRefusalWhen(null)).toBe("");
    expect(releaseRefusalWhen(undefined)).toBe("");
    expect(releaseRefusalWhen("not a date")).toBe("");
  });

  it("says only what the row holds", () => {
    expect(releaseRefusalOrigin({ releaseRefusedCaseId: "6512a1b2c3d4e5f607182944" })).toBe(
      "case #182944",
    );
    expect(releaseRefusalOrigin({ releaseRefusedAt: new Date("2026-12-08T12:00:00Z") })).toMatch(
      /^8 Dec 2026/,
    );
    expect(releaseRefusalOrigin({})).toBe("");
  });
});

describe("the order the line belongs to", () => {
  it("prints the id the queue's own column prints", () => {
    expect(releaseRefusalOrderLabel("6512a1b2c3d4e5f607182901")).toBe("#182901");
  });

  it("prints nothing when the row has no id", () => {
    expect(releaseRefusalOrderLabel(null)).toBe("");
    expect(releaseRefusalOrderLabel("  ")).toBe("");
  });
});
