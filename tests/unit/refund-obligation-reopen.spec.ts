import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
import { readFileSync } from "fs";
import { join } from "path";
import { transactionView } from "../helpers/interactive-transaction-fixture";
// Row 1636, then row 2046. A chargeback loss can strand the refund it interrupted: the order's
// refund state goes to "disputed", the drain writes nothing to it, and
// `charge.dispute.funds_reinstated` clears the state and stops there. This spec is about the
// re-open that gives that refund a path back.
//
// The double below evaluates each where against the fixture's orders instead of answering a
// fixed shape, and that is the difference between this file and the one it replaces. The defect
// row 2046 records was invisible to a double that answered: the first read asked whether the
// CLEARED order was one the drain may close, and the ids this helper is handed are orders whose
// status a win never moves - a paid order stays paid - so the read matched nothing on every
// call and the helper never fired, while a double that returned a row for any read kept the
// spec green. A double that applies the query sees it, and the first case here is that shape.
//
// It throws on a clause it does not model, so a query that grows a filter this double cannot
// read fails loudly instead of matching by accident.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

beforeEach(() => {
  resetRawCommandDoubles();
});

import { reopenRefundObligationForClearedLoss } from "../../apps/order-service/src/utils/refund-obligation-reopen";

const DISPUTE = "dp_1";

/** An order as the two reads see it: its status, its refund state, and who holds it. */
type OrderRow = {
  id: string;
  sessionId?: string | null;
  status?: string;
  refundStatus?: string | null;
  openCaseId?: string | null;
  fundsFrozenAt?: Date | null;
};

const fieldMatches = (present: boolean, value: any, cond: any): boolean => {
  // Prisma on Mongo does not match a negated literal, or `null`, against an absent field
  // (packages/libs/mongo/unset.ts), so absent and explicit null are kept apart here too.
  if (cond === null) return present && value === null;
  if (typeof cond !== "object") return present && value === cond;
  if ("in" in cond) return present && (cond.in as any[]).includes(value);
  if ("notIn" in cond) return present && !(cond.notIn as any[]).includes(value);
  if ("isSet" in cond) return cond.isSet ? present : !present;
  if ("isEmpty" in cond) return Array.isArray(value) && value.length === 0;
  if ("has" in cond) return Array.isArray(value) && value.includes(cond.has);
  throw new Error(`the double does not model this clause: ${JSON.stringify(cond)}`);
};

const matches = (doc: Record<string, any>, where: any): boolean => {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === "AND") {
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.every((clause) => matches(doc, clause))) return false;
      continue;
    }
    if (key === "OR") {
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.some((clause) => matches(doc, clause))) return false;
      continue;
    }
    if (key === "NOT") {
      // Prisma's client ANDs a presence guard beside a negation, so a negated condition on a field
      // the document does not carry matches nothing rather than everything. Without the guard this
      // arm would answer "matches" for every row written before the field existed, which is the
      // reading the source comment used to carry. The guard here MODELS a pipeline that was
      // measured on this clause on 16 December on a real client with logging on - it does not
      // establish it, and this double agreeing with itself would prove nothing.
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.every((clause: any) => Object.keys(clause).every((field) => field in doc))) return false;
      if (list.some((clause: any) => matches(doc, clause))) return false;
      continue;
    }
    if (!fieldMatches(key in doc, doc[key], cond)) return false;
  }
  return true;
};

const pick = (row: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...row };
  const out: Record<string, any> = {};
  for (const [key, wanted] of Object.entries(select)) if (wanted) out[key] = row[key];
  return out;
};

type State = {
  /** Orders a case still stands on: an open case, or one whose decision kept the money. */
  cases?: string[];
  /** Case rows as the predicate reads them, for a case that decided to refund. */
  casedRows?: Array<{ orderId: string; status?: string | null; decisionOutcome?: string | null }>;
  /** The session's obligation row as the drain reads it. */
  obligation?: { id: string; status: string } | null;
  /** What the re-open claim answers. 1 is "this delivery re-opened it". */
  reopenClaimCount?: number;
  /**
   * The obligation row the re-open claim's own `where` is evaluated against, for a case that is
   * about which row shapes the claim selects rather than about what happens after it selects one.
   * Supplying it turns the claim from a fixed count into an evaluation; every other case leaves it
   * out and keeps the count it always had.
   */
  claimRow?: Record<string, any>;
  /** What the drain's own claim answers. */
  drainClaimCount?: number;
};

