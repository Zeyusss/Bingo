// A stored snapshot, round-tripped, for the three keys whose absence must send the reader back to
// the log.
//
// `readOrderStateProjection` refuses a snapshot that does not carry `committedMinor`,
// `wasDelivered` or `wasCancelled` - and that refusal is the whole rule: absent means this snapshot
// never asked the question, null means no figure was priced, false means the fact was recorded as
// false. A reader that defaulted the missing key instead would read a snapshot written before the
// field existed as "no commitment priced" rather than re-folding, which is a silent wrong money
// figure rather than an error.
//
// The gap this closes: every case for the projection built its object in memory and handed it
// straight to the reader, so the absent path was pinned by reading the validator rather than by
// running one. Here the snapshot goes to text and comes back - which is what a document store does
// to it - and the reader is asked the question through `orderStateForScreen`, the function the
// route calls.
//
// The PAIR is the instrument, and neither half alone is enough:
//   - absent  -> the reader falls back to the order's log, and the answer is the log's;
//   - present -> the reader answers from the snapshot, and the log is not consulted.
// A case covering only the first leaves green a reader that also falls back on `null`, which is a
// different defect: it would re-fold every row whose commitment was never priced.
import {
  deriveOrderState,
  orderStateForScreen,
  readOrderStateProjection,
  withColumnRefundedMinor,
  type StoredOrderEvent,
} from "@packages/utils/order-state";

const log = (...kinds: (string | [string, Record<string, unknown>])[]): StoredOrderEvent[] =>
  kinds.map((kind, i) =>
    typeof kind === "string" ? { seq: i + 1, kind } : { seq: i + 1, kind: kind[0], data: kind[1] },
  );

// What a document store does to an object: keys with a value of `undefined` disappear, everything
// else comes back as it went in. Written out rather than mocked, so the round trip is the real one.
const store = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const VERSION = 4;

/** A snapshot as a stored row would carry it: the shape the fold writes, at a stated version. */
const snapshot = (over: Record<string, unknown> = {}, without?: string) => {
  const base: Record<string, unknown> = {
    version: VERSION,
    status: "Paid",
    deliveryStatus: "Shipped",
    moneyState: "paid",
    paymentTerms: "prepaid",
    refundedMinor: 0,
    committedMinor: null,
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    wasDelivered: false,
    wasCancelled: false,
    // Carried for the same reason as the three above: the reader refuses a snapshot that does not
    // name every field the fold writes, and the mark's instant is one of them.
    unattributedAt: null,
    unknownKinds: [],
    ...over,
  };
  if (without) delete base[without];
  return store(base);
};

// The live logs. Each carries the fact the snapshot does not, so "fell back" and "answered from the
// snapshot" are different answers rather than the same one written twice.
const COMMITTED = log("order_placed", "payment_settled", "shipped", ["refund_committed", { amountMinor: 1500 }]);
const DELIVERED = log("order_placed", "payment_settled", "shipped", "delivered");
const CANCELLED = log("order_placed", "payment_settled", "shipped", "cancelled");

