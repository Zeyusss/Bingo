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
  applyOrderEvent,
  deriveOrderState,
  EMPTY_ORDER_STATE,
  KNOWN_ORDER_EVENT_KINDS,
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
    .reduce(applyOrderEvent, EMPTY_ORDER_STATE);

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
  refundedMinor: 0,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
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
  payment_expired: { from: PAID, to: { ...PAID, status: "abandoned" } },
  completion_refused: { from: PAID, to: { ...PAID, status: "Cancelled" } },
  order_closed: { from: PAID, to: { ...PAID, status: "Cancelled" } },
  cancelled: { from: PAID, to: { ...PAID, status: "Cancelled", deliveryStatus: "Cancelled" } },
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
  refund_settled: {
    from: PAID,
    data: { amountMinor: 25000, full: true },
    to: { ...PAID, refundedMinor: 25000, moneyState: "refunded" },
  },
  refund_failed: { from: PAID, to: { ...PAID, moneyState: "refund_manual" } },
  refund_unverified: { from: PAID, to: { ...PAID, moneyState: "refund_unverified" } },
  chargeback_opened: { from: PAID, to: { ...PAID, moneyState: "disputed" } },
  chargeback_lost: { from: PAID, to: { ...PAID, moneyState: "disputed" } },
  chargeback_won: { from: PAID, to: { ...PAID, moneyState: "paid" } },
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

    // The column moves, as the writer moves it, and the delivery is still on the record.
    expect(cancelled.deliveryStatus).toBe("Cancelled");
    expect(cancelled.wasDelivered).toBe(true);
  });

  it("keeps the delivery when a delivered order is cancelled by a dispute decision", () => {
    const delivered = applyOrderEvent(PAID, event("delivered", 1));
    const resolved = applyOrderEvent(
      { ...delivered, problemOpen: true },
      event("dispute_resolved", 2, { outcome: "cancelled" }),
    );

    expect(resolved.deliveryStatus).toBe("Cancelled");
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

    expect(cancelled.deliveryStatus).toBe("Cancelled");
    expect(cancelled.wasDelivered).toBe(false);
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
    });
    expect(
      applyOrderEvent({ ...PAID, problemOpen: true }, event("dispute_resolved", 1, { outcome: "cancelled" })),
    ).toEqual({
      ...PAID,
      problemOpen: false,
      problemResolved: true,
      status: "Cancelled",
      deliveryStatus: "Cancelled",
    });
    // A settled amount is a figure from a payload, and a negative one is not a refund: the
    // arm clamps it rather than subtracting money from the order's total.
    expect(applyOrderEvent(PAID, event("refund_settled", 1, { amountMinor: -500 }))).toEqual({
      ...PAID,
      refundedMinor: 0,
      moneyState: "partly_refunded",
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