const makeDb = (rows: OrderRow[], state: State = {}) => {
  // One store for the version move, read by the row read as well as answered by the write. A case
  // that appends twice to one order reads the number its first append left, which is what the server
  // does; a row read pinned at 0 while the store climbed made the second reply look like another
  // writer's move.
  const raw = require("../helpers/raw-command").rawCommandDouble();
  const db: any = {
    orders: {
      findMany: jest.fn(async (args: any) =>
        rows.filter((row) => matches(row, args?.where)).map((row) => pick(row, args?.select)),
      ),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(async (args: any) => ({
        sessionId: "sess-1",
        stateVersion: raw.versions.get(String(args?.where?.id)) ?? 0,
      })),
    },
    order_cases: {
      // Whole rows from the both-types reader; the double applies the match itself, so the store
      // is the row list and the projection the reader may send is not part of the contract.
      // The typed read this cut replaced, modelled rather than removed: an `orderId` filter is
      // cast to an ObjectId, so a row whose column holds a plain string is invisible to it.
      findMany: jest.fn(async () => []),
      aggregateRaw: caseRowsAggregateRaw([
        ...(state.casedRows ?? []).map((row: any, i: number) => ({ id: row.id ?? `case-cased-${i + 1}`, ...row })),
        ...(state.cases ?? []).map((orderId) => ({
          id: `case-${orderId}`,
          orderId,
          status: "open",
          decisionOutcome: null,
        })),
      ]),
    },
    refund_obligations: {
      // The drain's read, then its claim and its stamp.
      findUnique: jest.fn(async () => state.obligation ?? { id: "ob-1", status: "held" }),
      updateMany: jest.fn(async (args: any) => {
        const isReopen = args?.data?.reopenedByDisputeIds !== undefined;
        if (isReopen && state.claimRow) return { count: matches(state.claimRow, args?.where) ? 1 : 0 };
        if (isReopen) return { count: state.reopenClaimCount ?? 1 };
        return { count: state.drainClaimCount ?? 1 };
      }),
    },
    $runCommandRaw: raw,
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  // The client the re-open hands the drain, with the transaction the real client opens: the drain
  // appends through `recordOrderEventIn`, which refuses a handle that can neither open one nor be one.
  db.$transaction = jest.fn(async (fn: any) => fn(transactionView(db)));
  return db;
};

const reopenClaims = (db: any) =>
  db.refund_obligations.updateMany.mock.calls
    .map((call: any) => call[0])
    .filter((args: any) => args?.data?.reopenedByDisputeIds !== undefined);

const drainClaims = (db: any) =>
  db.refund_obligations.updateMany.mock.calls
    .map((call: any) => call[0])
    .filter((args: any) => args?.data?.reopenedByDisputeIds === undefined);

/** The read the drain's criteria are asked in: the one that selects a session's orders. */
const closeableRead = (db: any) =>
  db.orders.findMany.mock.calls.map((call: any) => call[0]).find((args: any) => args?.select?.sessionId && args?.where?.sessionId);

describe("re-opening a refund obligation a reversed loss stranded", () => {
  it("re-opens the session of an order a win cleared, though the cleared order is one the drain may not close", async () => {
    // The shape the win hands this helper, and the one row 2046 measured: the cleared order is
    // the paid order the bank took the money on, and the refund the loss abandoned is a second
    // order of the same session, still waiting to be closed. The cleared order is wanted for
    // its session id and for nothing else.
    const db = makeDb([
      {
        id: "o-paid",
        sessionId: "sess-1",
        status: "paid",
        refundStatus: null,
        openCaseId: null,
        fundsFrozenAt: null,
      },
      {
        id: "o-open",
        sessionId: "sess-1",
        status: "pending_payment",
        refundStatus: null,
        openCaseId: null,
        fundsFrozenAt: null,
      },
    ]);

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    // One re-open, then exactly one drain of that session.
    expect(reopenClaims(db)).toHaveLength(1);
    // Both arms, and each covers a shape the other does not. `isEmpty: true` selects a row whose
    // list is present and empty - everything written since the field existed - and it does not
    // match an absent field (prisma/prisma#24604). The negation selects a present list that does
    // not carry this dispute, and it does not match an absent field either: the client ANDs a
    // presence guard beside the negation, measured on this clause on 16 December. Neither arm
    // reaches a row written before the field existed; the case below this one evaluates the where
    // against each shape rather than comparing it, which is where that is pinned.
    //
    // `isEmpty`, not `isSet: false`: the field is `String[] @default([])`, and isSet is a scalar
    // filter that Prisma refuses on an array before it reads a document, so isSet here threw on
    // every reinstatement. This assertion is a witness to which clause is written; it cannot
    // tell you whether the client accepts it, which is why the clause is also driven through a
    // validating client in optional-column-filters.spec.ts.
    expect(reopenClaims(db)[0].where).toEqual({
      sessionId: "sess-1",
      status: "drained",
      OR: [
        { reopenedByDisputeIds: { isEmpty: true } },
        { NOT: { reopenedByDisputeIds: { has: DISPUTE } } },
      ],
    });
    expect(reopenClaims(db)[0].data).toMatchObject({
      status: "held",
      reopenedByDisputeIds: { push: DISPUTE },
    });
    // The drain's claim, then its own stamp of the outcome it reached.
    expect(drainClaims(db)[0].where).toEqual({ id: "ob-1", status: "held" });
    expect(drainClaims(db)[1].data).toMatchObject({ status: "drained", drainOutcome: "drained" });
    expect(r.reopened).toEqual([{ sessionId: "sess-1", outcome: "drained" }]);
    expect(r.skipped).toEqual([]);
  });

  it("leaves an obligation row written before the field existed un-re-opened - the gap, pinned as a tripwire", async () => {
    // THIS CASE PINS A GAP, NOT A RULE. The claim's where is evaluated here rather than compared
    // as a literal, because a literal cannot answer which row shapes the claim selects. One row
    // per shape the field can be in:
    //
    //   - present and empty - every row written since the field existed. `isEmpty: true` matches.
    //   - present and carrying another dispute - the negation matches, and it is re-opened.
    //   - present and already carrying THIS dispute - neither arm matches. Redelivery.
    //   - absent - a row written before the field existed. NEITHER arm matches: the client ANDs a
    //     presence guard beside the negation, measured on this clause on 16 December.
    //
    // The last line is the harm the feature was opened for: a reinstatement on a legacy
    // obligation does nothing. It is pinned here so that it cannot change quietly, and so that
    // nobody reads the current behaviour as intended.
    //
    // It is NOT fixed by a filter shape, and this case is where that is recorded: a required
    // scalar list has no where that matches an absent field on this client - `isSet` is refused
    // on an array and `null` on a required field, and the negation carries a presence guard. The
    // repair is the default written onto those rows by scripts/backfill-legacy-defaults.mjs,
    // which turns the absent row into the present-and-empty one the case above proves is claimed.
    // The case below this one pins that repair and the shape it produces. Do not delete either.
    const shapes: Array<{ shape: string; row: Record<string, any>; reopens: boolean }> = [
      { shape: "present and empty", row: { sessionId: "sess-1", status: "drained", reopenedByDisputeIds: [] }, reopens: true },
      {
        shape: "present, carrying another dispute",
        row: { sessionId: "sess-1", status: "drained", reopenedByDisputeIds: ["dispute-other"] },
        reopens: true,
      },
      {
        shape: "present, already carrying this dispute",
        row: { sessionId: "sess-1", status: "drained", reopenedByDisputeIds: [DISPUTE] },
        reopens: false,
      },
      { shape: "absent", row: { sessionId: "sess-1", status: "drained" }, reopens: false },
    ];

    for (const { shape, row, reopens } of shapes) {
      const db = makeDb(
        [
          { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
          {
            id: "o-open",
            sessionId: "sess-1",
            status: "pending_payment",
            refundStatus: null,
            openCaseId: null,
            fundsFrozenAt: null,
          },
        ],
        { claimRow: row },
      );

      const r = await reopenRefundObligationForClearedLoss(db, { orderIds: ["o-paid"], disputeId: DISPUTE });

      // What the caller reports, not how many times the claim was called: the claim is issued for
      // every session either way, and it is the row count it comes back with that decides whether
      // anything was re-opened.
      expect({ shape, reopened: r.reopened.length }).toEqual({ shape, reopened: reopens ? 1 : 0 });
      expect({ shape, skipped: r.skipped.length }).toEqual({ shape, skipped: reopens ? 0 : 1 });
    }
  });

  it("pins the repair for a legacy row: the backfill writes the default, and the repaired row is the one the claim selects", async () => {
    // A text check on purpose. The script builds a PrismaClient at import time, so a spec cannot
    // import it, and the question here is not what the script does at runtime - it is that the
    // repair for THIS collection and THIS field still exists and still writes the default the
    // claim's `isEmpty` arm matches. Remove the entry and this reds; the claim would then be
    // back to skipping every legacy row with nothing in the tree saying so.
    const script = readFileSync(join(__dirname, "../../scripts/backfill-legacy-defaults.mjs"), "utf8");
    expect(script).toMatch(
      /collection:\s*"refund_obligations",\s*field:\s*"reopenedByDisputeIds",\s*value:\s*\[\]/,
    );

    // And the row it repairs is the row the claim then selects: the same absent row, carrying the
    // default the script writes, is present-and-empty - the shape the case above proves re-opens.
    const repaired = { sessionId: "sess-1", status: "drained", reopenedByDisputeIds: [] as string[] };
    const db = makeDb(
      [
        { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
        {
          id: "o-open",
          sessionId: "sess-1",
          status: "pending_payment",
          refundStatus: null,
          openCaseId: null,
          fundsFrozenAt: null,
        },
      ],
      { claimRow: repaired },
    );

    const r = await reopenRefundObligationForClearedLoss(db, { orderIds: ["o-paid"], disputeId: DISPUTE });

    expect(r.reopened).toEqual([{ sessionId: "sess-1", outcome: "drained" }]);
    expect(r.skipped).toEqual([]);
  });

  it("asks the drain's criteria of the session's orders, and nothing of the cleared order's own status", async () => {
    // The filter this pins: it belongs on the session's orders, where the drain prices, and the
    // first read carries no status clause at all. Put the status filter back on the first read
    // and the case above goes red, because a paid order fails it.
    const db = makeDb([
      { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
    ]);

    await reopenRefundObligationForClearedLoss(db, { orderIds: ["o-paid"], disputeId: DISPUTE });

    const first = db.orders.findMany.mock.calls[0][0];
    expect(first.where).toEqual({ id: { in: ["o-paid"] } });

    const read = closeableRead(db);
    expect(read.where.sessionId).toEqual({ in: ["sess-1"] });
    expect(read.where.status).toEqual({ in: ["pending_payment", "abandoned"] });
    expect(JSON.stringify(read.where.AND)).toContain("refundStatus");
    expect(JSON.stringify(read.where.AND)).toContain("openCaseId");
  });

  it("leaves alone a session where nothing the drain could close is left, and says so about the cleared order", async () => {
    // The cleared order is the only order of its session, and it is paid: no refund is owed on
    // it, so no row is re-opened over money nothing would move.
    const db = makeDb([
      { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
    ]);

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.reopened).toEqual([]);
    expect(r.skipped).toEqual([
      {
        orderId: "o-paid",
        why: "no order of this order's session is one the drain may close: none is pending_payment or abandoned with its refund undecided, or a case holds each one",
      },
    ]);
  });

  it("leaves alone a session whose every closeable order a case still stands on", async () => {
    const db = makeDb(
      [
        { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
        { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      ],
      { cases: ["o-open"] },
    );

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.skipped).toEqual([
      {
        orderId: "o-paid",
        why: "a case still stands on every order of this order's session that the drain could close, so their money is that case's to settle",
      },
    ]);
  });

  it("leaves alone a session whose only closeable order a case with a plain string orderId stands on", async () => {
    // The reopen's own version: the typed read answers nothing for this row, so the session was
    // re-opened and the drain then priced money a case still held.
    const db = makeDb(
      [
        { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
        { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      ],
      { cases: ["o-open"] },
    );

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.skipped.map((row: any) => row.orderId)).toEqual(["o-paid"]);
  });

  it("re-opens a session whose only closeable order a case decided to refund", async () => {
    // Ground the reopen path had of its own: it excluded every order a case had ever been opened
    // on, which the drain no longer does. A case that decided to refund does not stand on its
    // order - the refund is what settles it - so a session whose only closeable order looks like
    // that was skipped here for a reason that had stopped being true, and the buyer's refund
    // after a cleared loss was never sent.
    const db = makeDb(
      [
        { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
        { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      ],
      { casedRows: [{ orderId: "o-open", status: "decided", decisionOutcome: "full_refund" }] },
    );

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(reopenClaims(db)).toHaveLength(1);
    expect(r.skipped).toEqual([]);
    expect(r.reopened).toHaveLength(1);
  });

  it("does not touch a session an order of which a case still holds", async () => {
    // The drain's own clause, not a second one: an order with an open case or frozen funds is
    // not one this re-open may spend.
    const db = makeDb([
      { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: "case-9", fundsFrozenAt: null },
    ]);

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.reopened).toEqual([]);
    expect(r.skipped[0].orderId).toBe("o-paid");
  });

  it("is idempotent by construction: a redelivery finds its dispute id already recorded", async () => {
    // The claim matches only a drained row this dispute has not already re-opened, so a
    // second delivery of the same reinstatement matches nothing and drains nothing.
    //
    // Read this with the first case, which is where the clause itself is asserted: a fake
    // cannot model Mongo's `$ne` on an array, so what is proved here is the caller's behaviour
    // when the claim loses, and what is proved there is that the clause which makes it lose is
    // on the write.
    const db = makeDb(
      [
        { id: "o-paid", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
        { id: "o-open", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      ],
      { reopenClaimCount: 0 },
    );

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid"],
      disputeId: DISPUTE,
    });

    expect(reopenClaims(db)).toHaveLength(1);
    expect(drainClaims(db)).toHaveLength(0);
    expect(r.reopened).toEqual([]);
    expect(r.skipped).toEqual([
      {
        orderId: "o-paid",
        why: "the session's obligation is not a drained row this dispute has not already re-opened",
      },
    ]);
  });

  it("is bound to the sessions of the orders this decision cleared, never a scan of drained rows", async () => {
    // The second read is bounded by the sessions the cleared ids belong to. Two sessions here:
    // one with a refund still to send, one with nothing the drain may close, and the cleared
    // order of each is named in exactly one outcome.
    const db = makeDb([
      { id: "o-paid-1", sessionId: "sess-1", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      { id: "o-open-1", sessionId: "sess-1", status: "pending_payment", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
      { id: "o-paid-2", sessionId: "sess-2", status: "paid", refundStatus: null, openCaseId: null, fundsFrozenAt: null },
    ]);

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-paid-1", "o-paid-2"],
      disputeId: DISPUTE,
    });

    expect(db.orders.findMany.mock.calls[0][0].where).toEqual({
      id: { in: ["o-paid-1", "o-paid-2"] },
    });
    expect(closeableRead(db).where.sessionId).toEqual({ in: ["sess-1", "sess-2"] });
    expect(reopenClaims(db)).toHaveLength(1);
    expect(reopenClaims(db)[0].where.sessionId).toBe("sess-1");
    expect(r.reopened).toEqual([{ sessionId: "sess-1", outcome: "drained" }]);
    expect(r.skipped).toEqual([
      {
        orderId: "o-paid-2",
        why: "no order of this order's session is one the drain may close: none is pending_payment or abandoned with its refund undecided, or a case holds each one",
      },
    ]);
  });

  it("says so about an order the tree cannot place in a session, and touches no obligation row", async () => {
    const db = makeDb([{ id: "o-orphan", sessionId: null, status: "paid", refundStatus: null }]);

    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o-orphan"],
      disputeId: DISPUTE,
    });

    expect(db.orders.findMany).toHaveBeenCalledTimes(1);
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.skipped).toEqual([
      {
        orderId: "o-orphan",
        why: "the order is not in a session, so there is no refund obligation row for it to re-open",
      },
    ]);
  });

  it("does nothing at all when the decision cleared no orders", async () => {
    const db = makeDb([]);
    const r = await reopenRefundObligationForClearedLoss(db, { orderIds: [], disputeId: DISPUTE });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r).toEqual({ reopened: [], skipped: [] });
  });
});
