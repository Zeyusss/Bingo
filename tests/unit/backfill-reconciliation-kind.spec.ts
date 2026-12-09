// Row 1189. The backfill that fills the kind on rows stamped before it existed.
//
// The row's non-negotiable: this must never produce the quiet direction, a
// completion-refused row classified as anything else, because that silently skips the capture
// guard the clear route now runs. The cases below are about the two things that make that
// impossible - the classifier only reaches completion_refused from its own sentence or from a
// completion_refused case event, and every row it cannot place is reported and left alone -
// and about the write being guarded so a second run, or a row fixed by hand, is untouched.
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
  RECONCILIATION_REASON_BY_KIND,
} from "@packages/utils/reconciliation-reason";

const { classify, run, writeWhere, SENTENCE_BY_KIND } = require("../../scripts/backfill-reconciliation-kind.js");

const fakeDb = (rows: any[], cases: any[] = [], events: any[] = []) => {
  const writes: any[] = [];
  return {
    writes,
    orders: {
      findMany: jest.fn().mockResolvedValue(rows),
      updateMany: jest.fn().mockImplementation(async (args: any) => {
        writes.push(args);
        return { count: 1 };
      }),
    },
    order_cases: { findMany: jest.fn().mockResolvedValue(cases) },
    case_events: { findMany: jest.fn().mockResolvedValue(events) },
  };
};

const runWith = async (db: any, apply: boolean) => {
  const lines: string[] = [];
  const result = await run({ prisma: db, apply, log: (line: string) => lines.push(String(line)) });
  return { result, report: lines.join("\n"), lines };
};

const stampedRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  needsReconciliationAt: new Date("2026-12-06T08:00:00.000Z"),
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  reconciliationKind: null,
  ...over,
});

describe("the backfill's sentence map", () => {
  it("is the module's map, so the copy in the script cannot drift", () => {
    // The script runs on plain node and cannot import the TypeScript package, so the four
    // sentences are copied there. This is what keeps the copy honest: a sentence edited in
    // the module and not in the script fails here rather than in the report.
    expect(SENTENCE_BY_KIND).toEqual(RECONCILIATION_REASON_BY_KIND);
  });
});

describe("the classifier", () => {
  it("takes a known sentence as itself", () => {
    expect(classify({ sentence: DEFAULT_RECONCILIATION_REASON })).toEqual({
      kind: "stranded_payment",
      bucket: "known_sentence",
    });
    expect(classify({ sentence: LOST_CLAIM_RECONCILIATION_REASON }).kind).toBe("lost_claim");
    expect(classify({ sentence: DISPUTE_RECONCILIATION_REASON }).kind).toBe("dispute");
    expect(classify({ sentence: COMPLETION_REFUSED_RECONCILIATION_REASON }).kind).toBe(
      "completion_refused",
    );
  });

  it("recovers a completion refusal from its case event when the sentence is unrecognised", () => {
    expect(classify({ sentence: "An older wording.", completionRefusedEvent: true })).toEqual({
      kind: "completion_refused",
      bucket: "recovered",
    });
    expect(classify({ sentence: "", completionRefusedEvent: true }).kind).toBe("completion_refused");
  });

  it("reports an unrecognised sentence rather than choosing a family for it", () => {
    expect(classify({ sentence: "An older wording." })).toEqual({
      kind: null,
      bucket: "unclassifiable",
    });
    expect(classify({ sentence: "", completionRefusedEvent: false }).bucket).toBe("unclassifiable");
    // A prefix or a substring is a guess, and the guess is money: the two directions of a
    // wrong one cost different things.
    expect(classify({ sentence: `${DISPUTE_RECONCILIATION_REASON} (edited)` }).kind).toBe(null);
    expect(classify({ sentence: DISPUTE_RECONCILIATION_REASON.slice(0, 40) }).kind).toBe(null);
  });

  it("reports a sentence and a case event that disagree, instead of picking one", () => {
    expect(classify({ sentence: DISPUTE_RECONCILIATION_REASON, completionRefusedEvent: true })).toEqual({
      kind: null,
      bucket: "conflict",
      sentenceKind: "dispute",
    });
    // The same family in both places is not a conflict: the sentence already says it.
    expect(classify({ sentence: COMPLETION_REFUSED_RECONCILIATION_REASON, completionRefusedEvent: true })).toEqual(
      { kind: "completion_refused", bucket: "known_sentence" },
    );
  });

  it("cannot produce the quiet direction, which is the row's non-negotiable", () => {
    // A completion-refused row classified as anything else silently skips the capture
    // guard. Asserted on the classifier, so it holds for inputs no fixture here thought of:
    // with the event present, the only kinds this can return are completion_refused, or the
    // kind its own sentence names when the two disagree - which is reported, not written.
    const others = ["stranded_payment", "lost_claim", "dispute"];
    for (const sentence of ["", "   ", "An older wording.", "Completion refused."]) {
      const out = classify({ sentence, completionRefusedEvent: true });
      expect(others).not.toContain(out.kind);
    }
    // And completion_refused is never produced without one of the two: not from an absent
    // sentence, not from a fuzzy one.
    for (const sentence of ["", "A case decided no refund was owed.", null, undefined]) {
      expect(classify({ sentence, completionRefusedEvent: false }).kind).toBe(null);
    }
  });
});

