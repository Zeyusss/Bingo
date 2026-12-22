// The ending-writers, derived from the fold's own arms.
//
// A hand list of "the kinds that end an order" drifts the moment someone adds a writer, and this
// codebase has the evidence: the S1 case's list omitted `receipt_confirmed` and
// `dispute_resolved`-cancelled, which are exactly the two kinds that end or rewrite an order from
// outside a list of endings. So this case does not keep a list that a person maintains against the
// arms. It reads `applyOrderEvent`'s switch, derives which kinds write an ending, and holds
// `ORDER_ENDING_KINDS` to that answer in both directions.
//
// Two populations, and neither is wrong: `ORDER_ENDING_KINDS` here is ENDINGS - kinds that end an
// order - while the illustrations in `order-axis-agrees-with-the-columns.spec.ts` are DIVERGENCE
// SHAPES, which include status rewrites that are not endings (`receipt_confirmed` writing Paid). A
// reader who finds a kind in one list and not the other is looking at two questions, not a mistake.
//
// Two failure modes it must not have, both of which are how a scan like this passes forever:
//   - it must red when a NEW writer appears, which is proved by adding a throwaway arm and watching
//     it red (see the cut's message);
//   - it must red when it matches NOTHING, because a shape change upstream would otherwise let it
//     report success over an empty set. The population case below is that guard.
import fs from "fs";
import path from "path";
import ts from "typescript";
import {
  ORDER_ENDING_KINDS,
  ORDER_EVENT_KINDS,
  deriveOrderState,
  isCancellationEvent,
  type StoredOrderEvent,
} from "@packages/utils/order-state";

const SOURCE = path.resolve(__dirname, "../../packages/utils/order-state.ts");

type Arm = { kind: string; text: string; writesAnEnding: boolean };

