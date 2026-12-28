// A paid session whose completion was refused while a case held the money leaves
// an obligation behind (written in controllers/order/shared.ts). It is drained
// here, by the case's own decision, because that is already the one place allowed
// to spend a held order's money.
//
// Two rules this file exists to keep, both measured against the query that
// refunds rather than reasoned about:
//
// - An order another case holds is never closed or queued here. The close carries
//   noCaseHoldsTheMoney(), the clause every unattended close carries, because
//   settle-pending-refund selects Cancelled + refundStatus "pending" with no case
//   filter of its own: closing a held order here hands it straight to that refund
//   while its case is still open.
// - The obligation survives the cases. The row is per session and the hold is per
//   order, so a drain that leaves another case's order still held keeps the row
//   "held" instead of settling it. Settling it there is the same defect from the
//   other side: the second case's decision reads a settled row, answers
//   nothing_owed, and its order is never closed or refunded at all.
//
// A drain runs in two places, and both go through drainRefundObligationBySession:
// the case's decision, which knows the order it decided, and the webhook's
// redelivery path, which knows only the session. The second exists because a held
// row can be written after its only drain has already run - the decision commits
// and clears the mark, then the delivery that was in flight writes the obligation
// - and nothing else would ever drain it. Stripe stops redelivering once the row
// is acked, so the row has to be settled where it is found.
//
// The drain's answer is a named state, never a boolean. Only "drained" means it
// closed the session's orders and queued their refund. "nothing_owed" is a
// decision with nothing to drain, and "held" is money that stays where it is
// because another case still holds an order of the session.
import { caseStanding, noCaseHoldsTheMoney } from "./case-rules";
import { REFUND_DECIDED_STATES } from "./reconciliation-money";
import { recordOrderEventIn } from "./order-events";
import type { Prisma } from "@prisma/client";
import { readOrderCasesForOrders } from "@packages/utils/order-case-rows";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";
import { isSendableRefundMinor } from "@packages/utils/cancel-refusal";

// Row 1133. "unrecognised_status" is not a drain and not a hold: the obligation records a
// status nobody has classified, so nothing may be read from it. It is separate from "held"
// because a held row is money another case will drain, while this one has to reach a person
// before anything can be said about the session's money.
export type DrainOutcome = "drained" | "nothing_owed" | "held" | "unrecognised_status";

export interface DrainResult {
  outcome: DrainOutcome;
  sessionId?: string;
}

const OWED_NOTE =
  "Payment captured but the order could not complete while a case held the money; the case decided, so the refund is queued.";

// An order whose refund state does not forbid the drain from closing it.
//
// REFUND_DECIDED_STATES is the shared answer to "a refund decision already exists
// on this order", and it is what keeps the drain off an order whose money is
// already going back, already gone back, in a person's hands, or under a bank
// dispute. Two decided states still need this drain: `pending`, because the
// settle job picks a pending refund up from a Cancelled order
// (settle-pending-refund.cli.ts:30) and the drain's candidates are
// pending_payment or abandoned, so leaving a pending order alone here is what
// would strand it and the buyer would never be paid back; and `refunded`, whose
// money is already back but whose row is the only record of it and which nothing
// else ever closes (row 815). Both are closed by a status-only write instead,
// below, which makes a pending one settle-eligible without writing the owed note
// over a refund that is already moving.
const REFUND_ALREADY_DECIDED = REFUND_DECIDED_STATES.filter((state) => state !== "pending");

// `{ notIn: [...] }` on its own is not this filter: refundStatus is optional, an
// order written before the column existed has it absent rather than null, and
// Prisma does not match a negated literal against an absent field (see
// packages/libs/mongo/unset.ts). Those absent rows are orders with no refund on
// them, which is exactly what this clause has to keep, so it carries both arms.
// Spelled once because the drain reads it and writes it, and two copies of a
// filter are two answers.
export const refundNotDecided = {
  OR: [
    { refundStatus: { notIn: [...REFUND_ALREADY_DECIDED] } },
    { refundStatus: { isSet: false } },
  ],
};

// The two decided states a close may carry without queuing anything: "pending"
// is a refund the job is retrying, "refunded" is money already back. Named once
// because the read and the status-only write below have to agree on them.
export const CLOSED_BY_STATUS_ONLY = ["pending", "refunded"];

// Everything this drain may look at: every order with no refund decision, plus
// the two states above. The rest - a hand payout ("manual", "manual_pending")
// and a bank dispute ("disputed") - is decided in a person's hands or the bank's,
// and this drain writes nothing to those rows at all.
//
// refundNotDecided on its own already lets "pending" through, because its first
// arm names only the decided states that are not pending. "refunded" is the one
// state it leaves out, and leaving it out is what kept a refunded order in
// pending_payment for good: nothing else closes one (row 815).
export const refundCloseable = {
  OR: [...refundNotDecided.OR, { refundStatus: "refunded" }],
};

