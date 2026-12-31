// The fold is a reducer, and this file is what holds it to that.
//
// deriveOrderState answers the whole log; applyOrderEvent answers one event against the
// state before it. The arms are what carry the money, so an arm is only as good as the
// expectation written against it.
//
// The first version of this file compared the fold to itself: deriveOrderState against a
// hand-written reduce over the same events, and it claimed that as coverage. It is not.
// Both sides call applyOrderEvent, so an arm that reads something outside its two
// arguments - the rest of the log, the row, a module constant, a clock - answers wrongly on
// both sides and the comparison stays green. Review proved it by making the cod_placed arm
// read a module constant, which folded every cash order to prepaid while the corpus stayed
// 7 of 7 green. Those three corpus cases are gone rather than retitled: a case whose only
// job is to pass is not evidence, and leaving it in place under a hedged name is how the
// next reader is misled.
//
// What holds the arms instead is the table below, "what each kind means, written down
// rather than compared to itself": one expected output per kind, written from
// KNOWN_ORDER_EVENT_KINDS rather than read off the switch. That is the case that reddens
// when an arm stops reading its own event, because it is a written expectation rather than
// a comparison. The determinism case beside it calls each arm twice with the same
// (state, event) and requires the same answer: the smallest true statement about a reducer,
// and it catches a clock, a counter or a random id. It cannot catch a stable external read,
// since a module constant is stable, which is why the table exists.
//
// Two cases at the end are about the fold's shape rather than its arms, and say so: the log
// is read in seq order, and "no log" is not "a log that says nothing". Neither can fail on a
// wrong arm and neither claims to.
import fs from "fs";
import path from "path";
import {
  EMPTY_ORDER_STATE,
  KNOWN_ORDER_EVENT_KINDS,
  applyOrderEvent,
  deriveOrderState,
  deriveOrderStateWithDetermined,
  orderStageOf,
  type OrderStateFields,
} from "@packages/utils/order-state";
import type { StoredOrderEvent } from "@packages/utils/order-state";

const AT = new Date("2026-12-01T10:00:00.000Z");

const event = (kind: string, seq: number, data: Record<string, any> = {}): StoredOrderEvent =>
  ({ kind, seq, at: AT, data } as any);

/** The reduce this file compares against, written the way a writer would: one event at a time. */
const reduceOf = (events: StoredOrderEvent[]): OrderStateFields =>
  [...events]
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    .reduce((state, event) => applyOrderEvent(state, event), EMPTY_ORDER_STATE);

const log = (kinds: readonly string[]): StoredOrderEvent[] =>
  kinds.map((kind, index) => event(kind, index + 1));

const KINDS = KNOWN_ORDER_EVENT_KINDS as readonly string[];

describe("an arm reads only its two arguments", () => {
  it("gives the same answer for the same two arguments, whatever ran before", () => {
    // The arm cannot see the log, the row or the clock. A module value the wrapper sets
    // before reducing is exactly the leak this catches, and the shape of the check is what
    // makes it work: every answer is taken first, with nothing folded yet, and only then is
    // the same question asked again after long logs have been folded. A fresh module
    // instance per run, because the cases above have already folded logs and a leak they
    // triggered would make the "before" answer look settled.
    let mod: any;
    jest.isolateModules(() => {
      mod = require("@packages/utils/order-state");
    });
    const ask = (kind: string) => mod.applyOrderEvent(mod.EMPTY_ORDER_STATE, event(kind, 1));

    const before = new Map(KINDS.map((kind) => [kind, ask(kind)]));

    for (const kind of KINDS) mod.deriveOrderState(log([...KINDS, kind, ...KINDS]));

    for (const kind of KINDS) {
      expect({ kind, state: ask(kind) }).toEqual({ kind, state: before.get(kind) });
    }
  });

});

