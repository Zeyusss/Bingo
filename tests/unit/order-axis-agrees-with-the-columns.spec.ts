// S1: the order axis, derived, against the columns it projects.
//
// The axis is computed at derive time (`DerivedOrderState.axis`) from the fold's own fields, so it
// cannot disagree with the columns the fold projects - that is the point of computing it there
// rather than letting each reader call `orderAxisOf` on two columns.
//
// What this file holds is a property of `orderAxisOf`: the derived axis agrees with the columns the
// fold produced, and it differs from the columns ALONE only where the log ended in a cancellation
// while a later event wrote the status column again. The matrix below is ILLUSTRATIONS of that
// property, not an enumeration of the tree's row shapes - a hand list of combinations cannot be
// that, and an earlier version of this header said it was, which was the refusal on #2578.
//
// The evidence behind the property is a sweep, re-run on 23 Dec at `48ebb982f`. The earlier account
// of it was not a measurement - its probe appended bare kind strings instead of events, so the fold
// read `event.kind` as undefined and compared nothing - and this header carried that account until
// the re-run replaced it. The re-run appended every kind in `ORDER_EVENT_KINDS` (31) plus
// `dispute_resolved` in both outcome variants to five base logs, each log re-derived: 7 divergences,
// every one with axis `cancelled`, and 0 escapes. The 7 are the class named above rather than an
// exception to it, and saying how many there are is what makes this a measurement rather than a
// reassurance. Two of the kinds are worth naming because a reader building a list like `ENDINGS`
// below would miss them: `receipt_confirmed` rewrites the status to Paid, and `dispute_resolved` with
// `outcome: "cancelled"` writes Cancelled and `wasCancelled` - both write an ending from outside a
// list of endings, which is why the list is illustrations and the sweep is the claim. The matrix is not generated from the kinds on purpose: 31 kinds at every position is a slow
// case whose answer is already known, and a case that takes a minute to prove a paragraph is a case
// that gets skipped.
//
// The second half is the row whose log cannot answer: the fold returns null rather than a guess,
// and the screen says "this is the step its record shows, not its progress" rather than inventing
// a lifecycle for it. That is a decision, and this is where it is pinned.
import {
  deriveOrderState,
  orderAxisOf,
  orderStateForScreen,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { LEGACY_RECORD_SENTENCE, recordStepHeadline } from "@packages/utils/order-headline";

type Step = string | [string, Record<string, unknown>];

const log = (...steps: Step[]): StoredOrderEvent[] =>
  steps.map((step, i) =>
    typeof step === "string"
      ? { seq: i + 1, kind: step }
      : { seq: i + 1, kind: step[0], data: step[1] },
  );

// Illustrations: some placements, some delivery sequences, some endings. A kind that stops producing
// a state, or an arm that produces one the columns cannot carry, shows up here only if it is one of
// the shapes below - which is why the sweep in the header, not this matrix, is what the case claims.
const PLACEMENTS: Step[][] = [
  [],
  ["order_placed"],
  ["cod_placed"],
  ["order_placed", "payment_settled"],
  ["order_placed", "payment_abandoned"],
  ["order_placed", "payment_expired"],
  ["order_placed", ["payment_expired", { refundAlreadyBack: true }]],
  ["cod_placed", "payment_settled"],
];

const DELIVERY: Step[][] = [
  [],
  ["packed"],
  ["shipped"],
  ["out_for_delivery"],
  ["delivered"],
  ["receipt_confirmed"],
  ["shipped", "delivery_reverted"],
];

const ENDINGS: Step[][] = [
  [],
  ["cancelled"],
  ["cancellation_reverted"],
  ["order_closed"],
  ["completion_refused"],
  ["problem_reported"],
  // The documented shape: the log ends the order and a later event writes the status column
  // again. The column then holds the later word and nothing in it says the order was cancelled.
  ["cancelled", "payment_settled"],
  ["order_closed", "payment_settled"],
  ["completion_refused", "payment_settled"],
  // The two ending-writers a list like this one would miss, here as illustrations: the receipt
  // rewrites the status to Paid, and a resolved dispute with the cancelled outcome ends the order
  // without any of the kinds above.
  ["receipt_confirmed"],
  [["dispute_resolved", { outcome: "cancelled" }]],
];

const shapes: { name: string; events: StoredOrderEvent[] }[] = [];
for (const placement of PLACEMENTS) {
  for (const delivery of DELIVERY) {
    for (const ending of ENDINGS) {
      const events = log(...placement, ...delivery, ...ending);
      shapes.push({
        name: events.length ? events.map((e) => e.kind).join(" > ") : "(no events)",
        events,
      });
    }
  }
}

describe("the derived axis and the columns the fold projects", () => {
  it("agrees with the columns the fold produced, for every shape below", () => {
    const disagreements: string[] = [];
    for (const { name, events } of shapes) {
      const state = deriveOrderState(events);
      if (!state) continue;
      // The axis against the columns the same fold just produced, with the log's own ending
      // passed in: this is the by-construction claim, and it is the one a reader re-deriving from
      // the columns cannot make.
      const fromColumns = orderAxisOf({
        status: state.status,
        deliveryStatus: state.deliveryStatus,
        wasCancelled: state.wasCancelled,
      });
      if (fromColumns !== state.axis) disagreements.push(`${name}: axis ${state.axis} vs columns ${fromColumns}`);
    }
    expect(disagreements).toEqual([]);
  });

  it("differs from the columns alone only where the log ended in a cancellation", () => {
    // The one shape a reader calling `orderAxisOf({status, deliveryStatus})` gets wrong. This is
    // the case for the derive-time field: without it, every reader would answer "confirmed" on an
    // order the log says was cancelled.
    const diverged: string[] = [];
    const notACancellation: string[] = [];
    const columnsSaidCancelled: string[] = [];
    for (const { name, events } of shapes) {
      const state = deriveOrderState(events);
      if (!state) continue;
      const columnsOnly = orderAxisOf({ status: state.status, deliveryStatus: state.deliveryStatus });
      if (columnsOnly === state.axis) continue;
      diverged.push(name);
      // Whatever the divergence is, the fold's own answer is the cancellation - and the columns
      // alone cannot say so. Collected rather than asserted in the loop, so a failure names every
      // shape that broke instead of the first one.
      if (state.axis !== "cancelled") notACancellation.push(`${name}: axis ${state.axis}`);
      if (columnsOnly === "cancelled") columnsSaidCancelled.push(name);
    }
    expect(notACancellation).toEqual([]);
    expect(columnsSaidCancelled).toEqual([]);
    // Not vacuous: the matrix has to contain the shape, or this case proves nothing.
    expect(diverged.length).toBeGreaterThan(0);
    expect(diverged).toContain("cancelled > payment_settled");
  });

  it("the two ending-writers outside the endings list do what the header says", () => {
    // Named because a list of endings is exactly what misses them: neither is a kind anyone would
    // put in `ENDINGS`, and both end or rewrite an order.
    const receipt = deriveOrderState(log("order_placed", "payment_settled", "receipt_confirmed"));
    expect(receipt?.status).toBe("Paid");
    expect(receipt?.axis).toBe("confirmed");

    const dispute = deriveOrderState(
      log("order_placed", "payment_settled", ["dispute_resolved", { outcome: "cancelled" }]),
    );
    expect(dispute?.status).toBe("Cancelled");
    expect(dispute?.wasCancelled).toBe(true);
    expect(dispute?.axis).toBe("cancelled");
  });

  it("answers null rather than a lifecycle when the log says nothing", () => {
    // A row with no events is not "confirmed". Every axis value is a fact about an order the fold
    // has seen, and this one it has not.
    expect(deriveOrderState([])).toBeNull();
    expect(orderStateForScreen(null, 0, [], null)).toBeNull();
  });

  it("says a row with no log is the step its record shows, not its progress", () => {
    // The screen's answer for the row the fold cannot read, when the row's own column can: the
    // step is stated as a fact about the record, with the sentence that says the page cannot show
    // progress. The column is never dressed as a lifecycle.
    const step = recordStepHeadline("Shipped");
    expect(step?.recordStep).toBe(true);
    expect(step?.sentence).toBe(LEGACY_RECORD_SENTENCE);
    // And a row whose column says nothing too gets no step at all: the caller answers it with
    // ORDER_HEADLINE_UNAVAILABLE rather than a guess.
    expect(recordStepHeadline(null)).toBeNull();
    expect(recordStepHeadline(undefined)).toBeNull();
  });
});