// The same two states as the write's own clause. The close has to name what it
// may touch rather than what it may not: a refund that turned "manual" or
// "disputed" between the read and the write is a decision that is not this
// drain's to write over.
const refundInClosedState = { refundStatus: { in: [...CLOSED_BY_STATUS_ONLY] } };

// Every decided refund state, `pending` included: "a refund decision already
// exists on this order".
//
// Not the drain's filter above, and it must not be. The drain lets `pending`
// through on purpose, because closing a pending-refund order is what makes it
// settle-eligible. A sweep that is about to rewrite an order to "Cancelled with
// a pending refund" and hand it to the refund job has the opposite need: a row
// whose refund is already moving, already gone back, in a person's hands, or
// under a bank dispute is not a row it may rewrite. Two states look alike and
// mean different things here, so the two filters are spelled separately rather
// than one derived from the other.
export const refundDecidedAtAll = {
  OR: [
    { refundStatus: { notIn: [...REFUND_DECIDED_STATES] } },
    { refundStatus: { isSet: false } },
  ],
};

export const drainRefundObligationBySession = async (
  db: any,
  input: {
    sessionId: string;
    now?: Date;
    /** The case whose decision is draining, when a decision is doing it. */
    caseId?: string;
    /**
     * The order the decision resolved. It is excluded from the close and from the
     * still-held read because the decision already dealt with it; the redelivery
     * path has no such order and passes nothing.
     */
    excludeOrderId?: string;
  },
): Promise<DrainResult> => {
  const obligation = await db.refund_obligations.findUnique({
    where: { sessionId: input.sessionId },
  });
  if (!obligation) return { outcome: "nothing_owed" };
  // Row 1133. This table has two states, `held` (the session's money is still owed) and
  // `drained`. The read used to answer "nothing_owed" for every value that was not `held`,
  // which reads a state nobody has classified as "no money owed here" - and every caller
  // takes that answer as success, acks the session, and nothing drains it. So the states
  // that do mean nothing owed are named and anything else answers for itself.
  if (obligation.status === "drained") return { outcome: "nothing_owed" };
  if (obligation.status !== "held") return { outcome: "unrecognised_status" };

  const now = input.now ?? new Date();

  // No decision keeps money beyond the order it was decided on. A fraud finding,
  // a recorded goods receipt or a replacement resolves that one order; the
  // session's other orders are not its to keep, and leaving them pending with no
  // row recording them as owed is money stranded rather than money protected. So
  // there is no branch here that stops the drain: the deciding order is excluded
  // below because the decision resolved it, and everything else is dealt with.

  // The claim is taken before any order is touched, so a claim lost to another
  // decision on this session means this one writes nothing at all, rather than
  // closing orders and then failing to record that it did.
  const claimed = await db.refund_obligations.updateMany({
    where: { id: obligation.id, status: "held" },
    data: {
      status: "drained",
      drainedAt: now,
      ...(input.caseId ? { drainedByCaseId: input.caseId } : {}),
    },
  });
  if (claimed?.count !== 1) {
    // A zero here is three different things and only two of them are success:
    // the row was already drained, another drain took it at the same moment, or
    // the row this drain read is not there any more. The first two leave nothing
    // for this caller to do. The third means the session has lost its record, and
    // answering nothing_owed would report that as done. One read says which: the
    // row's status tells the two successes apart from nothing at all, so the
    // common path pays nothing and the rare one is not swallowed.
    const after = await db.refund_obligations.findUnique({
      where: { id: obligation.id },
      select: { status: true },
    });
    if (!after) {
      throw new Error(
        `The refund obligation for session ${input.sessionId} was read as held and then could not be claimed: the row is gone. Nothing was closed.`,
      );
    }
    return { outcome: "nothing_owed" };
  }

  // What this drain may close: the session's orders no case holds, minus the one
  // this decision decided, minus any order a case has ever been opened on. A
  // decided case's order is that decision's to settle - a no_refund there keeps
  // its money - and closing it here would return money a person kept. And minus
  // any order whose own refund has started or finished: the close below writes
  // refundStatus "pending" with an owed note, so an order already in that flow
  // would be queued for a second payment, with only the settle job's own check
  // standing between that and the buyer being paid twice.
  const candidates = await db.orders.findMany({
    where: {
      sessionId: input.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      ...(input.excludeOrderId ? { id: { not: input.excludeOrderId } } : {}),
      // In the same AND list as the case clause, so the two cannot overwrite
      // each other's key.
      AND: [...noCaseHoldsTheMoney().AND, refundCloseable],
    },
    // The figures the queued row is priced from, read here rather than left to a person: this
    // drain's decision is about the whole order, so the figure it proves is the order's own.
    select: {
      id: true,
      refundStatus: true,
      total: true,
      refundedMinor: true,
      refundSettledMinor: true,
      refundSettledBaseMinor: true,
    },
  });
  const candidateIds: string[] = (candidates ?? []).map((row: any) => row.id);
  // The cases that still own their order, not every order a case was ever opened on. The
  // blanket version excluded a row for good, whatever the case had decided, so an order whose
  // case decided to refund stayed invisible to this drain for ever and the obligation settled
  // `drained` with the refund never sent (row 726). `caseStanding` answers it once for this
  // drain, the cancel path and the reopen path: in flight owns, decided owns only when the
  // decision kept the money, and a row nobody has classified owns too.
  // Both types of `orderId`: a case on one of these orders whose own `orderId` is a plain string
  // is invisible to a typed filter, and an order this drain cannot see a case on is one it closes
  // and queues for a refund. That is the second payment the comment above the candidates names.
  const caseRows = (
    await readOrderCasesForOrders(db, candidateIds, {
      orderId: 1,
      status: 1,
      decisionOutcome: 1,
    })
  ).map((row) => ({
    orderId: String(row.orderId),
    status: row.status as string | null | undefined,
    decisionOutcome: row.decisionOutcome as string | null | undefined,
  }));
  const standings = caseRows.map((row) => ({ orderId: String(row.orderId), ...caseStanding(row) }));
  const ownedByACase = new Set(standings.filter((s) => s.owns).map((s) => s.orderId));
  // A case nobody has classified stands between its order and this close, and this drain cannot
  // say what it means. The row is left alone and the answer says so below, rather than settling
  // the session as if the money had been dealt with.
  const unclassifiedHolds = standings.some((s) => s.unclassified);
  const toClose = candidateIds.filter((id) => !ownedByACase.has(id));

  // A refund that is already queued or already back needs the order cancelled
  // and nothing else: the status-only write leaves its refundStatus and its note
  // exactly as they are, so money that is already moving is not re-queued and
  // money that has already gone back is not paid a second time.
  const refundStatusOf = (id: string) =>
    (candidates ?? []).find((row: any) => row.id === id)?.refundStatus;
  // Which write a row is offered to, decided from the read. The write's own where
  // decides what it may actually touch (row 820): a row whose state changed since
  // the read is refused by the write it was offered to, and the other write's
  // clause is what picks it up.
  // The figure each queued row lands with. The order was never fulfilled and its session's money is
  // going back whole, so what it owes is its total less what has already settled - the same
  // arithmetic `refundPayoutPrice` does on a capped row. Written here because the row this drain
  // queues is otherwise priced by a person afterwards, and a whole-order obligation is not a figure
  // anybody has to choose: it is the order's own. A row whose total cannot be priced records no cap
  // and no source rather than a NaN a later decision would read as money.
  const queuedFigureOf = (id: string) => {
    const row: any = (candidates ?? []).find((candidate: any) => candidate.id === id);
    const settledMinor = Math.max(0, Math.round(Number(row?.refundSettledMinor ?? 0)));
    const owedMinor = orderTotalMinorOf(row?.total) - settledMinor;
    return isSendableRefundMinor(owedMinor)
      ? { refundOwedMinor: owedMinor, refundOwedSource: "cap", refundSettledBaseMinor: settledMinor }
      : { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null };
  };
  const statusOnly = toClose.filter((id) => CLOSED_BY_STATUS_ONLY.includes(refundStatusOf(id)));
  const toQueue = toClose.filter((id) => !statusOnly.includes(id));
  // One clause per write, because the two answer different questions. Both keep
  // the case clause: it is the one every unattended close carries, because
  // settle-pending-refund selects Cancelled + refundStatus "pending" with no case
  // filter of its own.
  const closeWhere = (ids: string[], refundClause: Record<string, any>) => ({
    id: { in: ids },
    sessionId: input.sessionId,
    status: { in: ["pending_payment", "abandoned"] },
    AND: [...noCaseHoldsTheMoney().AND, refundClause],
  });

  // One order at a time. The batch this replaces carried `id: { in: [...] }`, and
  // a write that closes many rows cannot say which of them it closed - so the
  // event it would record could not name its subject. The clause is the same one,
  // with one id.
  let queued: { count: number } = { count: 0 };
  for (const queuedId of toQueue) {
    const one = await recordOrderEventIn(
      db,
      {
        orderId: queuedId,
        kind: "order_closed",
        actorType: "system",
        discriminator: `drain-queue:${input.sessionId}`,
        data: { reason: "the session was settled by its refund obligation" },
      },
      {
        // No refund decision on the row at all, asked here rather than inherited
        // from the read above (row 820). The read has to let a pending order
        // through so the status-only write can close it, and the queuing write
        // used the same clause - so an order whose refund started between the two
        // still matched, and a refund that was already moving was queued a second
        // time with a note saying this drain queued it. The write is where the
        // state is decided, so the write asks its own question.
        where: closeWhere([queuedId], refundDecidedAtAll),
        data: {
          status: "Cancelled",
          refundStatus: "pending",
          // The figure this decision proves, written with the status that queues it: the sweep pays
          // what the order owes, and a row with no cap is a row a person has to price by hand.
          ...queuedFigureOf(queuedId),
          refundNote: OWED_NOTE,
          updatedAt: now,
        },
      },
    );
    queued = { count: queued.count + one.count };
  }
  let cancelledOnly: { count: number } = { count: 0 };
  for (const closeId of toClose) {
    const one = await recordOrderEventIn(
      db,
      {
        orderId: closeId,
        kind: "order_closed",
        actorType: "system",
        discriminator: `drain-close:${input.sessionId}`,
        data: { reason: "the session had nothing left to refund" },
      },
      {
        // Every candidate, not only the ones the read saw in one of these two
        // states: a row whose refund started after the read was refused by the
        // write above and has to be closed by one of the two, or it is left in
        // pending_payment with a refund queued and nothing that selects it
        // (settle-pending-refund.cli.ts:30 wants Cancelled). This clause names the
        // two states it may close, so a row that became a hand payout or a bank
        // dispute since the read is still left where it is.
        where: closeWhere([closeId], refundInClosedState),
        data: { status: "Cancelled", updatedAt: now },
      },
    );
    cancelledOnly = { count: cancelledOnly.count + one.count };
  }
  const closed = { count: Number(queued?.count ?? 0) + Number(cancelledOnly?.count ?? 0) };

  // What is left in the session that a case still holds. Anything left means the
  // obligation is not finished and stays held for that case's decision.
  const left = await db.orders.findMany({
    where: {
      sessionId: input.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      ...(input.excludeOrderId ? { id: { not: input.excludeOrderId } } : {}),
    },
    select: { openCaseId: true, fundsFrozenAt: true },
  });
  // Two ways a session is still held: an order whose own marks say a case holds it, and a case
  // row this drain could not read. The second is why the obligation is left `held` rather than
  // stamped settled - the decision that wrote it already cleared the order's marks
  // (case-decision.ts clears fundsFrozenAt and openCaseId), so the marks alone would call the
  // session settled while the refund was never sent.
  const stillHeld =
    unclassifiedHolds || (left ?? []).some((row: any) => row.openCaseId || row.fundsFrozenAt);

  const outcome: DrainOutcome = unclassifiedHolds
    ? "unrecognised_status"
    : stillHeld
      ? "held"
      : closed?.count > 0
        ? "drained"
        : "nothing_owed";
  const stamped = await db.refund_obligations.updateMany({
    where: { id: obligation.id },
    // A row that is waiting again must not read as though it was drained by
    // someone: the stamps come off with the status.
    data: stillHeld
      ? { status: "held", drainOutcome: outcome, drainedAt: null, drainedByCaseId: null }
      : { status: "drained", drainOutcome: outcome },
  });
  // This row was claimed by this run a few statements above, so it cannot have
  // gone: a zero here means the obligation vanished under a claim this run holds,
  // and returning quietly would leave its status unwritten. Throwing inside the
  // caller's transaction aborts it, which is the safe direction.
  if (stamped?.count !== 1) {
    throw new Error(
      `The refund obligation for session ${input.sessionId} was claimed and then could not be stamped: the row is gone. The drain wrote nothing.`,
    );
  }
  return { outcome, sessionId: input.sessionId };
};

export const drainRefundObligation = async (
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    caseId: string;
    now?: Date;
  },
): Promise<DrainResult> => {
  const order = await tx.orders.findUnique({
    where: { id: input.orderId },
    select: { sessionId: true },
  });
  if (!order?.sessionId) return { outcome: "nothing_owed" };
  return drainRefundObligationBySession(tx, {
    sessionId: order.sessionId,
    now: input.now,
    caseId: input.caseId,
    excludeOrderId: input.orderId,
  });
};
