// The exit a decision on an expiry row gives the order. Row 1139.
//
// The queue used to record what a person found and leave the order where the sweep found it, so a
// row was somebody's work and nobody's exit. What a decision now does to the order is one table, and
// these cases pin it row by row: for each stable state the queue can produce, which decision lands,
// what it writes, and which ones are refused.
//
// Three of these are money rules and get their own cases rather than a table row:
//   - the refund arm records only what the order's record already answers in full, and writes no
//     amount of its own, because `refundedMinor` is subtracted by net revenue, the seller's net and
//     the wallet;
//   - "at or above the total" is the refund target, not "at the total": an order recording more than
//     it was charged is reachable, and equality would make it fail its own target forever;
//   - "no refund on the record" includes an amount owed back, because an order that still says money
//     is owed is an order money was taken on.
import { deriveOrderState } from "@packages/utils/order-state";
import {
  ALREADY_CANCELLED_SENTENCE,
  ALREADY_REFUNDED_SENTENCE,
  CANCEL_SENTENCE,
  CLEAR_STAMP_SENTENCE,
  COMPLETE_SENTENCE,
  HOLD_SENTENCE,
  CAPTURE_UNKNOWN_SENTENCE,
  CAPTURE_UNSUPPORTED_SENTENCE,
  ORDER_MISSING_SENTENCE,
  NO_PAYMENT_INTENT_SENTENCE,
  PAYMENT_NOT_CAPTURED_SENTENCE,
  ROW_DECIDED_SENTENCE,
  applyExpiryDecision,
  expiryDecisionOptions,
  hasRefundOnRecord,
  planExpiryDecision,
  refundKindOf,
  type ExpiryOrderFacts,
} from "../../apps/order-service/src/utils/order-expiry-decision";
import type { WorkItemDecision } from "@packages/utils/reconciliation-work-decisions";

import { transactionView } from "../helpers/interactive-transaction-fixture";

// The Prisma client is mocked rather than imported for real, the way the sibling suites that reach it
// do: the client is built at module scope from a DATABASE_URL these cases do not have. Nothing here
// asserts against it - the order reads and writes are the fake transaction below - so mocking it
// costs no coverage. The refund write reaches `order-refund-record`, which is why the arm below needs
// this where it did not before.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

// The cancellation and the reservation release are the route's own code, mocked here so these cases
// can assert that the decision calls them rather than writing a smaller cancellation beside them.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(async () => undefined),
}));
jest.mock("../../apps/order-service/src/utils/order-cancel", () => ({
  cancelOrderClaim: jest.fn(async () => ({ salesRestored: new Set(), releasedRedemptions: [] })),
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(async () => ({ released: 1, stuck: 0 })),
}));

import {
  captureStateAtProvider,
  isUnsupportedCaptureRail,
} from "../../apps/order-service/src/utils/payment-capture";
import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";

const cancelClaim = cancelOrderClaim as jest.Mock;
const release = releaseReservation as jest.Mock;

// The five stable states the queue can produce. Written once, because every case below is about one
// of them and a state invented inside a case is a state the table was never checked against.
const PENDING_STAMPED: ExpiryOrderFacts = {
  id: "order-1",
  status: "pending_payment",
  total: 450,
  // The sweep writes the kind with the stamp (row 1189), and it is what says the stamp is the expiry
  // queue's to clear. A row without one is a legacy row and its sentence decides.
  reconciliationKind: "payment_unconfirmed_at_expiry",
  sessionId: "sess-1",
  items: [{ productId: "p1", quantity: 2 }],
  needsReconciliationAt: new Date("2026-12-01T10:00:00Z"),
  refundedMinor: 0,
};

// Paid and stamped is real: the chargeback loss stamps without a status filter, and the webhook's
// lost claim re-stamps an order it then leaves pending.
const PAID_STAMPED: ExpiryOrderFacts = {
  ...PENDING_STAMPED,
  status: "Paid",
};

// A cancelled order the cancel path left stamped: it writes Cancelled without touching the stamp.
const CANCELLED_STAMPED: ExpiryOrderFacts = {
  ...PENDING_STAMPED,
  status: "Cancelled",
};

const CANCELLED_UNSTAMPED: ExpiryOrderFacts = {
  ...CANCELLED_STAMPED,
  needsReconciliationAt: null,
};

// The same order after a refund landed in full, at its total.
const CANCELLED_REFUNDED: ExpiryOrderFacts = {
  ...CANCELLED_UNSTAMPED,
  refundStatus: "refunded",
  // Minor units: the order was charged 450.00, which is 45000 here. The two figures are different
  // units on purpose in the schema and mixing them in a fixture is how a "partial" is invented.
  refundedMinor: 45000,
};

const STATES: Array<[string, ExpiryOrderFacts]> = [
  ["pending_payment + stamped", PENDING_STAMPED],
  ["Paid + stamped", PAID_STAMPED],
  ["Cancelled + stamped", CANCELLED_STAMPED],
  ["Cancelled + unstamped", CANCELLED_UNSTAMPED],
  ["Cancelled + unstamped + refunded", CANCELLED_REFUNDED],
];