describe("a stored snapshot and the three keys whose absence sends the reader to the log", () => {
  it("accepts a snapshot that carries all three, so the cases below are not vacuous", () => {
    const stored = snapshot();
    // The round trip kept every key, including the three, and the reader takes the object.
    expect(Object.keys(stored).sort()).toEqual(Object.keys(snapshot()).sort());
    expect(readOrderStateProjection(stored)).not.toBeNull();
    // And the version is the one the row claims, so `orderStateForScreen` is deciding on the keys
    // rather than on a stale version.
    expect(readOrderStateProjection(stored)?.version).toBe(VERSION);
  });

  it("committedMinor: absent falls back to the log, null is read as no figure priced", () => {
    const absent = snapshot({}, "committedMinor");
    expect("committedMinor" in absent).toBe(false);
    // Absent: the snapshot is unreadable, so the answer is the log's 1,500.
    expect(orderStateForScreen(absent, VERSION, COMMITTED, null)?.committedMinor).toBe(1500);
    expect(readOrderStateProjection(absent)).toBeNull();

    // Present and null: the answer is the snapshot's, and the log is not consulted. This is the
    // half that reds a reader which falls back on null as well as on absence.
    const nulled = snapshot({ committedMinor: null });
    expect("committedMinor" in nulled).toBe(true);
    expect(orderStateForScreen(nulled, VERSION, COMMITTED, null)?.committedMinor).toBeNull();
  });

  it("wasDelivered: absent falls back to the log, false is read as the recorded fact", () => {
    const absent = snapshot({}, "wasDelivered");
    expect("wasDelivered" in absent).toBe(false);
    expect(orderStateForScreen(absent, VERSION, DELIVERED, null)?.wasDelivered).toBe(true);
    expect(readOrderStateProjection(absent)).toBeNull();

    const recorded = snapshot({ wasDelivered: false });
    expect("wasDelivered" in recorded).toBe(true);
    expect(orderStateForScreen(recorded, VERSION, DELIVERED, null)?.wasDelivered).toBe(false);
  });

  it("wasCancelled: absent falls back to the log, false is read as the recorded fact", () => {
    const absent = snapshot({}, "wasCancelled");
    expect("wasCancelled" in absent).toBe(false);
    expect(orderStateForScreen(absent, VERSION, CANCELLED, null)?.wasCancelled).toBe(true);
    expect(readOrderStateProjection(absent)).toBeNull();

    const recorded = snapshot({ wasCancelled: false });
    expect("wasCancelled" in recorded).toBe(true);
    expect(orderStateForScreen(recorded, VERSION, CANCELLED, null)?.wasCancelled).toBe(false);
  });

  it("a snapshot the field predates keeps an event-moved figure, and the column cannot take it", () => {
    // The overwrite this default exists to prevent. A row whose figure a `refund_settled` moved
    // before the field existed carries no provenance and a non-zero figure; `withColumnRefundedMinor`
    // fires only on `none`, and the append path applies it after the event arms, so answering `none`
    // here would let the column replace the event's number on the next append that says nothing about
    // the figure - a `packed`, a `delivered`. The drift is then in the snapshot, written by the fix
    // meant to make the field honest.
    const stored = snapshot({ refundedMinor: 10000 }, "refundedMinorSource");
    expect("refundedMinorSource" in stored).toBe(false);

    const parsed = readOrderStateProjection(stored);
    expect(parsed?.refundedMinorSource).toBe("events");
    // The mechanism, run: a column of 0 does not take it.
    expect(withColumnRefundedMinor(parsed!, 0)).toMatchObject({
      refundedMinor: 10000,
      refundedMinorSource: "events",
    });
  });

  it("a snapshot the field predates at 0 answers none, and the column fills it", () => {
    // The row the todo was filed about: the commonest old row is a figure of 0 that no arm moved, so
    // `none` is the truth about it - and `none` is exactly what puts it back inside the column
    // fallback, which is the mechanism it sat outside while absent answered `events`.
    const stored = snapshot({ refundedMinor: 0 }, "refundedMinorSource");
    expect("refundedMinorSource" in stored).toBe(false);

    const parsed = readOrderStateProjection(stored);
    expect(parsed?.refundedMinorSource).toBe("none");
    expect(withColumnRefundedMinor(parsed!, 12000)).toMatchObject({
      refundedMinor: 12000,
      refundedMinorSource: "column",
    });
  });

  it("a snapshot whose version is behind the row falls back too, and the keys are not the reason", () => {
    // The other way to be unreadable, held so the cases above cannot pass on a reader that ignores
    // the version: a current snapshot and a stale one are told apart here.
    const stale = snapshot({ version: VERSION - 1 });
    expect(orderStateForScreen(stale, VERSION, COMMITTED, null)?.committedMinor).toBe(1500);
    // And the fold the log produces is the thing that answered, not a defaulted snapshot.
    expect(deriveOrderState(COMMITTED)?.committedMinor).toBe(1500);
  });
});