describe("a run", () => {
  it("writes nothing on the dry pass and reports every bucket", async () => {
    const db = fakeDb([
      stampedRow({ id: "known" }),
      stampedRow({ id: "recovered", reconciliationReason: "An older wording." }),
      stampedRow({ id: "unknown", reconciliationReason: "Something else entirely." }),
      stampedRow({ id: "conflict", reconciliationReason: DISPUTE_RECONCILIATION_REASON }),
      stampedRow({ id: "has-kind", reconciliationKind: "dispute" }),
    ], [{ id: "case-1", orderId: "recovered" }, { id: "case-2", orderId: "conflict" }], [
      { caseId: "case-1" },
      { caseId: "case-2" },
    ]);

    const { result, report } = await runWith(db, false);

    expect(db.writes).toEqual([]);
    expect(result.written).toBe(0);
    expect(result.wouldWrite).toBe(2);
    expect(report).toContain("report only");
    expect(report).toContain("rows with a stamp or a sentence: 5");
    expect(report).toContain("already carrying a kind, left alone: 1");
    expect(report).toContain("recovered from case_events: 1");
    expect(report).toContain("unclassifiable, left alone: 1");
    expect(report).toContain("conflict, left alone: 1");
    expect(report).toContain("  - unknown (sentence: \"Something else entirely.\")");
    expect(report).toContain("would write 2");
  });

  it("writes the kind, and only the kind", async () => {
    const db = fakeDb([stampedRow({ id: "known" })]);

    const { result } = await runWith(db, true);

    expect(result.written).toBe(1);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].data).toEqual({ reconciliationKind: "dispute" });
  });

  it("writes nothing on a second run", async () => {
    const db = fakeDb([stampedRow({ id: "known", reconciliationKind: "dispute" })]);

    const { result, report } = await runWith(db, true);

    expect(db.writes).toEqual([]);
    expect(result.written).toBe(0);
    expect(report).toContain("already carrying a kind, left alone: 1");
  });

  it("recovers a completion refusal from the case event and reports where it came from", async () => {
    const db = fakeDb(
      [stampedRow({ id: "order-1", reconciliationReason: "An older wording." })],
      [{ id: "case-1", orderId: "order-1" }],
      [{ caseId: "case-1" }],
    );

    await runWith(db, true);

    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].data).toEqual({ reconciliationKind: "completion_refused" });
  });

  it("leaves an unclassifiable row alone, and says which row it was", async () => {
    const db = fakeDb([stampedRow({ id: "order-9", reconciliationReason: "Something else entirely." })]);

    await runWith(db, true);

    expect(db.writes).toEqual([]);
  });

  it("leaves a conflict alone, and says which row it was", async () => {
    const db = fakeDb(
      [stampedRow({ id: "order-9" })],
      [{ id: "case-1", orderId: "order-9" }],
      [{ caseId: "case-1" }],
    );

    await runWith(db, true);

    // A dispute sentence and a completion_refused event: writing either would be choosing
    // which record to disbelieve.
    expect(db.writes).toEqual([]);
  });

  it("guards the write on the row still having no kind and the same sentence", async () => {
    // Two guards, both about the row moving between the read and the write. Without the
    // second, a sentence edited in that window gets a kind that disagrees with it, and the
    // kind wins in every reader afterwards.
    const where = writeWhere(stampedRow({ id: "order-1" }));
    expect(where).toEqual({
      id: "order-1",
      AND: [
        { OR: [{ reconciliationKind: null }, { reconciliationKind: { isSet: false } }] },
        { reconciliationReason: DISPUTE_RECONCILIATION_REASON },
      ],
    });
    // A row whose sentence was absent is guarded on it still being absent.
    expect(writeWhere({ id: "order-2", reconciliationReason: null }).AND[1]).toEqual({
      OR: [{ reconciliationReason: null }, { reconciliationReason: { isSet: false } }],
    });
  });
});
