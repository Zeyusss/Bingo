// Row 1189. A stamp on an order is one of four facts about money, and until this row the
// only thing that said which one was the sentence written beside it: every reader compared
// that sentence, trimmed and exact. An edit to a sentence then moved rows between families
// without a writer changing - the capture guard stopped asking the provider, the
// lost-chargeback close matched nothing, a won dispute cleared nothing.
//
// The kind is written with the sentence and the readers read the kind. These cases pin the
// fallback's properties one at a time, because "the kind decides, the sentence is the
// fallback" is four rules and each of them can be dropped on its own.
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
  RECONCILIATION_KINDS,
  RECONCILIATION_REASON_BY_KIND,
  disputeStampWhere,
  isCompletionRefusedReconciliation,
  isDisputeReconciliation,
  isLostClaimReconciliation,
  isStrandedPaymentReconciliation,
  reconciliationKindOf,
} from "@packages/utils/reconciliation-reason";
import { lostChargebackCloseable } from "@packages/utils/reconciliation-chargeback";

describe("the kind a stamp carries", () => {
  it("has one sentence per kind, and no kind without one", () => {
    // The table's composition is pinned, not just the loop below: a table that lost a row
    // would make every case under it pass over fewer kinds.
    expect([...RECONCILIATION_KINDS].sort()).toEqual([
      "cancelled_after_payment",
      "completion_refused",
      "dispute",
      "lost_claim",
      "payment_unconfirmed_at_expiry",
      "provider_unreachable_at_expiry",
      "stranded_payment",
    ]);
    expect(Object.keys(RECONCILIATION_REASON_BY_KIND).sort()).toEqual([...RECONCILIATION_KINDS].sort());
    // The sentences are distinct - seven of them, since the paid-intent arm added the cancelled-after-payment one. Two
    // kinds sharing one would make the sentence ambiguous on every row stamped before the
    // kind existed, which is the state the fallback exists for.
    expect(new Set(Object.values(RECONCILIATION_REASON_BY_KIND)).size).toBe(7);
  });

  it("classifies each of the four sentences as itself", () => {
    expect(reconciliationKindOf({ reconciliationReason: DEFAULT_RECONCILIATION_REASON })).toBe(
      "stranded_payment",
    );
    expect(reconciliationKindOf({ reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON })).toBe(
      "lost_claim",
    );
    expect(reconciliationKindOf({ reconciliationReason: DISPUTE_RECONCILIATION_REASON })).toBe("dispute");
    expect(
      reconciliationKindOf({ reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON }),
    ).toBe("completion_refused");
  });

  it("lets the kind decide when the sentence has since been edited", () => {
    // The whole point: the sentence is history, and history can be rewritten.
    expect(
      reconciliationKindOf({
        reconciliationKind: "completion_refused",
        reconciliationReason: "An older wording of the same fact.",
      }),
    ).toBe("completion_refused");
    expect(
      reconciliationKindOf({
        reconciliationKind: "completion_refused",
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      }),
    ).toBe("completion_refused");
    expect(reconciliationKindOf({ reconciliationKind: "dispute", reconciliationReason: "" })).toBe(
      "dispute",
    );
  });

  it("falls back to the sentence when the kind is absent, which is every row stamped before this", () => {
    expect(reconciliationKindOf({ reconciliationReason: DISPUTE_RECONCILIATION_REASON })).toBe("dispute");
    expect(reconciliationKindOf({ reconciliationReason: null })).toBe(null);
    expect(reconciliationKindOf({})).toBe(null);
    expect(reconciliationKindOf(null)).toBe(null);
    expect(reconciliationKindOf(undefined)).toBe(null);
  });

  it("falls back to the sentence when the kind is a value this code does not know", () => {
    // A typo in a writer must not make a row unclassifiable while its sentence is right.
    expect(
      reconciliationKindOf({
        reconciliationKind: "completion-refused",
        reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
      }),
    ).toBe("completion_refused");
  });

  it("is null when neither field says, and every predicate is then false", () => {
    const stamp = { reconciliationKind: null, reconciliationReason: "Something a person typed." };
    expect(reconciliationKindOf(stamp)).toBe(null);
    expect(isDisputeReconciliation(stamp)).toBe(false);
    expect(isLostClaimReconciliation(stamp)).toBe(false);
    expect(isCompletionRefusedReconciliation(stamp)).toBe(false);
    expect(isStrandedPaymentReconciliation(stamp)).toBe(false);
  });

  it("trims, and only trims", () => {
    expect(
      reconciliationKindOf({ reconciliationReason: `  ${COMPLETION_REFUSED_RECONCILIATION_REASON}\n` }),
    ).toBe("completion_refused");
    expect(reconciliationKindOf({ reconciliationKind: "  dispute  " })).toBe("dispute");
    // A sentence that merely starts with a known one is not that one: a prefix match is a
    // guess, and the two directions of a wrong guess cost different money.
    expect(
      reconciliationKindOf({
        reconciliationReason: `${COMPLETION_REFUSED_RECONCILIATION_REASON} A person added a note.`,
      }),
    ).toBe(null);
  });

  it("puts each predicate on its own kind and no other", () => {
    const stamps = [
      { reconciliationKind: "stranded_payment" },
      { reconciliationKind: "lost_claim" },
      { reconciliationKind: "dispute" },
      { reconciliationKind: "completion_refused" },
    ];
    const checks = [
      isStrandedPaymentReconciliation,
      isLostClaimReconciliation,
      isDisputeReconciliation,
      isCompletionRefusedReconciliation,
    ];
    // Every predicate against every kind: four predicates that all returned true on
    // "completion_refused" would pass a per-kind test written the other way round.
    expect(stamps.map((stamp) => checks.map((check) => check(stamp)))).toEqual([
      [true, false, false, false],
      [false, true, false, false],
      [false, false, true, false],
      [false, false, false, true],
    ]);
  });
});