/** Every `case "<kind>":` clause of `applyOrderEvent`, with the text of its own statements. */
const armsOf = (): Arm[] => {
  const source = fs.readFileSync(SOURCE, "utf8");
  const file = ts.createSourceFile(SOURCE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const arms: Arm[] = [];

  // Scoped to `applyOrderEvent`: the module holds a second switch over `event.kind`
  // (`isCancellationEvent`), and a scan that read both would derive a set from two functions and
  // call it one answer.
  const fold = file.statements.find(
    (statement): statement is ts.VariableStatement =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some((d) => d.name.getText(file) === "applyOrderEvent"),
  );
  if (!fold) throw new Error("applyOrderEvent is not a variable declaration any more; the scan cannot read it");

  const visit = (node: ts.Node) => {
    if (
      ts.isSwitchStatement(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "kind"
    ) {
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        if (!ts.isStringLiteral(clause.expression)) continue;
        const text = clause.statements.map((s) => s.getText(file)).join("\n");
        arms.push({
          kind: clause.expression.text,
          text,
          // The two shapes an ending is written in: the flag the axis reads, and the status word
          // the column keeps. Either one ends the order.
          writesAnEnding: /wasCancelled:\s*true/.test(text) || /status:\s*CANCELLED/.test(text),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fold);
  return arms;
};

describe("the ending-writers, against the arms that write them", () => {
  it("names every arm that writes an ending, and no arm that does not", () => {
    const arms = armsOf();
    const derived = arms.filter((a) => a.writesAnEnding).map((a) => a.kind).sort();
    const listed = [...ORDER_ENDING_KINDS].sort();

    // Both directions in one comparison, so a missing entry and a stale one cannot pass: the left
    // side is what the code does, the right side is what the module says it does.
    expect(derived).toEqual(listed);
  });

  it("the fold and the module's own ending predicate cannot disagree about a kind", () => {
    // Two answers to "does this kind end an order": the arms this file derives, and
    // `isCancellationEvent`, which the writers ask before they write. Every kind in the vocabulary,
    // with the payload the two conditional arms need to reach their ending. A kind that gains an
    // ending in one place and not the other reds here, whichever side moved.
    const payload: Record<string, Record<string, unknown> | undefined> = {
      payment_expired: { refundAlreadyBack: true },
      dispute_resolved: { outcome: "cancelled" },
    };
    const disagreements: string[] = [];
    for (const kind of ORDER_EVENT_KINDS) {
      const state = deriveOrderState([
        { seq: 1, kind: "order_placed" },
        { seq: 2, kind: "payment_settled" },
        { seq: 3, kind, data: payload[kind] },
      ]);
      const foldSaysCancelled = state?.axis === "cancelled";
      const predicateSaysCancelled = isCancellationEvent({ kind, data: payload[kind] });
      if (foldSaysCancelled !== predicateSaysCancelled) {
        disagreements.push(`${kind}: fold ${foldSaysCancelled}, isCancellationEvent ${predicateSaysCancelled}`);
      }
    }
    expect(disagreements).toEqual([]);
    // And it read the whole vocabulary, so an empty loop cannot pass.
    expect(ORDER_EVENT_KINDS.length).toBeGreaterThan(25);
  });


  it("the parse and the fold agree about every kind, including a helper-written ending", () => {
    // The counterexample this closes: add a kind whose arm is `case "swept_closed": return
    // endTheOrder(state);`, where the helper returns `{ ...state, status: CANCELLED, wasCancelled:
    // true }`. The clause's own text holds neither `wasCancelled: true` nor `status: CANCELLED`, so
    // the parse omits it, the export omits it, and the two-implementations check passes because the
    // kind is in `isCancellationEvent` as well - a helper-written ending ends on both sides.
    //
    // So the missing leg is this one: the parse's answer against the fold's runtime answer, per
    // kind. It is the comparison the file's header already promised, and it is the only one that can
    // see an ending the parse cannot read.
    const payload: Record<string, Record<string, unknown> | undefined> = {
      payment_expired: { refundAlreadyBack: true },
      dispute_resolved: { outcome: "cancelled" },
    };
    const parsed = new Set(armsOf().filter((arm) => arm.writesAnEnding).map((arm) => arm.kind));
    const disagreements: string[] = [];
    for (const kind of ORDER_EVENT_KINDS) {
      const state = deriveOrderState([
        { seq: 1, kind: "order_placed" },
        { seq: 2, kind: "payment_settled" },
        { seq: 3, kind, data: payload[kind] },
      ]);
      const foldEnds = state?.axis === "cancelled";
      const parseSaysEnds = parsed.has(kind);
      if (foldEnds !== parseSaysEnds) {
        disagreements.push(`${kind}: the fold ends the order ${foldEnds}, the parsed arms say ${parseSaysEnds}`);
      }
    }
    expect(disagreements).toEqual([]);
    // And it read the whole vocabulary, so a loop over nothing cannot pass.
    expect(ORDER_EVENT_KINDS.length).toBeGreaterThan(25);
  });

  it("reds rather than passing when the scan matches no arms at all", () => {
    // The census-that-stops-counting failure: if `applyOrderEvent` stops being a switch over
    // `event.kind`, or the arms stop being readable, the case above would compare two empty lists
    // and pass. These counts are the population, and they are deliberately floors rather than
    // exact numbers so that adding a kind does not force an edit here.
    const arms = armsOf();
    // Two of slack, not six. A parse that silently stopped seeing five arms - all of them
    // non-ending, which the naming case cannot miss because it only covers endings - would still
    // have passed at a floor of 25 against today's 31. The parse-versus-fold case below closes the
    // ending half of that; this floor closes the other half.
    // Equal to the vocabulary, not a floor with slack: every kind in ORDER_EVENT_KINDS has exactly
    // one arm, so the parse sees one arm per kind or it has stopped reading them. A floor of 25
    // against 31 passed a parse that had silently lost five non-ending arms.
    expect(arms.length).toBe(ORDER_EVENT_KINDS.length);
    expect(arms.filter((a) => a.writesAnEnding).length).toBeGreaterThanOrEqual(3);
    // And the fold itself answered a log, so the module imported above is the one being read.
    expect(deriveOrderState([{ seq: 1, kind: "cancelled" }])?.axis).toBe("cancelled");
  });

  it("each kind in the list actually ends an order when folded", () => {
    // The payload two of these arms need to reach their ending, and the only per-kind knowledge in
    // this file - the list of endings is derived, the payloads are not a list of endings.
    const payload: Record<string, Record<string, unknown> | undefined> = {
      payment_expired: { refundAlreadyBack: true },
      dispute_resolved: { outcome: "cancelled" },
    };
    const notEnding: string[] = [];
    for (const kind of ORDER_ENDING_KINDS) {
      const events: StoredOrderEvent[] = [
        { seq: 1, kind: "order_placed" },
        { seq: 2, kind: "payment_settled" },
        { seq: 3, kind, data: payload[kind] },
      ];
      const state = deriveOrderState(events);
      if (state?.axis !== "cancelled") notEnding.push(`${kind}: axis ${state?.axis}`);
    }
    expect(notEnding).toEqual([]);
  });
});