describe("the decision table, one row at a time", () => {
  it("payment_taken completes a stamped pending order", () => {
    expect(planExpiryDecision(PENDING_STAMPED, "payment_taken")).toEqual({
      arm: "applied",
      landing: "complete",
      sentence: COMPLETE_SENTENCE,
    });
  });

  it("payment_taken on a Paid order clears the stamp and leaves the status alone", () => {
    expect(planExpiryDecision(PAID_STAMPED, "payment_taken")).toEqual({
      arm: "applied",
      landing: "clear_stamp",
      sentence: CLEAR_STAMP_SENTENCE,
    });
  });

  it("payment_taken refuses a cancelled order and names the exit that fits", () => {
    const plan = planExpiryDecision(CANCELLED_STAMPED, "payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("order_cancelled");
    expect(plan.sentence).toContain("payment refunded");
  });

  it("no_payment_taken cancels a stamped pending order", () => {
    expect(planExpiryDecision(PENDING_STAMPED, "no_payment_taken")).toEqual({
      arm: "applied",
      landing: "cancel",
      sentence: CANCEL_SENTENCE,
    });
  });

  it("no_payment_taken refuses a Paid order", () => {
    const plan = planExpiryDecision(PAID_STAMPED, "no_payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("order_paid");
  });

  it("no_payment_taken on a cancelled order clears the stamp", () => {
    expect(planExpiryDecision(CANCELLED_STAMPED, "no_payment_taken")).toEqual({
      arm: "applied",
      landing: "clear_stamp",
      sentence: CLEAR_STAMP_SENTENCE,
    });
  });

  it("no_payment_taken on a cancelled, unstamped order records without writing the order", () => {
    expect(planExpiryDecision(CANCELLED_UNSTAMPED, "no_payment_taken")).toEqual({
      arm: "recorded",
      landing: "already_cancelled",
      sentence: ALREADY_CANCELLED_SENTENCE,
    });
  });

  it("no_payment_taken refuses an order that records a refund", () => {
    const plan = planExpiryDecision(CANCELLED_REFUNDED, "no_payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("refund_on_record");
    expect(plan.sentence).toContain("payment refunded");
  });

  it("payment_refunded refuses when the record does not answer in full", () => {
    const plan = planExpiryDecision(PENDING_STAMPED, "payment_refunded");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("refund_not_full");
    expect(plan.sentence).toContain("no refund at all");
  });

  it("payment_refunded cancels a stamped pending order whose refund is on the record", () => {
    const order = { ...PENDING_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const plan = planExpiryDecision(order, "payment_refunded");
    expect(plan.arm).toBe("applied");
    if (plan.arm !== "applied") throw new Error("unreachable");
    expect(plan.landing).toBe("cancel_refunded");
    expect(plan.sentence).toContain("450.00 EGP");
  });

  it("payment_refunded on a cancelled, stamped order confirms the refund and clears the stamp", () => {
    // Cancelled and stamped: the cancel path wrote the status without touching the stamp, and the
    // refund is already on the record. Nothing about the status or the amount changes here - the
    // write is the stamp and the refund fields.
    const order = { ...CANCELLED_REFUNDED, needsReconciliationAt: new Date("2026-12-01T10:00:00Z") };
    const plan = planExpiryDecision(order, "payment_refunded");
    expect(plan.arm).toBe("applied");
    if (plan.arm !== "applied") throw new Error("unreachable");
    expect(plan.landing).toBe("refund_recorded");
    expect(plan.sentence).toContain("450.00 EGP");
  });

  it("payment_refunded on a cancelled, unstamped order records without writing the order", () => {
    expect(planExpiryDecision(CANCELLED_REFUNDED, "payment_refunded")).toEqual({
      arm: "recorded",
      landing: "already_refunded",
      sentence: ALREADY_REFUNDED_SENTENCE,
    });
  });

  it("payment_refunded cancels a Paid order whose parcel has not been packed", () => {
    // A Paid order whose money came back in full and is left at Paid stays in the undelivered queue
    // and the goods still ship; the money readers stay right and the parcel is the loss. The clear's
    // full-refund arm already cancels a Paid stamped order, so this route does too.
    const order = { ...PAID_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const plan = planExpiryDecision(order, "payment_refunded");
    expect(plan.arm).toBe("applied");
    if (plan.arm !== "applied") throw new Error("unreachable");
    expect(plan.landing).toBe("cancel_refunded");
    // Absent deliveryStatus means "Ordered", which is before the line.
    expect(planExpiryDecision({ ...order, deliveryStatus: "Ordered" }, "payment_refunded").arm).toBe("applied");
  });

  it("payment_refunded refuses a Paid order that is packed or later, naming the return", () => {
    const order = { ...PAID_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    for (const deliveryStatus of ["Packed", "Shipped", "Out for Delivery", "Delivered"]) {
      const plan = planExpiryDecision({ ...order, deliveryStatus }, "payment_refunded");
      expect({ deliveryStatus, arm: plan.arm }).toEqual({ deliveryStatus, arm: "refused" });
      if (plan.arm !== "refused") throw new Error("unreachable");
      expect(plan.reason).toBe("order_delivered");
      expect(plan.sentence).toContain("returns are not built");
      expect(plan.sentence).toContain("case and refund queues");
    }
  });

  it("payment_refunded refuses an order whose own record says the refund is in flight", () => {
    // refundStatus pending with a fully recorded amount: the amount is not the only evidence, and
    // writing "refunded" here would overwrite an in-flight refund with a settled one.
    for (const refundStatus of ["pending", "manual", "manual_pending", "disputed", "unverified"]) {
      const order = { ...CANCELLED_UNSTAMPED, refundStatus, refundedMinor: 45000 };
      const plan = planExpiryDecision(order, "payment_refunded");
      expect({ refundStatus, arm: plan.arm, reason: plan.arm === "refused" ? plan.reason : null }).toEqual({
        refundStatus,
        arm: "refused",
        reason: "refund_in_flight",
      });
    }
  });

  it("payment_refunded refuses a padded in-flight status, which is the same status", () => {
    // The column is read through `stateOf` (packages/utils/refund-in-flight.ts), the one normaliser.
    // Read raw, "pending " misses REFUND_IN_FLIGHT_STATUSES, the refusal arm is not taken, and the
    // expiry completes the order over a refund that is moving: one whitespace character between
    // refusing and delivering an order for money that is going back.
    for (const refundStatus of ["pending ", " manual", "disputed\t", "unverified  "]) {
      const plan = planExpiryDecision(
        { ...CANCELLED_UNSTAMPED, refundStatus, refundedMinor: 45000 },
        "payment_refunded"
      );
      expect({ refundStatus, arm: plan.arm, reason: plan.arm === "refused" ? plan.reason : null }).toEqual({
        refundStatus,
        arm: "refused",
        reason: "refund_in_flight",
      });
    }
  });

  it("hasRefundOnRecord reads a padded status as the refund it is", () => {
    // The same column and the same normaliser. Read raw, "refunded " is not in REFUND_DECIDED_STATES,
    // so a row whose column records a refund reads as carrying none.
    const row = { refundedMinor: 0, refundOwedMinor: 0 };
    expect(hasRefundOnRecord({ ...row, refundStatus: "refunded " } as any)).toBe(true);
    expect(hasRefundOnRecord({ ...row, refundStatus: "refunded" } as any)).toBe(true);
    // And the empty reading stays empty: the trim must not turn "nothing recorded" into a state.
    expect(hasRefundOnRecord({ ...row, refundStatus: "   " } as any)).toBe(false);
  });

  it("payment_refunded tells the truth about a refund nobody has read yet", () => {
    // "unverified" is a committed refund whose provider answer is missing. The refusal is
    // the same as any in-flight refund, but the sentence may not say the money is moving
    // or that it has stopped: it says what is unknown, and who is asking.
    const plan = planExpiryDecision(
      { ...CANCELLED_UNSTAMPED, refundStatus: "unverified", refundedMinor: 45000 },
      "payment_refunded"
    );
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("refund_in_flight");
    expect(plan.sentence).toBe(
      "This order's refund was committed but the payment provider has not been read, so nobody knows yet whether the money went back. Recording a refund here would settle one that may still be moving. The refund sweep keeps asking the provider, so nothing is done by hand here and this row stays open."
    );
  });

  it("payment_refunded says the chargeback was lost when the loss is recorded, not that a bank is deciding", () => {
    // "disputed" is the word the dispute handler writes on the outcome where the bank has already
    // ruled and the platform lost, and it stays on the row until a person records the loss on the
    // reconciliation queue. The refusal stands either way - a refund recorded here would pay a
    // buyer who already has the money - but the reason it gives has to be the one that is true.
    const order = {
      ...CANCELLED_UNSTAMPED,
      refundStatus: "disputed",
      chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
    };
    const plan = planExpiryDecision(order, "payment_refunded");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("refund_in_flight");
    expect(plan.sentence).toContain("was lost to a chargeback, which is recorded on the order");
    expect(plan.sentence).toContain("would pay them twice");
    expect(plan.sentence).not.toContain("bank dispute");

    // No loss recorded is a dispute the bank has not decided, and that is the case the present
    // tense was written for: the read must not take that sentence away.
    const open = planExpiryDecision({ ...CANCELLED_UNSTAMPED, refundStatus: "disputed" }, "payment_refunded");
    expect(open.arm).toBe("refused");
    if (open.arm !== "refused") throw new Error("unreachable");
    expect(open.sentence).toContain("under a bank dispute");
  });

  it("still_unknown holds, on every state", () => {
    for (const [, order] of STATES) {
      expect(planExpiryDecision(order, "still_unknown")).toEqual({ arm: "held", sentence: HOLD_SENTENCE });
    }
  });

  it("refuses every decision when the order is gone", () => {
    for (const decision of ["payment_taken", "no_payment_taken", "payment_refunded", "still_unknown"] as WorkItemDecision[]) {
      expect(planExpiryDecision(null, decision)).toEqual({
        arm: "refused",
        reason: "order_missing",
        sentence: ORDER_MISSING_SENTENCE,
      });
    }
  });

  // The property the table exists for: every stable state has at least one decision that leaves it.
  // A state with no exit is the defect this whole change is about, so it is asserted as a property
  // rather than as five more cases someone could delete one at a time.
  it("gives every stable state at least one decision that lands", () => {
    for (const [name, order] of STATES) {
      const landing = (["payment_taken", "no_payment_taken", "payment_refunded"] as WorkItemDecision[]).filter(
        (decision) => {
          const plan = planExpiryDecision(order, decision);
          return plan.arm === "applied" || plan.arm === "recorded";
        },
      );
      expect({ name, landing: landing.length > 0 }).toEqual({ name, landing: true });
    }
  });

  it("keeps the money guards on the states that must not move", () => {
    // A completed order cannot be cancelled by a later decision, and a cancelled one cannot be
    // completed. Both are the sentence a person would otherwise write over someone else's answer.
    expect(planExpiryDecision(PAID_STAMPED, "no_payment_taken").arm).toBe("refused");
    // Refused because the record answers no refund, not because the order is Paid.
    expect(planExpiryDecision(PAID_STAMPED, "payment_refunded").arm).toBe("refused");
    expect(planExpiryDecision(CANCELLED_STAMPED, "payment_taken").arm).toBe("refused");
  });
});

describe("the refund target is at or above the total", () => {
  it("records an order that refunded more than it charged", () => {
    // Cancelled, unstamped, refundedMinor 550 on a 450 total: the over-refund shape. With equality in
    // the target this order would fail its own target, the applier would answer 409, and the row could
    // never record - while the record arm refuses a partial below the total and the provider write
    // treats refunded <= recorded as nothing to add.
    const overRefunded: ExpiryOrderFacts = { ...CANCELLED_UNSTAMPED, refundStatus: "refunded", refundedMinor: 55000 };
    expect(refundKindOf(overRefunded)).toBe("refunded_in_full");
    expect(planExpiryDecision(overRefunded, "payment_refunded")).toEqual({
      arm: "recorded",
      landing: "already_refunded",
      sentence: ALREADY_REFUNDED_SENTENCE,
    });
  });

  it("records it from a stamped pending order too, quoting the order's total", () => {
    const overRefunded: ExpiryOrderFacts = {
      ...PENDING_STAMPED,
      refundStatus: "refunded",
      refundedMinor: 55000,
    };
    const plan = planExpiryDecision(overRefunded, "payment_refunded");
    expect(plan.arm).toBe("applied");
    if (plan.arm !== "applied") throw new Error("unreachable");
    expect(plan.sentence).toContain("450.00 EGP");
  });
});

describe("no refund on the record includes an amount owed back", () => {
  it("refuses no_payment_taken on an order with refundOwedMinor set", () => {
    // No refundStatus, nothing refunded yet, and 300 owed back: money was taken and is owed, so
    // "nothing was taken" cannot be recorded.
    const owed: ExpiryOrderFacts = { ...CANCELLED_UNSTAMPED, refundedMinor: 0, refundOwedMinor: 30000 };
    expect(hasRefundOnRecord(owed)).toBe(true);
    const plan = planExpiryDecision(owed, "no_payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("refund_on_record");
  });

  it("counts each of the three shapes a refund takes", () => {
    expect(hasRefundOnRecord({ ...CANCELLED_UNSTAMPED, refundStatus: "refunded" })).toBe(true);
    expect(hasRefundOnRecord({ ...CANCELLED_UNSTAMPED, refundedMinor: 1 })).toBe(true);
    expect(hasRefundOnRecord({ ...CANCELLED_UNSTAMPED, refundOwedMinor: 1 })).toBe(true);
    expect(hasRefundOnRecord(CANCELLED_UNSTAMPED)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// The applier. A fake client, because the behaviour under test is which write is issued, in what
// order, inside which transaction, and with what guard - not what Mongo does with it.
// ---------------------------------------------------------------------------------------------

type Call = { model: string; op: string; args: any; inTransaction: boolean };

/**
 * The refund marker a where clause pins, in either shape `sameNumberAsRead` produces: the value
 * itself, or the absent-column OR arm for a row that carries no marker.
 */
const markerPinOf = (clause: any): { found: boolean; value: number | null } => {
  if (!clause || typeof clause !== "object") return { found: false, value: null };
  if ("refundSettledMinor" in clause) {
    const v = clause.refundSettledMinor;
    return { found: true, value: v === null || v?.isSet === false ? null : v };
  }
  for (const arm of Array.isArray(clause.OR) ? clause.OR : []) {
    if (arm && "refundSettledMinor" in arm) {
      const v = arm.refundSettledMinor;
      if (v === null || v?.isSet === false) return { found: true, value: null };
    }
  }
  return { found: false, value: null };
};

const fakeClient = (initial: { order?: any; row?: any; orderWriteCount?: number; settledNow?: number | null }) => {
  const state: any = {
    order: initial.order ? { ...initial.order } : null,
    row: initial.row === undefined ? { id: "row-1", ownerId: null, decidedAt: null } : initial.row,
    orderWriteCount: initial.orderWriteCount ?? 1,
    // The figure the refund marker holds when the write lands, when a case needs it to differ from
    // the one the decision read. Absent means "unchanged", so every existing case is unaffected.
    settledNow: initial.settledNow,
    settledApplied: false,
  };
  const calls: Call[] = [];
  let inTransaction = false;

  const client: any = {
    orders: {
      findUnique: async (args: any) => {
        calls.push({ model: "orders", op: "findUnique", args, inTransaction });
        return state.order;
      },
      // The applier's read carries the "no case holds the money" clause. A double that answered
      // whatever it was asked would make the case below pass with the clause removed, so this one
      // honours the two-arm OR the clause is made of: a field that is set fails the "absent" arm.
      findFirst: async (args: any) => {
        calls.push({ model: "orders", op: "findFirst", args, inTransaction });
        if (!state.order) return null;
        if (args?.where?.id && args.where.id !== state.order.id) return null;
        const ands = Array.isArray(args?.where?.AND) ? args.where.AND : [];
        for (const clause of ands) {
          for (const arm of clause?.OR ?? []) {
            const field = Object.keys(arm)[0];
            const wantsAbsent = arm[field] === null || arm[field]?.isSet === false;
            if (wantsAbsent && state.order[field] != null) return null;
          }
        }
        return state.order;
      },
      updateMany: async (args: any) => {
        calls.push({ model: "orders", op: "updateMany", args, inTransaction });
        // A double that answered whatever it was asked would make the marker case pass with the pin
        // removed, so the refund-marker clause is honoured against the figure the row now holds.
        if (state.settledNow !== undefined && !state.settledApplied) {
          // Once, on the first write: the concurrent refund lands once, and a later write in the same
          // decision must not put the row back. Applying it on every call reset the marker after an
          // increment had already moved it, which erased the marked arm's effect and made its case
          // pass for the wrong reason.
          state.settledApplied = true;
          // The concurrent refund lands first, so the row's own marker is the figure the case set
          // apart from the one the decision read. The pin is then checked against the row, and the
          // row is what a case can assert after the refusal.
          state.order.refundSettledMinor = state.settledNow;
          const clauses = Array.isArray(args?.where?.AND) ? args.where.AND : [args?.where];
          for (const clause of clauses) {
            const pin = markerPinOf(clause);
            if (pin.found && pin.value !== state.settledNow) return { count: 0 };
          }
        }
        if (state.orderWriteCount === 1 && state.order) {
          // The three shapes Prisma accepts for a column, applied the way the database applies them:
          // a number assigns, `{ increment: n }` adds to the figure the row holds now, `{ set: n }`
          // assigns. This is the database's semantics and not the writer's arithmetic - which shape
          // to send is the writer's decision, and it stays in the writer - but without it a write
          // carrying an increment lands an object on the row and the figure a case reads is not a
          // number the database could ever hold.
          for (const [field, value] of Object.entries(args.data ?? {})) {
            if (value && typeof value === "object" && "increment" in value) {
              state.order[field] = Number(state.order[field] ?? 0) + Number(value.increment ?? 0);
            } else if (value && typeof value === "object" && "set" in value) {
              state.order[field] = value.set;
            } else {
              state.order[field] = value;
            }
          }
        }
        return { count: state.orderWriteCount };
      },
    },
    // The refund landings append their order event in this transaction, so the client has to answer
    // the writer's reads and its create: the log's highest seq, a key it already holds, and the
    // event itself. The clear's own harness carries the same three, which is what makes the two
    // suites assert the same writer rather than two mock shapes.
    order_events: {
      findMany: async (args: any) => {
        calls.push({ model: "order_events", op: "findMany", args, inTransaction });
        return state.orderEvents ?? [];
      },
      findUnique: async (args: any) => {
        calls.push({ model: "order_events", op: "findUnique", args, inTransaction });
        const key = args?.where?.idempotencyKey;
        return (state.orderEvents ?? []).find((e: any) => e.idempotencyKey === key) ?? null;
      },
      create: async (args: any) => {
        calls.push({ model: "order_events", op: "create", args, inTransaction });
        const row = args?.data ?? {};
        state.orderEvents = [...(state.orderEvents ?? []), row];
        return row;
      },
    },
    reconciliation_work_items: {
      findUnique: async (args: any) => {
        calls.push({ model: "reconciliation_work_items", op: "findUnique", args, inTransaction });
        return state.row;
      },
      updateMany: async (args: any) => {
        calls.push({ model: "reconciliation_work_items", op: "updateMany", args, inTransaction });
        if (state.rowWriteThrows) throw new Error("row write failed");
        return { count: state.row ? 1 : 0 };
      },
    },
    // The event writer moves the row's version with a raw findAndModify, so the transaction client
    // has to answer it: a row carrying the version the write lands on, never an empty value - the
    // writer refuses that shape on purpose, because a row with no version is the state it removes.
    $runCommandRaw: async (command: any) => {
      calls.push({ model: "$runCommandRaw", op: "raw", args: command, inTransaction });
      // The version this write lands on, which is the row's own: the writer computes the number it
      // expects from the row it read and refuses a value past it, so answering a higher one is the
      // "another writer moved this order" refusal rather than a landing.
      const landed = Number(state.stateVersion ?? 1);
      return { n: 1, ok: 1, value: { stateVersion: landed }, cursor: { firstBatch: [] } };
    },
    $transaction: async (fn: any) => {
      inTransaction = true;
      try {
        return await fn(transactionView(client));
      } catch (error) {
        // Recorded so a case can tell a refusal thrown inside the transaction (which rolls it back)
        // from one returned from it (which commits): the two read the same from the result alone.
        state.transactionThrew = true;
        throw error;
      } finally {
        inTransaction = false;
      }
    },
  };
  return { client, calls, state };
};

beforeEach(() => {
  (cancelOrderClaim as jest.Mock).mockClear();
  (releaseReservation as jest.Mock).mockClear();
  (cancelOrderClaim as jest.Mock).mockResolvedValue({ salesRestored: new Set(), releasedRedemptions: [] });
  (releaseReservation as jest.Mock).mockResolvedValue({ released: 1, stuck: 0 });
});

const INPUT = {
  orderId: "order-1",
  actorId: "admin-9",
  note: "Checked the provider, the money came back in full.",
  now: new Date("2026-12-09T08:00:00Z"),
};

const deps = (
  client: any,
  completeOrder: jest.Mock = jest.fn(async (_order: any) => ({ completed: true })),
  // "captured" by default: every case about the completion is about the completion, and the cases
  // that are about the provider's answer pass their own.
  readCaptureState: jest.Mock = jest.fn(async () => "captured"),
) => ({
  prisma: client,
  completeOrder,
  readCaptureState,
});

const writes = (calls: Call[], model: string, op = "updateMany") =>
  calls.filter((call) => call.model === model && call.op === op);

describe("the applier writes the landing and the row in one transaction", () => {
  it("cancels a stamped pending order and records the row in the same transaction", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("cancel");

    // The cancellation is the route's own body, called with the stamp as its guard and the cleared
    // stamp as the data it adds: status, deliveryStatus, restock and the coupon give-back are all
    // inside it, so the decision performs the same cancellation rather than a smaller one.
    expect(cancelClaim).toHaveBeenCalledTimes(1);
    const [txArg, orderArg, itemsArg, optsArg] = cancelClaim.mock.calls[0];
    // The handle is asserted by what it is rather than by identity with the mock's root: a real
    // `$transaction` hands the callback a client of its own, so `toBe(client)` was asserting that the
    // transaction never was one. What the claim must not get is the root, and what it must get is a
    // handle that says it is inside the transaction.
    expect(txArg).not.toBe(client);
    expect(txArg[Symbol.for("prisma.client.transaction.id")]).toEqual(expect.any(String));
    expect(orderArg).toMatchObject({ id: "order-1", status: "pending_payment" });
    // No items: the units are in a reservation the release already returned, and restocking them here
    // would put the sellable count above what it started at.
    expect(itemsArg).toEqual([]);
    // The door's own condition, passed as extraGuard so the helper ANDs it onto the
    // shared arms instead of substituting for them.
    expect(optsArg.extraGuard).toEqual([{ needsReconciliationAt: { not: null } }]);
    expect(optsArg.extraData).toMatchObject({ needsReconciliationAt: null });
    expect(optsArg.asAdmin).toBe(true);
    // The order never completed, so there is no sale to unwind: the helper restocks nothing and
    // releases no redemption, and the reservation released below is the whole of the units.
    expect(optsArg.unitsAlreadyReturned).toBe(true);
    // The units go back before the order leaves pending_payment, which is the ordering the lifecycle
    // job's own comment exists for.
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(cancelClaim.mock.invocationCallOrder[0]);

    const rowWrites = writes(calls, "reconciliation_work_items");
    expect(rowWrites).toHaveLength(1);
    expect(rowWrites[0].args.data).toMatchObject({
      decision: "no_payment_taken",
      decidedBy: "admin-9",
      decidedByType: "admin",
      decisionNote: INPUT.note,
      ownerId: "admin-9",
    });
    expect(rowWrites[0].inTransaction).toBe(true);
  });

  // A case on the order holds its money, and this path was the one unattended closer that did not
  // ask. A buyer could ask on an unpaid or abandoned order, open a case after the 48 hours, and the
  // expiry applier would cancel underneath it and release the stock while the case held the money.
  it("refuses an order a case is holding the money on, and releases nothing", async () => {
    const { client, calls } = fakeClient({
      order: { ...PENDING_STAMPED, fundsFrozenAt: new Date("2026-12-08T00:00:00Z") },
    });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("case_holds_money");
    // The sentence the cancel route prints for the same fact, from the one place that holds it -
    // not "this order is not there", which is what a filtered read would have said.
    expect(result.sentence).toBe(
      "A case is open on this order, so its money is held. It can only be refunded by that case's decision.",
    );
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(cancelClaim).not.toHaveBeenCalled();
    expect(writes(calls, "orders")).toHaveLength(0);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("refuses on the other half of the clause too: an open case id with no freeze", async () => {
    const { client, calls } = fakeClient({ order: { ...PENDING_STAMPED, openCaseId: "case-1" } });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("case_holds_money");
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(writes(calls, "orders")).toHaveLength(0);
  });

  // The release used to run before the transaction was opened, so a case hold landing between the
  // two found the units already returned and nothing left to refuse. It now runs inside the
  // decision's own transaction, before the claim that takes the order out of pending_payment.
  it("gives the units back inside the decision's own transaction, not before it", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("applied");
    const [releaseArgs] = release.mock.calls[0];
    // A transaction handle rather than the root client: the release joins the transaction that also
    // writes the row and cancels the order, so the three land or fall back together.
    expect(releaseArgs.tx).toBeDefined();
    expect(releaseArgs.tx).not.toBe(client);
    expect(releaseArgs.tx[Symbol.for("prisma.client.transaction.id")]).toEqual(expect.any(String));
    // And the order inside that transaction: the row first, then the units, then the claim - the
    // claim is what takes the order out of the status the release is keyed on, so it cannot go first.
    // The row write it shares the transaction with, and the claim it must still come before: the
    // claim is what takes the order out of the status the release is keyed on.
    expect(writes(calls, "reconciliation_work_items")[0].inTransaction).toBe(true);
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(cancelClaim.mock.invocationCallOrder[0]);
  });

  it("refuses, and rolls the decision back, when the release cannot finish inside the transaction", async () => {
    // A stuck release used to answer before anything was written. Inside the transaction it throws,
    // so the row the decision had already written is rolled back with it rather than left recorded
    // against an order whose units stayed held.
    const { client, calls, state } = fakeClient({ order: PENDING_STAMPED });
    release.mockResolvedValueOnce({ released: 0, stuck: 1 });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("reservation_stuck");
    // Thrown, not returned: a refusal returned from inside the transaction body commits it, which
    // would record a decision against an order whose units stayed held.
    expect(state.transactionThrew).toBe(true);
    expect(result.sentence).toBe(
      "The units this order still holds could not be given back, so it was not cancelled: it keeps its stamp and this row stays open, and the next attempt retries the release. Nothing was recorded.",
    );
    expect(cancelClaim).not.toHaveBeenCalled();
    expect(writes(calls, "orders")).toHaveLength(0);
  });

  it("clears the stamp on a Paid order without touching the status or the money", async () => {
    const { client, calls } = fakeClient({ order: PAID_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("clear_stamp");
    const data = writes(calls, "orders")[0].args.data;
    expect(data).toEqual({
      needsReconciliationAt: null,
      reconciliationClearedAt: INPUT.now,
      reconciliationClearedBy: "admin-9",
      reconciliationClearedReason: INPUT.note.slice(0, 500),
    });
  });

  it("refuses when the order moved under the read", async () => {
    const { client } = fakeClient({ order: PENDING_STAMPED, orderWriteCount: 0 });
    cancelClaim.mockResolvedValue(false);
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
  });

  it("refuses and writes nothing at all when the decision cannot land", async () => {
    const { client, calls } = fakeClient({ order: PAID_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_paid");
    expect(calls.filter((call) => call.op !== "findUnique" && call.op !== "findFirst")).toHaveLength(0);
  });
});

describe("the blocking findings from the review round", () => {
  it("F1: refuses and records nothing when the reservation cannot be released", async () => {
    release.mockResolvedValue({ released: 0, stuck: 1 });
    const { client } = fakeClient({ order: PENDING_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("reservation_stuck");
    expect(cancelClaim).not.toHaveBeenCalled();
  });

  it("F2: payment_taken refuses an order carrying a refund, and names payment_refunded", async () => {
    const order = { ...PENDING_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const { client } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("refund_on_record");
    expect(result.sentence).toContain("payment refunded");
    expect(cancelClaim).not.toHaveBeenCalled();
  });

  it("F3: refuses to clear a stamp another writer wrote", async () => {
    const order = { ...PAID_STAMPED, reconciliationKind: "dispute" };
    const { client, calls } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("stamp_not_expiry");
    expect(result.sentence).toContain("dispute");
    expect(writes(calls, "orders")).toHaveLength(0);
  });

  it("F3: refuses to complete an order stamped by another writer", async () => {
    const order = { ...PENDING_STAMPED, reconciliationKind: "lost_claim" };
    const { client } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("stamp_not_expiry");
    expect(cancelClaim).not.toHaveBeenCalled();
  });

  it("F3: clears the stamp the expiry sweep wrote", async () => {
    const order = { ...PAID_STAMPED, reconciliationKind: "payment_unconfirmed_at_expiry" };
    const { client } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });
    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("clear_stamp");
  });

  it("F4: records the row before the order, so a taken row writes nothing on the order", async () => {
    const { client } = fakeClient({
      order: PENDING_STAMPED,
      row: { id: "row-1", ownerId: null, decidedAt: new Date("2026-12-08T00:00:00Z") },
    });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("row_already_decided");
    expect(cancelClaim).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("F4: a lost order CAS rolls the row write back and refuses", async () => {
    const { client, calls } = fakeClient({ order: PAID_STAMPED, orderWriteCount: 0 });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
    // The row was written first and the throw rolled the transaction back; the fake cannot roll back,
    // so what is asserted is the order: the row write happened before the order write.
    const rowWrite = writes(calls, "reconciliation_work_items")[0];
    const orderWrite = writes(calls, "orders")[0];
    expect(rowWrite).toBeTruthy();
    expect(orderWrite).toBeTruthy();
    expect(calls.indexOf(rowWrite)).toBeLessThan(calls.indexOf(orderWrite));
  });
});

describe("the recorded arm writes no order field, and checks the target inside the transaction", () => {
  it("records an already-cancelled order without an order write", async () => {
    const { client, calls } = fakeClient({ order: CANCELLED_UNSTAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("recorded");
    expect(result.landing).toBe("already_cancelled");
    expect(writes(calls, "orders")).toHaveLength(0);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(1);
    // The target check reads the order inside the transaction that decides the row: the state it was
    // checked against is the state at the moment the row is decided.
    const reads = writes(calls, "orders", "findUnique");
    expect(reads.some((call) => call.inTransaction)).toBe(true);
  });

  it("refuses the write when the refund marker moved between the read and the write", async () => {
    // The decision reads a row with no marker, and a markerless row takes the writer's absolute arm:
    // it records the 8,000 it is settling as a figure, not as an addition. A refund of 5,000 settles
    // in the window before the write lands, so the row holds 5,000 when the write arrives. Unpinned,
    // the write replaces that with its own 8,000 and the record says 8,000 went back when 13,000 did
    // - money the shop paid out and its own books do not show. Pinned, the write is refused, the
    // sweep reads again, and the second read records 13,000.
    const order = {
      ...CANCELLED_REFUNDED,
      needsReconciliationAt: new Date("2026-12-01T10:00:00Z"),
      total: 80,
      refundedMinor: 8000,
      refundSettledMinor: null,
    };
    const { client, state } = fakeClient({ order, settledNow: 5000 });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    // The row first, because the row is the money: it still carries the 5,000 that settled under it,
    // not the 13,000 the refused increment would have made it claim. Asserting the refusal first
    // would let a reader see "applied" and never see the figure, which is how a comment came to
    // claim a number this case could not read.
    expect(state.order.refundSettledMinor).toBe(5000);
    // And the refusal is the applier's own: a claim that matched nothing is an order that moved.
    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
  });

  it("refuses the increment when the marker moved under it, so the row cannot claim more than moved", async () => {
    // The other arm. This row carries a marker, so the writer sends `{ increment: 8000 }` rather than
    // a figure - the shortfall between the marker it read (5,000) and the 13,000 the record will say
    // went back. That shortfall already covers a 5,000 refund whose own marker write is in flight;
    // when it lands first the row holds 10,000, and an unpinned increment of 8,000 puts the row at
    // 18,000 for money that moved 13,000. Pinned, the write is refused and the sweep reads again.
    // The double used to place the 10,000 again on the second write of the decision, which reset the
    // row after the increment had moved it and hid the overshoot; it places it once now.
    const order = {
      ...CANCELLED_REFUNDED,
      needsReconciliationAt: new Date("2026-12-01T10:00:00Z"),
      total: 130,
      refundedMinor: 13000,
      refundSettledMinor: 5000,
    };
    const { client, state } = fakeClient({ order, settledNow: 10000 });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    // The row first: it holds the 10,000 that settled under it, not the 18,000 the refused increment
    // would have added up to.
    // The row, and it is the overshoot: with the write refused it holds the 10,000 that settled
    // under it. With the pin removed the increment lands on that 10,000 and the row reads 18,000 for
    // money that moved 13,000 - measured, by removing the pin, not argued from the arm.
    expect(state.order.refundSettledMinor).toBe(10000);
    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
  });

  it("confirms the refund on a cancelled, stamped order and writes no amount", async () => {
    const { client, calls } = fakeClient({
      order: { ...CANCELLED_REFUNDED, needsReconciliationAt: new Date("2026-12-01T10:00:00Z") },
    });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("refund_recorded");
    const data = writes(calls, "orders")[0].args.data;
    expect(data).toMatchObject({ needsReconciliationAt: null, refundStatus: "refunded", refundOwedMinor: null, refundSettledBaseMinor: null });
    // The status is already Cancelled and the amount is already on the record: neither is written.
    expect(data).not.toHaveProperty("status");
    expect(data).not.toHaveProperty("refundedMinor");
  });


  it("records an already-refunded order without an order write", async () => {
    const { client, calls } = fakeClient({ order: CANCELLED_REFUNDED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(result.arm).toBe("recorded");
    expect(result.landing).toBe("already_refunded");
    expect(writes(calls, "orders")).toHaveLength(0);
  });

  it("answers the retry of a completion that could not record its row", async () => {
    // The completion lands, the row write fails. The retry must not complete the order a second time,
    // and it must not be refused for the change the first attempt made.
    const first = fakeClient({ order: PENDING_STAMPED });
    first.state.rowWriteThrows = true;
    const completeOrder = jest.fn(async (order: any) => {
      order.status = "Paid";
      order.needsReconciliationAt = null;
      return { completed: true };
    });

    await expect(
      applyExpiryDecision(deps(first.client, completeOrder), { ...INPUT, decision: "payment_taken" }),
    ).rejects.toThrow("row write failed");
    expect(completeOrder).toHaveBeenCalledTimes(1);

    // The row write is fine on the retry; the order is not completed a second time.
    first.state.rowWriteThrows = false;
    const retry = await applyExpiryDecision(deps(first.client, completeOrder), { ...INPUT, decision: "payment_taken" });
    expect(completeOrder).toHaveBeenCalledTimes(1);
    expect(retry.arm).toBe("recorded");
    expect(retry.landing).toBe("already_completed");
    expect(writes(first.calls, "orders")).toHaveLength(0);
  });
});

describe("the completion landing orders the two writes the only safe way", () => {
  it("completes first and records second, and records nothing when the completion refuses", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });
    const completeOrder = jest.fn(async (order: any) => {
      order.status = "Paid";
      order.needsReconciliationAt = null;
      return { completed: true };
    });
    const result = await applyExpiryDecision(deps(client, completeOrder), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("complete");
    expect(completeOrder).toHaveBeenCalledTimes(1);
    // The completion writes the order through its own call; this module writes no order field for it.
    expect(writes(calls, "orders")).toHaveLength(0);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(1);
  });

  it("records nothing when the units ran out", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });
    const completeOrder = jest.fn(async () => ({ completed: false, refusal: "stock_short" }));
    const result = await applyExpiryDecision(deps(client, completeOrder), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("stock_short");
    expect(result.sentence).toContain("payment refunded");
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("records nothing when the order has no buyer", async () => {
    const { client, calls } = fakeClient({ order: { ...PENDING_STAMPED, userId: null } });
    const completeOrder = jest.fn(async () => ({ completed: false, refusal: "no_buyer" }));
    const result = await applyExpiryDecision(deps(client, completeOrder), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("no_buyer");
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });
});

describe("a refund this decision records reaches the seller's ledger", () => {
  const writer = () =>
    require("../../apps/order-service/src/utils/seller-ledger-write").syncSellerLedgerInTransaction as jest.Mock;

  beforeEach(() => writer().mockClear());

  it("syncs the reversal in the same transaction as the refund it records", async () => {
    const order = { ...PENDING_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const { client } = fakeClient({ order });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(result.landing).toBe("cancel_refunded");
    expect(writer()).toHaveBeenCalledTimes(1);
    expect(writer()).toHaveBeenCalledWith("order-1", client, {
      refundEventId: "expiry-decision-refund",
    });
  });

  it("does not sync on a landing that records no refund", async () => {
    const { client } = fakeClient({ order: PENDING_STAMPED });

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.landing).toBe("cancel");
    expect(writer()).not.toHaveBeenCalled();
  });
});

describe("a refund this decision records says so in the order's log", () => {
  // The column moves and, before this cut, the log never heard about it, so the row carried a settled
  // figure with no event behind it. These cases assert against what the double REMEMBERED being
  // written - the event's own fields and its count - not against the fact that a call happened,
  // which a double that shrugs would satisfy.
  const settledEvents = (state: any) =>
    (state.orderEvents ?? []).filter((e: any) => e?.kind === "refund_settled");
  const priorSettled = (amountMinor: number) => ({
    seq: 1,
    kind: "refund_settled",
    actorType: "system",
    at: new Date("2026-12-01T10:00:00.000Z"),
    data: { amountMinor, full: false },
  });

  it("appends the increment, not the figure the row now holds", async () => {
    // The column already stands at the total - which is what makes this landing fire at all - and
    // the marker is 10000 behind it, so the increment is the marker's shortfall and the column does
    // not move. A writer that appended the figure the row holds would write 30000; a writer that
    // appended the column's increment would write 0. This row says 10000.
    const order = {
      ...PENDING_STAMPED,
      total: 300,
      refundStatus: "refunded",
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    };
    const { client, state } = fakeClient({ order });
    state.orderEvents = [priorSettled(20000)];

    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });
    expect(result.landing).toBe("cancel_refunded");

    const appended = settledEvents(state).slice(1);
    expect(appended).toHaveLength(1);
    expect(appended[0].data).toMatchObject({ amountMinor: 10000 });
    // The log's sum is the column's figure: 20000 it already carried, 10000 this write moved.
    const folded = deriveOrderState(state.orderEvents as any);
    expect(folded?.refundedMinor).toBe(30000);
  });

  it("writes one event when the same decision is applied twice", async () => {
    // The branch this drives is `cancel_refunded` (decision `payment_refunded`), and it is the one
    // that passes no refund ids - so its key is the figure fallback, and the second run has to find
    // its own event rather than append another.
    const order = {
      ...PENDING_STAMPED,
      total: 300,
      refundStatus: "refunded",
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    };
    const { client, state } = fakeClient({ order });
    state.orderEvents = [priorSettled(20000)];

    await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });
    const afterFirst = settledEvents(state).length;
    await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(afterFirst).toBe(2);
    expect(settledEvents(state)).toHaveLength(2);
    // One event for this write, and the arm its key came from: this site passes no refund ids by
    // design, so it must sit on the figure fallback. A `toBeDefined()` here would be true whatever
    // the key was - the empty-string fallback is defined - and would say nothing about the arm.
    const appended = settledEvents(state)[1];
    // The arm the key came from, not merely that a key exists: this site passes no refund ids by
    // design, so its key must be the figure fallback `provider-refund:raise:<increment>:<markerAfter>`.
    // If someone later threads the sweep's refund ids through, the key becomes `provider-refund:<id>`
    // and this reds - which is the point, because the site would have moved onto the other arm.
    const key = String(appended.idempotencyKey ?? "");
    expect(key).toMatch(/provider-refund:raise:\d+:\d+$/);
  });
});

describe("the refund arm records no amount", () => {
  it("writes the status and the owed amount only, never the refunded figure", async () => {
    const order = { ...PENDING_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const { client } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(result.arm).toBe("applied");
    // The cancellation carries the refund fields as extraData, so they land in the same write as the
    // status, the delivery stop and the restock.
    const opts = cancelClaim.mock.calls[0][3];
    const data = opts.extraData;
    // cancel_refunded on a pending order: the landing is the refund one, but the order still never
    // completed, so it is the held shape. Reading the shape off the landing would restock a sale that
    // never happened.
    expect(opts.unitsAlreadyReturned).toBe(true);
    expect(data).toMatchObject({ needsReconciliationAt: null, refundStatus: "refunded" });
    // The rule providerRefundWrite already owns: refunded <= recorded is nothing to add. The record
    // covers the total (that is what the kind means), so this arm never writes a number.
    expect(data).not.toHaveProperty("refundedMinor");
    expect(data.refundOwedMinor).toBeNull();
  });

  it("on a Paid order the same landing is the committed shape: restock, no reservation", async () => {
    const order = { ...PAID_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const { client } = fakeClient({ order });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_refunded" });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("cancel_refunded");
    // Completion took these units off the counter and wrote the redemption, so this arm puts both
    // back - and there is no reservation left, so it asks for none.
    expect(cancelClaim.mock.calls[0][3].unitsAlreadyReturned).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it("takes the amount from the order, not from the request", async () => {
    const order = { ...PENDING_STAMPED, refundStatus: "refunded", refundedMinor: 45000 };
    const { client } = fakeClient({ order });
    // The route carries no amount field at all; this asserts that even a body that smuggles one
    // changes nothing about the write.
    const result = await applyExpiryDecision(deps(client), {
      ...INPUT,
      decision: "payment_refunded",
      ...({ refundedMinor: 99999, amount: 99999 } as any),
    });

    expect(result.arm).toBe("applied");
    expect(cancelClaim.mock.calls[0][3].extraData).not.toHaveProperty("refundedMinor");
    expect(result.sentence).toContain("450.00 EGP");
  });
});

describe("a hold writes no order field and leaves the row open", () => {
  it("writes the hold columns with decidedAt unset", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "still_unknown" });

    expect(result.arm).toBe("held");
    expect(calls.filter((call) => call.model === "orders" && call.op !== "findUnique" && call.op !== "findFirst")).toHaveLength(0);
    const rowWrites = writes(calls, "reconciliation_work_items");
    expect(rowWrites).toHaveLength(1);
    expect(rowWrites[0].args.data).toEqual({
      heldAt: INPUT.now,
      heldBy: "admin-9",
      heldReason: INPUT.note.slice(0, 500),
      // A day from the decision's own clock, not from the row's old due time (row 1295).
      dueAt: new Date(INPUT.now.getTime() + 24 * 60 * 60 * 1000),
    });
    // decidedAt is not in the write, and the where requires it to be unset: a hold is not a decision.
    expect(rowWrites[0].args.data).not.toHaveProperty("decidedAt");
    expect(JSON.stringify(rowWrites[0].args.where)).toContain("decidedAt");
  });
});

describe("the row is the record, and only one decision can be it", () => {
  it("refuses a decision on a row that already has one", async () => {
    const { client, calls } = fakeClient({
      order: CANCELLED_UNSTAMPED,
      row: { id: "row-1", ownerId: "admin-1", decidedAt: new Date("2026-12-08T00:00:00Z") },
    });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("row_already_decided");
    expect(result.sentence).toBe(ROW_DECIDED_SENTENCE);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("keeps the owner the row already had", async () => {
    const { client, calls } = fakeClient({
      order: CANCELLED_UNSTAMPED,
      row: { id: "row-1", ownerId: "admin-1", decidedAt: null },
    });
    await applyExpiryDecision(deps(client), { ...INPUT, decision: "no_payment_taken" });

    expect(writes(calls, "reconciliation_work_items")[0].args.data.ownerId).toBe("admin-1");
  });
});

describe("the options the screen renders are the plans the handler runs", () => {
  it("carries the landing sentence and the refusal reason for every decision", () => {
    const options = expiryDecisionOptions(PENDING_STAMPED);
    expect(options.map((option) => option.decision)).toEqual([
      "payment_taken",
      "no_payment_taken",
      "payment_refunded",
      "still_unknown",
    ]);
    const refund = options.find((option) => option.decision === "payment_refunded")!;
    expect(refund.enabled).toBe(false);
    expect(refund.disabledReason).toBe(planExpiryDecision(PENDING_STAMPED, "payment_refunded").sentence);
    const taken = options.find((option) => option.decision === "payment_taken")!;
    expect(taken.enabled).toBe(true);
    expect(taken.sentence).toBe(COMPLETE_SENTENCE);
  });

  it("puts the amount on the refund option only when the refund can be recorded", () => {
    const refundable = expiryDecisionOptions({ ...CANCELLED_UNSTAMPED, refundStatus: "refunded", refundedMinor: 45000 });
    expect(refundable.find((option) => option.decision === "payment_refunded")!.refundAmountMinor).toBe(45000);
    const notRefundable = expiryDecisionOptions(CANCELLED_UNSTAMPED);
    expect(notRefundable.find((option) => option.decision === "payment_refunded")!.refundAmountMinor).toBeNull();
    expect(notRefundable.find((option) => option.decision === "payment_taken")!.refundAmountMinor).toBeNull();
  });
});

describe("payment_taken asks the provider before it records a sale", () => {
  const CARD: ExpiryOrderFacts = {
    ...PENDING_STAMPED,
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
  };
  const answer = (state: string) => jest.fn(async () => state);

  it("asks about the order's own payment, and refuses a payment the provider says was never taken", async () => {
    const { client, calls } = fakeClient({ order: CARD });
    const completeOrder = jest.fn(async () => ({ completed: true }));
    const readCaptureState = answer("not-captured");

    const result = await applyExpiryDecision(
      deps(client, completeOrder, readCaptureState),
      { ...INPUT, decision: "payment_taken" },
    );

    expect(readCaptureState).toHaveBeenCalledWith({
      id: "order-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("payment_not_captured");
    expect(result.sentence).toBe(PAYMENT_NOT_CAPTURED_SENTENCE);
    // Nothing was changed: no completion, no order write, no row write, so the row is still work.
    expect(completeOrder).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.model === "orders" && call.op !== "findUnique" && call.op !== "findFirst")).toHaveLength(0);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("refuses an order that carries no intent, with a sentence that does not claim the provider answered", async () => {
    // Row 1301: a card order with no paymentIntentId answered "not-captured", and the refusal said
    // "the provider does not report its intent as succeeded" - a claim about a read that never
    // happened, on an order that has no intent to report. The state is its own now.
    const { client, calls } = fakeClient({ order: CARD });
    const completeOrder = jest.fn(async () => ({ completed: true }));
    const readCaptureState = answer("no-intent");

    const result = await applyExpiryDecision(
      deps(client, completeOrder, readCaptureState),
      { ...INPUT, decision: "payment_taken" },
    );

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("payment_no_intent");
    expect(result.sentence).toBe(NO_PAYMENT_INTENT_SENTENCE);
    expect(result.sentence).not.toMatch(/does not report its intent as succeeded/);
    expect(completeOrder).not.toHaveBeenCalled();
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("refuses on a provider it could not read, and says so rather than guessing", async () => {
    const { client, calls } = fakeClient({ order: CARD });
    const completeOrder = jest.fn(async () => ({ completed: true }));
    const result = await applyExpiryDecision(deps(client, completeOrder, answer("unknown")), {
      ...INPUT,
      decision: "payment_taken",
    });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("capture_unknown");
    expect(result.sentence).toBe(CAPTURE_UNKNOWN_SENTENCE);
    expect(completeOrder).not.toHaveBeenCalled();
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("refuses when the read answers that the rail has no implementation, on a rail the plan let through", async () => {
    // The plan refuses the unsupported rail before this read runs (the case below proves that), so in
    // production this arm is the applier's own last line rather than the path a Paymob order takes:
    // it fires for a caller that reaches the applier without the plan, or for a rail the helper does
    // not yet know and the read does. Driving it here with a card order and a read that answers
    // not-supported is what keeps it honest - a case that used a Paymob order would pass on the
    // plan's refusal and never reach this branch at all.
    const { client, calls } = fakeClient({
      order: { ...PENDING_STAMPED, paymentMethod: "Credit Card", paymentIntentId: "pi_1" },
    });
    const completeOrder = jest.fn(async () => ({ completed: true }));
    const result = await applyExpiryDecision(deps(client, completeOrder, answer("not-supported")), {
      ...INPUT,
      decision: "payment_taken",
    });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("capture_unsupported");
    expect(result.sentence).toBe(CAPTURE_UNSUPPORTED_SENTENCE);
    expect(completeOrder).not.toHaveBeenCalled();
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("records the sale the provider confirms, and clears the stamp in the same landing", async () => {
    const { client, calls } = fakeClient({ order: CARD });
    const completeOrder = jest.fn(async (order: any) => {
      order.status = "Paid";
      order.needsReconciliationAt = null;
      return { completed: true };
    });
    const result = await applyExpiryDecision(deps(client, completeOrder, answer("captured")), {
      ...INPUT,
      decision: "payment_taken",
    });

    expect(completeOrder).toHaveBeenCalledTimes(1);
    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("complete");
    expect(result.sentence).toBe(COMPLETE_SENTENCE);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(1);
  });

  it("completes a cash order without asking a provider, because no provider holds its money", async () => {
    // The real capture read, not a mock: cash returns not-applicable before any provider is loaded,
    // so a completion here is the proof that no provider was asked.
    const { client } = fakeClient({
      order: { ...PENDING_STAMPED, paymentMethod: "Cash on Delivery", paymentIntentId: null },
    });
    const completeOrder = jest.fn(async (order: any) => {
      order.status = "Paid";
      order.needsReconciliationAt = null;
      return { completed: true };
    });
    const result = await applyExpiryDecision(
      { prisma: client, completeOrder, readCaptureState: captureStateAtProvider },
      { ...INPUT, decision: "payment_taken" },
    );

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("complete");
    expect(completeOrder).toHaveBeenCalledTimes(1);
  });

  it("does not ask when the order is already Paid: that landing only clears a foreign stamp", async () => {
    const { client } = fakeClient({
      order: { ...PAID_STAMPED, paymentMethod: "Credit Card", paymentIntentId: "pi_1" },
    });
    const readCaptureState = jest.fn(async () => "not-captured");
    const result = await applyExpiryDecision(deps(client, jest.fn(), readCaptureState), {
      ...INPUT,
      decision: "payment_taken",
    });

    expect(result.arm).toBe("applied");
    expect(result.landing).toBe("clear_stamp");
    expect(readCaptureState).not.toHaveBeenCalled();
  });
});

describe("a hold re-dues the row a day out, from the decision's clock", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("re-dues from the second look rather than from the row's old due time", async () => {
    // The row was due a week ago, which is exactly the row that would otherwise go overdue for
    // ever. Two looks a week apart must each push the due time a day out from their own clock.
    const { client, calls } = fakeClient({
      order: PENDING_STAMPED,
      row: { id: "row-1", ownerId: null, decidedAt: null, dueAt: new Date("2026-12-01T08:00:00Z") },
    });

    const first = new Date("2026-12-09T08:00:00Z");
    const second = new Date("2026-12-16T08:00:00Z");
    await applyExpiryDecision(deps(client), { ...INPUT, decision: "still_unknown", now: first });
    await applyExpiryDecision(deps(client), { ...INPUT, decision: "still_unknown", now: second });

    const rowWrites = writes(calls, "reconciliation_work_items");
    expect(rowWrites).toHaveLength(2);
    expect(rowWrites[0].args.data.dueAt).toEqual(new Date(first.getTime() + DAY));
    expect(rowWrites[1].args.data.dueAt).toEqual(new Date(second.getTime() + DAY));
    // The second hold overwrites the look, and still records no decision.
    expect(rowWrites[1].args.data.heldAt).toEqual(second);
    expect(rowWrites[1].args.data).not.toHaveProperty("decidedAt");
    expect(rowWrites[1].args.data).not.toHaveProperty("decision");
  });
});

describe("the rail with no capture implementation is refused before anyone asks", () => {
  const PAYMOB: ExpiryOrderFacts = { ...PENDING_STAMPED, paymentMethod: "Paymob", paymentIntentId: "pm_1" };

  it("marks payment_taken unavailable on the plan, with the refusal's own sentence", () => {
    const plan = planExpiryDecision(PAYMOB, "payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.reason).toBe("capture_unsupported");
    expect(plan.sentence).toBe(CAPTURE_UNSUPPORTED_SENTENCE);

    const option = expiryDecisionOptions(PAYMOB).find((entry) => entry.decision === "payment_taken");
    expect(option?.enabled).toBe(false);
    expect(option?.disabledReason).toBe(CAPTURE_UNSUPPORTED_SENTENCE);
  });

  it("agrees with the provider function about which rail is unsupported", () => {
    // The helper and the read answer from the same rule, so the plan cannot disable an option the
    // read would allow, or allow one it would refuse.
    expect(isUnsupportedCaptureRail("Paymob")).toBe(true);
    expect(isUnsupportedCaptureRail("paymob")).toBe(true);
    expect(isUnsupportedCaptureRail("Credit Card")).toBe(false);
    expect(isUnsupportedCaptureRail(null)).toBe(false);
    expect(captureStateAtProvider({ paymentMethod: "Paymob", paymentIntentId: "pm_1" })).resolves.toBe("not-supported");
  });

  it("refuses the decision on that rail without asking the provider at all", async () => {
    const { client, calls } = fakeClient({ order: PAYMOB });
    const readCaptureState = jest.fn(async () => "captured");
    const completeOrder = jest.fn(async () => ({ completed: true }));
    const result = await applyExpiryDecision(deps(client, completeOrder, readCaptureState), {
      ...INPUT,
      decision: "payment_taken",
    });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("capture_unsupported");
    expect(readCaptureState).not.toHaveBeenCalled();
    expect(completeOrder).not.toHaveBeenCalled();
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1463. The "order moved" sentence said "while this decision was being recorded: it is now
// Paid and still stamped" about an order that was Paid and stamped when it was read and had not
// changed. It told an admin to reload a queue whose row was exactly what the queue showed. A
// sentence that claims a move is only true when there was one, so each case here has its twin: the
// same state read with no move, and the same state after one. Neither passes on a sentence that
// says the same thing for both.
// ---------------------------------------------------------------------------------------------
describe("the order-moved refusal says a move only when there was one", () => {
  // A status this decision has no landing for, read once and not changed.
  const RETURNED_STAMPED = { ...PENDING_STAMPED, status: "Returned" };
  const CLAIMS_A_MOVE = /moved|changed|while this decision was being recorded/i;

  it("an order read in a state the decision has nothing to do with is told as found, with no move claimed", async () => {
    const { client, calls } = fakeClient({ order: RETURNED_STAMPED });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
    expect(result.sentence).toContain("Returned");
    expect(result.sentence).toContain("still stamped");
    expect(result.sentence).not.toMatch(CLAIMS_A_MOVE);
    expect(writes(calls, "orders")).toHaveLength(0);
    expect(writes(calls, "reconciliation_work_items")).toHaveLength(0);
  });

  it("the plan the queue renders says the same, with no move claimed", () => {
    const plan = planExpiryDecision(RETURNED_STAMPED, "payment_taken");
    expect(plan.arm).toBe("refused");
    if (plan.arm !== "refused") throw new Error("unreachable");
    expect(plan.sentence).toContain("Returned");
    expect(plan.sentence).not.toMatch(CLAIMS_A_MOVE);
  });

  it("an order that changed between the first read and the one inside the transaction is told as a move, with its state now", async () => {
    const { client, calls } = fakeClient({ order: PENDING_STAMPED });
    // The first read lets the decision through; the one inside the transaction finds another state.
    // The applier's read is a findFirst now, because it carries the "no case holds the money"
    // clause, so the two reads are told apart by the op rather than by a queue of answers.
    client.orders.findFirst = async (args: any) => {
      calls.push({ model: "orders", op: "findFirst", args, inTransaction: false });
      return PENDING_STAMPED;
    };
    client.orders.findUnique = async (args: any) => {
      calls.push({ model: "orders", op: "findUnique", args, inTransaction: true });
      return RETURNED_STAMPED;
    };
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
    expect(result.sentence).toMatch(/moved while this decision was being recorded/);
    expect(result.sentence).toContain("it is now Returned and still stamped");
    expect(writes(calls, "orders")).toHaveLength(0);
  });

  it("a lost compare-and-swap is a move, and names the state it read as the state it read, not as the state now", async () => {
    const { client } = fakeClient({ order: PAID_STAMPED, orderWriteCount: 0 });
    const result = await applyExpiryDecision(deps(client), { ...INPUT, decision: "payment_taken" });

    expect(result.arm).toBe("refused");
    expect(result.reason).toBe("order_moved");
    expect(result.sentence).toMatch(/changed while this decision was being recorded/);
    expect(result.sentence).toContain("It was Paid and still stamped when it was read");
    // The old sentence's exact claim, about an order that was in that state when read.
    expect(result.sentence).not.toMatch(/it is now Paid/i);
  });
});