describe("the fold's own shape, which no arm can break", () => {
  it("reads by seq, not by the order the rows arrive in", () => {
    const ordered = [event("order_placed", 1), event("payment_settled", 2), event("shipped", 3)];
    const shuffled = [ordered[2], ordered[0], ordered[1]];

    expect(deriveOrderState(shuffled)).toEqual(deriveOrderState(ordered));
    expect(reduceOf(shuffled)).toEqual(reduceOf(ordered));
  });

  it("refuses a bare reduce, because reduce hands its index where the record goes", () => {
    // The out-parameter is safe only because of this guard: `reduce(applyOrderEvent, ...)`
    // passes its index as the third argument, so without the refusal the fold would record
    // into a number, lose every field it decided, and say nothing. Deleting the guard leaves
    // every other case in this file green, which is why the case is here.
    expect(() =>
      ([event("order_placed", 1), event("packed", 2)] as any).reduce(
        applyOrderEvent as any,
        EMPTY_ORDER_STATE,
      ),
    ).toThrow(/third argument/);
  });

  it("keeps 'no log' and 'a log that says nothing' apart", () => {
    // The identity the reduce starts from is not the answer for an empty log: null says
    // there is no log, and a projection has to be able to tell those two apart.
    expect(deriveOrderState([])).toBeNull();
    expect(reduceOf([])).toEqual(EMPTY_ORDER_STATE);
    expect(EMPTY_ORDER_STATE.unknownKinds).toEqual([]);
  });
});