describe("the where that finds a stamp a chargeback wrote", () => {
  it("asks for the kind, and for the sentence only where the kind is absent", () => {
    // Pinned literally, arm by arm. The two absent arms are not the same question: `null`
    // matches a field present and null, and `isSet: false` asks for one that is missing.
    // Which of the two a connector treats as the same is its rule, so both are asked.
    expect(disputeStampWhere()).toEqual({
      OR: [
        { reconciliationKind: "dispute" },
        { reconciliationKind: null, reconciliationReason: DISPUTE_RECONCILIATION_REASON },
        {
          reconciliationKind: { isSet: false },
          reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        },
        {
          reconciliationKind: { notIn: [...RECONCILIATION_KINDS] },
          reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        },
      ],
    });
  });

  it("never matches on the sentence alone", () => {
    // A fourth arm on the sentence by itself would clear an order stamped for a released
    // stock whose sentence an old edit had replaced with this one - and clearing that stamp
    // leaves an abandoned order unstamped and unrefunded, for the intent sweep to pay a
    // refund the dispute system just decided the buyer was not owed.
    const arms = disputeStampWhere().OR;
    for (const arm of arms) {
      expect(Object.keys(arm)).toContain("reconciliationKind");
    }
  });
});

describe("a dispute reader with a kind", () => {
  const paid = { status: "Paid", refundStatus: null, refundedMinor: 0 };

  it("closes on the kind even when the sentence was rewritten", () => {
    const check = lostChargebackCloseable({
      ...paid,
      reconciliationKind: "dispute",
      reconciliationReason: "An older wording of the chargeback sentence.",
    });
    expect(check.ok).toBe(true);
  });

  it("refuses a row the sentence calls a dispute when the kind says another family", () => {
    // The kind decides. Without this, a stock stamp whose sentence an old edit replaced
    // with the dispute one would be closable as a chargeback loss.
    const check = lostChargebackCloseable({
      ...paid,
      reconciliationKind: "stranded_payment",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.reason).toContain("was not written by a chargeback");
  });

  it("still closes a row stamped before the kind existed, on its sentence", () => {
    expect(lostChargebackCloseable({ ...paid, reconciliationReason: DISPUTE_RECONCILIATION_REASON }).ok).toBe(
      true,
    );
  });
});