describe("the kind list is the switch's own", () => {
  it("names every arm in applyOrderEvent, and nothing it does not have", () => {
    // Scanned from the source rather than listed twice: an arm added without a line in
    // KNOWN_ORDER_EVENT_KINDS is a kind the expected-output table has no row for.
    const file = fs
      .readFileSync(path.resolve(__dirname, "../../packages/utils/order-state.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // Only the fold's own switch: headlineOf has a switch over headlines, and its labels
    // are states rather than event kinds.
    const fold = file.slice(
      file.indexOf("export const applyOrderEvent"),
      file.indexOf("export const deriveOrderState"),
    );
    const arms = [...fold.matchAll(/case\s+"([a-z_]+)":/g)].map((match) => match[1]);
    const unique = [...new Set(arms)].sort();

    expect(unique).toEqual([...KINDS].sort());
  });
});

// One row per kind, written from the kind list rather than from the switch.
//
// Nothing else in this file can see a wrong arm: the determinism case catches a clock and
// the seq case catches a misordered read, and neither sees an arm that answers the same
// wrong thing twice. These rows are the statement of what each kind means, so an arm that
// reads a module constant, a row column or a clock answers something no one wrote down and
// the row fails. The base
// states are spelled out rather than built, so a change to how a state starts cannot quietly
// change what these rows are asserting.
const PAID: OrderStateFields = {
  status: "Paid",
  deliveryStatus: "Ordered",
  moneyState: "paid",
  paymentTerms: "prepaid",
  // Row 3371: no placement event priced this fixture, so its total is unknown rather than zero.
  totalMinor: null,
  refundedMinor: 0,
  // A state whose figure came from nowhere: no event moved it and no column was consulted.
  refundedMinorSource: "none",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  wasCancelled: false,
  committedMinor: null,
  unattributedAt: null,
  unknownKinds: [],
};
const EMPTY: OrderStateFields = { ...EMPTY_ORDER_STATE };

type Expectation = { from: OrderStateFields; data?: Record<string, unknown>; to: OrderStateFields };

const EXPECTED: Record<string, Expectation> = {
  order_placed: {
    from: PAID,
    to: { ...PAID, status: "pending_payment", deliveryStatus: "Ordered", paymentTerms: "prepaid" },
  },
  cod_placed: {
    from: EMPTY,
    to: { ...EMPTY, status: "Pending", paymentTerms: "cod", deliveryStatus: "Ordered" },
  },
  payment_settled: { from: EMPTY, to: { ...EMPTY, status: "Paid", moneyState: "paid" } },
  payment_abandoned: { from: PAID, to: { ...PAID, status: "abandoned" } },
  // The ending is its own field now, so each arm that ends an order sets it beside the
  // status: the axis reads it, and the delivery column is free to keep the parcel's step.
  payment_expired: { from: PAID, to: { ...PAID, status: "abandoned" } },
  completion_refused: { from: PAID, to: { ...PAID, status: "Cancelled", wasCancelled: true } },
  order_closed: { from: PAID, to: { ...PAID, status: "Cancelled", wasCancelled: true } },
  // The column keeps the parcel's step now: the ending is the log's own fact.
  cancelled: { from: PAID, to: { ...PAID, status: "Cancelled", wasCancelled: true } },
  cancellation_reverted: {
    from: { ...PAID, status: "Cancelled", deliveryStatus: "Cancelled" },
    data: { status: "Paid", deliveryStatus: "Shipped" },
    to: { ...PAID, status: "Paid", deliveryStatus: "Shipped" },
  },
  ordered: { from: PAID, to: { ...PAID, deliveryStatus: "Ordered" } },
  packed: { from: PAID, to: { ...PAID, deliveryStatus: "Packed" } },
  shipped: { from: PAID, to: { ...PAID, deliveryStatus: "Shipped" } },
  out_for_delivery: { from: PAID, to: { ...PAID, deliveryStatus: "Out for Delivery" } },
  delivered: { from: PAID, to: { ...PAID, deliveryStatus: "Delivered", wasDelivered: true } },
  // The step it goes back to is the payload's, and nothing about the money is decided: a
  // reversal that also moved the status would be two facts in one event.
  delivery_reverted: {
    from: { ...PAID, deliveryStatus: "Delivered", wasDelivered: true },
    data: { deliveryStatus: "Out for Delivery" },
    to: { ...PAID, deliveryStatus: "Out for Delivery", wasDelivered: false },
  },
  receipt_confirmed: { from: EMPTY, to: { ...EMPTY, status: "Paid", moneyState: "paid" } },
  problem_reported: {
    from: PAID,
    to: { ...PAID, problemOpen: true, problemResolved: false },
  },
  dispute_resolved: {
    from: { ...PAID, problemOpen: true },
    to: { ...PAID, problemOpen: false, problemResolved: true, status: "Paid", moneyState: "paid" },
  },
  case_opened: { from: PAID, to: { ...PAID, caseOpen: true } },
  case_closed: { from: { ...PAID, caseOpen: true }, to: { ...PAID, caseOpen: false } },
  case_decided: { from: { ...PAID, caseOpen: true }, to: { ...PAID, caseOpen: false } },
  refund_committed: { from: PAID, to: { ...PAID, moneyState: "refund_pending" } },
  // The commitment coming back off, as a movement: the total drops by what the event carries and
  // the money word is left where it stands, because a release moves no money and choosing between
  // paid, unpaid and cancelled here would be a guess the arm cannot support.
  refund_released: {
    from: { ...PAID, moneyState: "refund_pending", committedMinor: 3000 },
    data: { amountMinor: 1200 },
    to: { ...PAID, moneyState: "refund_pending", committedMinor: 1800 },
  },
  refund_settled: {
    from: PAID,
    data: { amountMinor: 25000, full: true },
    to: { ...PAID, refundedMinor: 25000, refundedMinorSource: "events", moneyState: "refunded" },
  },
  // The settled movement going back off, and the mirror of `refund_settled` above: the figure drops
  // by what the event carries, and a movement larger than the figure clamps at zero rather than
  // stating a negative the log cannot support.
  //
  // The word is NOT left where it stands when the unsettle takes the last of the money back - row
  // 4309, and this row read `partly_refunded` before it. An arm that knows the money came back knows
  // one thing about the journey, and a part-refund word over a refunded figure of zero tells a buyer a
  // share came back when nothing did. It clears the way `refund_released` clears `manual_pending`.
  refund_unsettled: {
    from: { ...PAID, refundedMinor: 25000, refundedMinorSource: "events", moneyState: "partly_refunded" },
    data: { amountMinor: 25000, refundId: "re_1" },
    to: { ...PAID, refundedMinor: 0, refundedMinorSource: "events", moneyState: "paid" },
  },
  refund_failed: { from: PAID, to: { ...PAID, moneyState: "refund_manual" } },
  refund_unverified: { from: PAID, to: { ...PAID, moneyState: "refund_unverified" } },
  // A fact about the record rather than about the money: the provider answered and the order
  // refused the answer. The columns it would have moved are the ones that did not move, so the
  // arm decides nothing and the row it lands on is the row it leaves.
  refund_record_refused: { from: PAID, to: { ...PAID } },
  // The mark's own moment, off the event rather than off the clock: the fold has to answer the
  // instant the writer stamped, because a replay of the same log has to answer the same instant.
  // The row carries it as an ISO string, which is what the writer's Date normalizes to.
  // The instant is the event's own `at`, which this file's builder stamps, and the fold normalizes
  // it rather than passing it through: a Date from the writer and a string from a replay answer the
  // same string here, which is what makes the replay check able to compare them.
  refund_unattributed: { from: PAID, to: { ...PAID, unattributedAt: new Date(AT).toISOString() } },
  // The clear: the mark comes off, and the fold says so rather than keeping the instant it was
  // handed. Null rather than absent, because the column the reader merges against answers null.
  // From a marked row, because that is the shape the clear acts on: a row that carries the instant
  // loses it, and the row it lands on is the row with the mark off.
  refund_attributed: {
    from: { ...PAID, unattributedAt: new Date(AT).toISOString() },
    to: { ...PAID, unattributedAt: null },
  },
  chargeback_opened: { from: PAID, to: { ...PAID, moneyState: "disputed" } },
  chargeback_lost: { from: PAID, to: { ...PAID, moneyState: "disputed" } },
  chargeback_won: { from: PAID, to: { ...PAID, moneyState: "paid" } },
  // The writer's own marker, not a fact about the order: it says the row's version was behind
  // its log and the write moved it up before appending the fact it was called for. It decides
  // nothing, so the answer is the state it was handed - which is why the row's `to` is its
  // `from`.
  log_seq_healed: { from: PAID, to: { ...PAID } },
};

// The arrival is a fact of its own because the column cannot hold it: a cancellation
// writes deliveryStatus "Cancelled" in the same update it writes the status, and this fold
// mirrors the columns so the replay check can compare them. Losing the parcel fact there is
// the defect; keeping it beside the step is the fix.
// A delivery is a fact of its own because the column cannot hold it: a cancellation writes
// deliveryStatus "Cancelled" in the same update it writes the status, and this fold mirrors
// the columns so the replay check can compare them. The delivered arm records the delivery
// and no arm clears it - an ending is not an undelivery.
describe("the delivery survives the order that ended after it", () => {
  it("keeps the delivery when a delivered order is cancelled", () => {
    const delivered = applyOrderEvent(PAID, event("delivered", 1));
    const cancelled = applyOrderEvent(delivered, event("cancelled", 2));

    // The column keeps the parcel's last step now, and both facts are on the record: where
    // it got to, and that the order ended. That pair is what the ending-as-its-own-field
    // change buys, and asserting only the second would pass on a fold that lost the step.
    expect(cancelled.deliveryStatus).toBe("Delivered");
    expect(cancelled.wasCancelled).toBe(true);
    expect(cancelled.wasDelivered).toBe(true);
  });

  it("keeps the delivery when a delivered order is cancelled by a dispute decision", () => {
    const delivered = applyOrderEvent(PAID, event("delivered", 1));
    const resolved = applyOrderEvent(
      { ...delivered, problemOpen: true },
      event("dispute_resolved", 2, { outcome: "cancelled" }),
    );

    expect(resolved.deliveryStatus).toBe("Delivered");
    expect(resolved.wasCancelled).toBe(true);
    expect(resolved.wasDelivered).toBe(true);
  });

  it("keeps the delivery through the other endings", () => {
    // Four ways an order ends and the delivery outlives all of them.
    const delivered = applyOrderEvent(PAID, event("delivered", 1));
    for (const kind of ["order_closed", "completion_refused", "cancelled"]) {
      expect(applyOrderEvent(delivered, event(kind, 2)).wasDelivered).toBe(true);
    }
  });

  it("says nothing about a delivery for an order cancelled before it was delivered", () => {
    const cancelled = applyOrderEvent(PAID, event("cancelled", 1));

    // Nothing was delivered, and the step the order had reached is still there: "Ordered",
    // not the word for the ending. The ending is its own fact, which is what lets a screen
    // say "cancelled before it shipped" instead of losing the step to the cancellation.
    expect(cancelled.deliveryStatus).toBe("Ordered");
    expect(cancelled.wasDelivered).toBe(false);
    expect(cancelled.wasCancelled).toBe(true);
  });
});

describe("what each kind means, written down rather than compared to itself", () => {
  it("has a row for every kind in the list, and no row for anything else", () => {
    // The list drives the rows, so a kind added to the fold without a written expectation is
    // a failure here rather than a kind nothing asserts anything about.
    expect(Object.keys(EXPECTED).sort()).toEqual([...KINDS].sort());
  });

  it("answers each kind with exactly the state this table says", () => {
    for (const [kind, expected] of Object.entries(EXPECTED)) {
      const answer = applyOrderEvent(expected.from, event(kind, 1, expected.data ?? {}));
      // The whole state, not the fields that changed: an arm that also moves something it
      // was not asked to move is a wrong answer, and a partial comparison would not say so.
      expect([kind, answer]).toEqual([kind, expected.to]);
    }
  });

  it("carries the two payloads that change what the answer is", () => {
    // Both are in the table above as the default answer; these are the other branch of each,
    // because a row can only write down one of them.
    expect(
      applyOrderEvent({ ...PAID, refundedMinor: 5000 }, event("chargeback_won", 1)),
    ).toEqual({ ...PAID, refundedMinor: 5000, moneyState: "partly_refunded" });
    expect(applyOrderEvent(PAID, event("payment_expired", 1, { refundAlreadyBack: true }))).toEqual({
      ...PAID,
      status: "Cancelled",
      wasCancelled: true,
      committedMinor: null,
    });
    expect(
      applyOrderEvent({ ...PAID, problemOpen: true }, event("dispute_resolved", 1, { outcome: "cancelled" })),
    ).toEqual({
      ...PAID,
      problemOpen: false,
      problemResolved: true,
      status: "Cancelled",
      wasCancelled: true,
      committedMinor: null,
    });
    // A settled amount is a figure from a payload, and a negative one is not a refund: the
    // arm clamps it rather than subtracting money from the order's total.
    expect(applyOrderEvent(PAID, event("refund_settled", 1, { amountMinor: -500 }))).toEqual({
      ...PAID,
      refundedMinor: 0,
      // The arm still spoke about the figure - it read an amount and clamped it - so the log is
      // where the 0 came from, not the absence of one.
      refundedMinorSource: "events",
      // And it is still paid: a movement clamped to zero settled nothing, so it is not a part
      // refund. This expectation moved with row 3371 - the same defect as the zero-total order,
      // which the arm called `partly_refunded` off a flag that is false whenever there is nothing
      // to be full about.
      moneyState: "paid",
    });
  });

  it("gives the same two arguments the same answer on a second call", () => {
    // The smallest true statement about a reducer, and the one that catches a clock, a
    // counter or a random id inside an arm. It is not enough on its own - a module constant
    // answers the same both times - which is what the table above is for.
    for (const kind of KINDS) {
      const first = applyOrderEvent(PAID, event(kind, 1, { amountMinor: 1000, full: true }));
      const second = applyOrderEvent(PAID, event(kind, 1, { amountMinor: 1000, full: true }));
      expect([kind, second]).toEqual([kind, first]);
    }
  });

  it("records a kind it does not know instead of guessing a state for it", () => {
    const once = applyOrderEvent(PAID, event("something_new", 1));
    expect(once).toEqual({ ...PAID, unknownKinds: ["something_new"] });
    // Twice is still once: a redelivered unknown does not grow the list.
    expect(applyOrderEvent(once, event("something_new", 2))).toEqual(once);
  });
});

// The fold's second answer: which fields the log actually decided (row 2176).
//
// A state cannot say it. `status` and `deliveryStatus` start null and no arm writes null, so
// "the log said null" and "no event in this log ever named the field" are the same value, and
// the replay check needs them apart to tell a contradiction from a silence.
//
// Two properties, and the first is the one that makes this cut safe: tracking changes nothing
// the fold says. The table above pins every arm's output against a written-down expectation;
// this block pins the tracked fold against that same output, for every kind and for a corpus
// of real logs, so a field added to the record can never move a state.
// A commitment that lands after a settlement, which the corpus below does not carry: it has
// committed-then-settled, and the reverse is the ordering a decision writes on an order whose
// refund already partly came back.
//
// The arm answers the sequence rather than the money: `refundedMinor` is already 80 here and the
// label still reads as a refund in flight. That is the decision and not an oversight - the
// commitment is the newer fact, "not yet back" is what an operator needs off this screen, and the
// settled figure prints beside it, so preferring the settled arm would trade a fact that is still
// live for a status word that says less. Both statements are true of the 120 that has not come
// back, and the figure on the state is untouched either way. Changing this case means overturning
// that decision rather than tidying an expectation.
describe("a commitment that lands after a settlement", () => {
  const settledThenCommitted = [
    event("payment_settled", 1),
    event("refund_settled", 2, { amountMinor: 8000, full: false }),
    event("refund_committed", 3, { amountMinor: 12000, window: "pending" }),
  ];

  it("keeps the settled figure and reads the label off the last fact", () => {
    const state = reduceOf(settledThenCommitted);
    expect(state.refundedMinor).toBe(8000);
    expect(state.moneyState).toBe("refund_pending");
    // And the settlement before it was its own label, so this case is about the second fact
    // arriving rather than about the first one never having counted.
    expect(reduceOf(settledThenCommitted.slice(0, 2)).moneyState).toBe("partly_refunded");
  });
});

describe("what the log actually decided", () => {
  const CORPUS: readonly (readonly string[])[] = [
    ["order_placed"],
    ["order_placed", "payment_settled"],
    ["cod_placed"],
    ["order_placed", "packed", "shipped", "out_for_delivery", "delivered"],
    ["order_placed", "delivered", "receipt_confirmed"],
    ["order_placed", "cancelled"],
    ["order_placed", "cancelled", "cancellation_reverted"],
    ["order_placed", "order_closed"],
    ["order_placed", "problem_reported", "dispute_resolved"],
    ["order_placed", "refund_committed", "refund_settled"],
    ["order_placed", "payment_settled", "chargeback_opened", "chargeback_lost"],
    ["order_placed", "payment_settled", "chargeback_won"],
    ["order_placed", "case_opened", "case_decided", "case_closed"],
    [...KINDS],
  ];

  it("answers the state the fold answers, for every kind and for a corpus", () => {
    for (const kind of KINDS) {
      const events = log([kind]);
      expect([kind, deriveOrderStateWithDetermined(events)!.state]).toEqual([kind, deriveOrderState(events)]);
    }
    for (const kinds of CORPUS) {
      const events = log(kinds);
      expect([kinds.join(","), deriveOrderStateWithDetermined(events)!.state]).toEqual([
        kinds.join(","),
        deriveOrderState(events),
      ]);
    }
  });

  it("says which of the two columns the log has named", () => {
    const determinedOf = (kinds: readonly string[]) => deriveOrderStateWithDetermined(log(kinds))!.determined;

    // A log that only moves the parcel has never said what the order's status is. This is the
    // shape the replay used to report as "the log says null".
    expect(determinedOf(["packed", "shipped", "delivered"])).not.toHaveProperty("status");
    expect(determinedOf(["packed", "shipped", "delivered"])).toHaveProperty("deliveryStatus");

    // Placement names both, so a row from the checkout path can never be silent about either.
    expect(determinedOf(["order_placed"])).toHaveProperty("status");
    expect(determinedOf(["order_placed"])).toHaveProperty("deliveryStatus");

    // A money fact alone names neither column.
    expect(determinedOf(["refund_settled"])).not.toHaveProperty("status");
    expect(determinedOf(["refund_settled"])).not.toHaveProperty("deliveryStatus");
  });

  it("counts an undo as deciding only the half its payload carries", () => {
    const bare = deriveOrderStateWithDetermined(log(["cancellation_reverted"]))!;
    expect(bare.determined).toEqual({});

    const named = deriveOrderStateWithDetermined([
      event("cancellation_reverted", 1, { status: "Paid", deliveryStatus: "Shipped" }),
    ])!;
    expect(named.determined).toHaveProperty("status");
    expect(named.determined).toHaveProperty("deliveryStatus");
    expect(named.state.status).toBe("Paid");
    expect(named.state.deliveryStatus).toBe("Shipped");
  });

  it("never un-decides a field a later event leaves alone", () => {
    const decided = deriveOrderStateWithDetermined(log(["order_placed", "packed", "problem_reported"]))!;
    expect(decided.determined).toHaveProperty("status");
    expect(decided.determined).toHaveProperty("deliveryStatus");
  });

  it("hands a record back only when one is asked for", () => {
    // The fold's own answer, unchanged: the tracking is an out-parameter, so a caller that
    // does not ask cannot be affected by it.
    const events = log(["order_placed", "payment_settled"]);
    expect(applyOrderEvent(EMPTY_ORDER_STATE, event("order_placed", 1))).not.toHaveProperty("determined");
    expect(deriveOrderState(events)).not.toHaveProperty("determined");
  });
});

// The profile strip's three buckets, written down rather than compared to the function.
describe("orderStageOf", () => {
  const fold = (...kinds: string[]) =>
    deriveOrderState(kinds.map((kind, i) => ({
      seq: i + 1,
      kind,
      actorType: "system",
      at: new Date("2026-12-01T10:00:00Z"),
      // The refund arm needs its own amount and whether it was the whole order.
      data: kind === "refund_settled" ? { amountMinor: 5000, full: true } : null,
    })));

  it.each([
    ["an order nobody has shipped", ["order_placed", "payment_settled"], "in_progress"],
    ["a parcel on its way", ["order_placed", "payment_settled", "shipped"], "in_progress"],
    ["a delivered order", ["order_placed", "payment_settled", "shipped", "delivered"], "completed"],
    ["a cancelled order", ["order_placed", "payment_settled", "cancelled"], "cancelled"],
    ["an abandoned checkout", ["order_placed", "payment_abandoned"], "cancelled"],
    ["a refund on an order that never arrived", ["order_placed", "payment_settled", "refund_settled"], "cancelled"],
  ])("puts %s in %s", (_name, kinds, stage) => {
    expect(orderStageOf(fold(...(kinds as string[])))).toBe(stage);
  });

// The two shapes one cancellation can arrive in, which is the point of `wasCancelled`.
//
// Today every cancellation writes "Cancelled" into the status column, so a reader of that
// column is right about every row written so far. The shape the axis exists for is the other
// one: the column holds something else - a later event's word - while the log says the order
// ended. Both have to answer "cancelled", and the second has to answer it without the
// column's help.
//
// Both cases go through `deriveOrderState`, and that is what they are for. The axis is decided
// inside the fold now, so a case that assembles a state literal proves `orderAxisOf` in
// isolation and says nothing about what a page reads. This file held the second case as a
// literal while the fold could not reach the shape; a literal is exactly the fixture that
// stays green while the reachable path answers something else.
describe("a cancelled order, in both shapes", () => {
  it("answers cancelled when the status column carries it, which is every row written today", () => {
    const state = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { seq: 2, kind: "cancelled", actorType: "buyer", at: new Date("2026-12-01T11:00:00Z"), data: null },
    ])!;
    expect(state.status).toBe("Cancelled");
    expect(state.axis).toBe("cancelled");
  });

  it("answers cancelled from the log when a later event overwrites the status column", () => {
    // A provider webhook settling the money after the buyer cancelled: `payment_settled` writes
    // status "Paid" and touches nothing else, so the column stops saying Cancelled while the
    // log still ends in a cancellation. The fold reaches this shape today, which is why the
    // case can be a fold rather than a literal - and why dropping the axis from `derivedOf`
    // reddens it: the headline would come from the column and read "placed".
    const state = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { seq: 2, kind: "cancelled", actorType: "buyer", at: new Date("2026-12-01T11:00:00Z"), data: null },
      { seq: 3, kind: "payment_settled", actorType: "provider", at: new Date("2026-12-01T12:00:00Z"), data: null },
    ])!;
    expect(state.status).toBe("Paid");
    expect(state.wasCancelled).toBe(true);
    expect(state.axis).toBe("cancelled");
    expect(state.headline).toBe("cancelled");
  });

  it("does not answer cancelled for an order nothing ended", () => {
    const state = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: null },
      { seq: 2, kind: "payment_settled", actorType: "provider", at: new Date("2026-12-01T11:00:00Z"), data: null },
      { seq: 3, kind: "shipped", actorType: "seller", at: new Date("2026-12-01T12:00:00Z"), data: null },
    ])!;
    expect(state.axis).toBe("confirmed");
    expect(state.headline).toBe("shipped");
  });
});

  it("puts a delivered order that was later refunded in completed, not cancelled", () => {
    // The decision the strip rests on: it counts the order's life. The parcel arrived, so the
    // order is completed whatever the money did afterwards.
    const state = fold("order_placed", "payment_settled", "shipped", "delivered", "refund_settled");
    // The fold answers null for a log with no rows, so the case says which shape it is
    // asserting on rather than reading a field off a maybe.
    if (!state) throw new Error("the log above is not empty, so the fold must answer a state");
    expect(state.moneyState).toBe("refunded");
    expect(orderStageOf(state)).toBe("completed");
  });

  it("keeps a refunded order in progress while the parcel is still on its way", () => {
    // The other side of the refund arm: money came back on an order that had already shipped, so
    // the order did not end here - the parcel is still coming. Without the step scope this answers
    // cancelled, which is the reading that would tell a buyer their parcel was not on its way.
    const state = fold("order_placed", "payment_settled", "shipped", "refund_settled");
    if (!state) throw new Error("the log above is not empty, so the fold must answer a state");
    expect(state.moneyState).toBe("refunded");
    expect(state.deliveryStatus).toBe("Shipped");
    expect(orderStageOf(state)).toBe("in_progress");
  });

  it("puts a row with no log and no column step in progress, because nothing is known", () => {
    expect(orderStageOf(null)).toBe("in_progress");
    expect(orderStageOf(null, { deliveryStatus: null })).toBe("in_progress");
  });

  it.each([
    ["Delivered", "completed"],
    ["Cancelled", "cancelled"],
    ["Shipped", "in_progress"],
    ["Ordered", "in_progress"],
    ["Out for Delivery", "in_progress"],
  ])("puts a row with no log but a %s column in %s", (deliveryStatus, stage) => {
    // The 68 delivered rows on the landing database with no log at all: the column is the only
    // reading there is, and the strip has to agree with the headline that already says it.
    expect(orderStageOf(null, { deliveryStatus })).toBe(stage);
  });

  it("takes the column where the log says nothing about delivery, even when the log has events", () => {
    // ORD-1120's shape, and the row this rule first shipped wrong: one event in the log, a
    // refund settled, nothing about delivery - and a column that says Delivered. A log that
    // holds money events is not a log that speaks about delivery, so the record answers.
    const refundOnly = fold("order_placed", "refund_settled");
    expect(refundOnly?.deliveryStatus ?? null).toBe("Ordered");
    const moneyOnly = deriveOrderState([{ seq: 1, kind: "refund_settled", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: { amountMinor: 5000, full: true } }]);
    expect(moneyOnly?.deliveryStatus ?? null).toBeNull();
    expect(orderStageOf(moneyOnly, { deliveryStatus: "Delivered" })).toBe("completed");
    // And the cancellation in the log outranks the column the other way: ORD-1112's control.
    const cancelledInLog = fold("order_placed", "payment_settled", "cancelled");
    expect(orderStageOf(cancelledInLog, { deliveryStatus: "Delivered" })).toBe("cancelled");
  });

  it("lets the log win when the log says something, even if the column disagrees", () => {
    // A delivered column with a log that never delivered is a stale column, and the column
    // answering over a log that speaks is the second reading this row keeps removing.
    const placed = fold("order_placed", "payment_settled");
    expect(orderStageOf(placed, { deliveryStatus: "Delivered" })).toBe("in_progress");
    const shipped = fold("order_placed", "payment_settled", "shipped");
    expect(orderStageOf(shipped, { deliveryStatus: "Delivered" })).toBe("in_progress");
  });
});
