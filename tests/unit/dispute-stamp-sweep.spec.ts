import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { chargebackLossOrphanFigureWhere } from "../../apps/order-service/src/utils/dispute-stamp-sweep";
import {
  DISPUTE_STAMP_SWEEP_DISPUTES,
  DISPUTE_STAMP_SWEEP_PAGE,
  disputeStatusIsWin,
  stampDisputesTheWebhookMissed,
} from "../../apps/order-service/src/utils/dispute-stamp-sweep";
import {
  chargebackLossStampWhere,
  handPayoutBlockedByDispute,
} from "../../packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "../../packages/utils/reconciliation-reason";

const now = new Date("2026-12-10T03:00:00.000Z");

// The clauses written out rather than imported from the code they check.
//
// The read's where is the only thing deciding which rows this sweep ever looks at, and it
// had two arms nothing in this file could see: `isDeleted: false` and the `paymentIntentId`
// presence pair. Deleting either left every case green, because the assertion compared the
// call against `disputeStampSweepWhere()` - the same function the code calls, so the two
// moved together and neither could be wrong. These are the two hidden clauses, literal.
const REFUND_QUEUE = { in: ["manual", "manual_pending", "pending", "unverified"] };

const NEEDS_RECONCILIATION_ABSENT = {
  OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }],
};

const CHARGEBACK_LOSS_ABSENT = {
  AND: [
    { OR: [{ chargebackLostAt: null }, { chargebackLostAt: { isSet: false } }] },
    {
      OR: [
        { chargebackLostMinor: null },
        { chargebackLostMinor: { isSet: false } },
        { chargebackLostMinor: { lte: 0 } },
      ],
    },
  ],
};

const NEVER_ASKED_WHERE = {
  isDeleted: false,
  refundStatus: REFUND_QUEUE,
  paymentIntentId: { isSet: true, not: null },
  AND: [
    { OR: [{ sweepAttemptedAt: null }, { sweepAttemptedAt: { isSet: false } }] },
    NEEDS_RECONCILIATION_ABSENT,
    CHARGEBACK_LOSS_ABSENT,
  ],
};

const ASKED_BEFORE_WHERE = {
  isDeleted: false,
  refundStatus: REFUND_QUEUE,
  paymentIntentId: { isSet: true, not: null },
  sweepAttemptedAt: { isSet: true },
  AND: [NEEDS_RECONCILIATION_ABSENT, CHARGEBACK_LOSS_ABSENT],
};

const SWEEP_SELECT = { id: true, paymentIntentId: true, refundStatus: true };

// The write that makes the page advance: the rows a run asked about and left in the
// queue are stamped as asked, and only the ones still unstamped.
const askedMark = (ids: string[]) => ({
  where: { id: { in: ids }, AND: [NEEDS_RECONCILIATION_ABSENT] },
  data: { sweepAttemptedAt: now },
});

// The fake splits the two page reads by the arm that tells them apart, and returns what
// each one is given. Nothing else about the query is decided here - the shapes are
// asserted literally above, so a wrong where cannot hide behind this fake.
//
// The dispute list is given per payment in the order the provider returns it, newest
// first, and the fake honours the limit it is asked for: a fake that ignored the limit
// would answer the same way however wide the read was, and the width is half of what the
// two-dispute cases below are about.
const makeDeps = (
  neverAsked: any[],
  found: Record<string, Array<{ id: string; status?: string }>> = {},
  askedBefore: any[] = [],
  priorLoss: Record<string, Record<string, unknown>> = {},
  ledgerDebits: Record<string, number> = {}
) => {
  // Three reads now: the two page reads, and the per-order read of the loss a row already carries before
  // the stamp overwrites `chargebackDisputeId`. The third answers with the row it was asked about, in the
  // state the caller describes through `priorLoss`.
  // The repair pass reads its own two pages through their own reader, so a case about the queue's reads counts the
  // queue's reads and nothing else. Both answer empty here: a case about stamping has no crash to repair.
  const repairFindMany = jest.fn(async (_args?: any) => [] as any[]);
  const findMany = jest.fn(async (args: any) => {
    if (args?.where?.id?.in) {
      return (args.where.id.in as string[]).map((id) => ({ id, ...(priorLoss[id] ?? {}) }));
    }
    return args?.where?.sweepAttemptedAt ? askedBefore : neverAsked;
  });
  // The ledger the recompute reads: one debit per lost dispute, keyed the way the wallet keys them.
  const ledgerFindMany = jest.fn(async (args: any) =>
    Object.entries(ledgerDebits)
      .map(([disputeId, amountMinor]) => ({
        idempotencyKey: `order:${String(args.where?.idempotencyKey?.in?.[0] ?? "").split(":")[1]}:chargeback:${disputeId}`,
        amountMinor,
        direction: "debit",
      }))
      .filter((entry) => (args?.where?.idempotencyKey?.in ?? []).includes(entry.idempotencyKey))
  );
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const list = jest.fn(async (params: any) => {
    const rows = found[String(params.payment_intent)] ?? [];
    return { data: rows.slice(0, Number(params.limit ?? rows.length)) };
  });
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  // The repair pass's two extra surfaces: the dispute records behind the ids a row names, and the wallet sync that
  // writes a missing debit from the dispute record. Both are empty here - a case about stamping has no crash to
  // repair - and the cases that do exercise them pass their own.
  const disputeRows = jest.fn(async () => [] as any[]);
  const syncLedger = jest.fn(async () => {});
  return {
    deps: {
      // The repair pass's two pages go to their own reader, so the queue's reads are counted on their own.
      orders: {
        findMany: (args: any) => (args?.where?.chargebackLossIds ? repairFindMany(args) : findMany(args)),
        updateMany,
      },
      ledger: { findMany: ledgerFindMany },
      disputeRows: { findMany: disputeRows },
      syncLedger,
      disputes: { list },
      logger,
      now: () => now,
    },
    findMany,
    repairFindMany,
    updateMany,
    disputeRows,
    syncLedger,
    list,
    logger,
  };
};

describe("the crash windows a loss figure can be left in", () => {
  // A row whose ids are on the order and whose debits never reached the ledger, and a row a win left with a figure
  // and nothing naming it. Neither is a contention answer: the rollup answers missing-ledger-row for the first and
  // no-ids for the second, so neither is repaired by its retry.
  const repairDeps = (
    rows: {
      repair?: any[];
      orphan?: any[];
      held?: any[];
      heldAfterSync?: any[];
      disputes?: any[];
      /** The rows the second read returns: the ones a previous run looked at and left. */
      markedRepair?: any[];
    } = {}
  ) => {
    const made = makeDeps([]);
    const repairReads: any[] = [];
    (made.deps.orders as any).findMany = jest.fn(async (args: any) => {
      // The rotation reads twice: the rows no run has looked at, then the ones looked at longest ago. A case that
      // leaves `markedRepair` unset is the shape a first run sees; one that sets it proves the second read is reached.
      if (args?.where?.sweepAttemptedAt?.isSet === true) return rows.markedRepair ?? [];
      const isEmpty = args?.where?.chargebackLossIds?.isEmpty;
      if (isEmpty === true) return rows.orphan ?? [];
      if (isEmpty === false) {
        repairReads.push(args);
        return rows.repair ?? [];
      }
      return [];
    });
    // The ledger answers empty until the wallet sync has run, and holds the debits after it: that is the state the
    // pass repairs, and a fake that answered the same way twice would never see the repair.
    let synced = false;
    (made.deps as any).syncLedger = jest.fn(async () => {
      synced = true;
    });
    (made.deps.ledger as any).findMany = jest.fn(async () => (synced ? rows.heldAfterSync ?? rows.held ?? [] : rows.held ?? []));
    (made.deps.disputeRows as any).findMany = jest.fn(async () => rows.disputes ?? []);
    // The sync the pass actually calls: the one this helper installed, not the default makeDeps put there.
    return { ...made, repairReads, syncLedger: (made.deps as any).syncLedger };
  };

  it("writes a missing debit from the dispute record and recomputes the figure", async () => {
    const { deps, updateMany, syncLedger } = repairDeps({
      repair: [{ id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 0, chargebackDisputeId: null }],
      held: [],
      heldAfterSync: [
        { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" },
      ],
      disputes: [{ orderId: "o1", disputeId: "dp_2", state: "lost", lostMinor: 25000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.repaired).toBe(1);
    expect(result.flagged).toBe(0);
    // The debit is written by the wallet sync, which takes the amount from the dispute record - never from the
    // figure under repair.
    expect(syncLedger).toHaveBeenCalledWith("o1");
    // And the figure then follows the ledger, guarded on the ids it summed.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "o1", chargebackLossIds: { equals: ["dp_2"] } },
      data: { chargebackLostMinor: 25000, chargebackLostAt: expect.any(Date) },
    });
  });

  it("leaves a dispute that lost nothing alone, so no debit is written for a handed-back loss", async () => {
    const { deps, updateMany, syncLedger } = repairDeps({
      repair: [{ id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 0, chargebackDisputeId: null }],
      held: [],
      disputes: [{ orderId: "o1", disputeId: "dp_2", state: "won", lostMinor: 25000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.repaired).toBe(0);
    expect(syncLedger).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ chargebackLostMinor: 25000 }) }));
  });

  it("flags a row whose figure disagrees with the one dispute it names, instead of picking one", async () => {
    const { deps, updateMany, syncLedger, logger } = repairDeps({
      repair: [{ id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 40000, chargebackDisputeId: null }],
      held: [],
      disputes: [{ orderId: "o1", disputeId: "dp_2", state: "lost", lostMinor: 25000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.flagged).toBe(1);
    expect(result.repaired).toBe(0);
    expect(syncLedger).not.toHaveBeenCalled();
    // The row is left as it is and named where a person reads it, not quietly repaired from either number.
    expect(updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ chargebackLostMinor: expect.any(Number) }) }));
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("left for a person"));
    // And the flagged row is marked, like the not-lost one: it is the row that never changes, so without the marker it
    // pins the head of the page for ever.
    // The marker goes on the whole page the pass examined, not only on the row it declined: a row with nothing wrong
    // is written by nothing else, and a fresh crash row is the newest `updatedAt` in the group - last in line exactly
    // when it matters.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  it("marks a row it declines, so the page moves past it instead of stopping on it", async () => {
    // A declined row is never written by the repair itself, so without the marker it keeps its place at the head of
    // the page and the pass reports the same warning for ever while examining nothing else.
    const { deps, updateMany } = repairDeps({
      repair: [{ id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 0, chargebackDisputeId: null }],
      held: [],
      disputes: [{ orderId: "o1", disputeId: "dp_2", state: "open", lostMinor: 25000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.repaired).toBe(0);
    // The marker goes on the whole page the pass examined, not only on the row it declined: a row with nothing wrong
    // is written by nothing else, and a fresh crash row is the newest `updatedAt` in the group - last in line exactly
    // when it matters.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  it("does not flag a row naming two disputes, where the figure is a sum and nothing can disagree", async () => {
    const { deps, syncLedger } = repairDeps({
      repair: [
        {
          id: "o1",
          chargebackLossIds: ["dp_2", "dp_3"],
          chargebackLostMinor: 10000,
          chargebackDisputeId: null,
        },
      ],
      held: [],
      heldAfterSync: [
        { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" },
        { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_3"), amountMinor: 15000, direction: "debit" },
      ],
      disputes: [
        { orderId: "o1", disputeId: "dp_2", state: "lost", lostMinor: 25000 },
        { orderId: "o1", disputeId: "dp_3", state: "lost", lostMinor: 15000 },
      ],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    // The comparison is only made where it means something: on a multi-id row the figure is a sum, and 10000 is not a
    // disagreement with either dispute - it is simply the figure the repair exists to correct.
    expect(result.flagged).toBe(0);
    expect(result.repaired).toBe(1);
    expect(syncLedger).toHaveBeenCalledWith("o1");
  });

  it("reads the rows a previous run looked at, so a marked row is not lost to the pass", async () => {
    // The second read of the rotation: the rows already carrying the marker. Without it every marked row becomes
    // invisible to the repair for good, which is the failure the marker would otherwise introduce in place of the
    // starvation it fixes.
    const { deps, syncLedger } = repairDeps({
      repair: [],
      markedRepair: [
        { id: "o2", chargebackLossIds: ["dp_2"], chargebackLostMinor: 0, chargebackDisputeId: null },
      ],
      held: [],
      heldAfterSync: [
        { idempotencyKey: chargebackDisputeKeyOf("o2", "dp_2"), amountMinor: 25000, direction: "debit" },
      ],
      disputes: [{ orderId: "o2", disputeId: "dp_2", state: "lost", lostMinor: 25000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.repaired).toBe(1);
    expect(syncLedger).toHaveBeenCalledWith("o2");
  });

  it("marks a row it examined and found nothing wrong, which is the ordinary page", async () => {
    // The commonest page shape: a stamped row naming a dispute whose debit is already in the ledger, so there is
    // nothing to repair. It is written by nothing else, so without the marker it keeps the head of the page for ever
    // and a fresh crash row - the newest `updatedAt` in the group - is never reached.
    const { deps, updateMany } = repairDeps({
      repair: [{ id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 0, chargebackDisputeId: null }],
      held: [{ idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.repaired).toBe(0);
    expect(result.flagged).toBe(0);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  it("clears a figure nothing names, and only that shape", async () => {
    const { deps, updateMany } = repairDeps({ orphan: [{ id: "o9" }] });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result.cleared).toBe(1);
    // Guarded on the clause that selected it: a row that named a dispute between the read and this write keeps its
    // figure, because it is no longer the shape this clears.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "o9", AND: [chargebackLossOrphanFigureWhere()] },
      data: { chargebackLostMinor: null, chargebackLostAt: null, chargebackDisputeId: null },
    });
  });

  it("names a legacy loss the list does not carry, when its own dispute record says it was lost (row 2656)", async () => {
    const { deps, updateMany, syncLedger } = repairDeps({
      repair: [
        { id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 25000, chargebackDisputeId: "dp_1" },
      ],
      // dp_2's debit was already there; dp_1's is what this pass writes from the dispute record.
      held: [{ idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" }],
      heldAfterSync: [
        { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" },
        { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_1"), amountMinor: 15000, direction: "debit" },
      ],
      disputes: [{ orderId: "o1", disputeId: "dp_1", state: "lost", lostMinor: 15000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    // The legacy id is pushed onto the list under a guard on the list this pass read...
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "o1", chargebackLossIds: { equals: ["dp_2"] } },
      data: { chargebackLossIds: { push: ["dp_1"] } },
    });
    // ...and then the figure is the sum of both, which is the understatement row 2656 describes.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "o1", chargebackLossIds: { equals: ["dp_2", "dp_1"] } },
      data: { chargebackLostMinor: 40000, chargebackLostAt: expect.any(Date) },
    });
    expect(syncLedger).toHaveBeenCalledWith("o1");
    expect(result.repaired).toBe(1);
  });

  it("does not name a legacy id whose dispute was won", async () => {
    const { deps, updateMany } = repairDeps({
      repair: [
        { id: "o1", chargebackLossIds: ["dp_2"], chargebackLostMinor: 25000, chargebackDisputeId: "dp_1" },
      ],
      held: [{ idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" }],
      disputes: [{ orderId: "o1", disputeId: "dp_1", state: "won", lostMinor: 15000 }],
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    // Naming it would add a debit the bank handed back, which is the overstatement the other direction.
    expect(updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { chargebackLossIds: { push: ["dp_1"] } } }));
    expect(result.repaired).toBe(0);
  });
});

describe("the sweep that stamps a dispute the webhook missed", () => {
  it("reads the queued refunds that carry no stamp and no loss, and the ones never asked first", async () => {
    const { deps, findMany } = makeDeps([]);
    await stampDisputesTheWebhookMissed(deps);

    expect(findMany).toHaveBeenCalledWith({
      where: NEVER_ASKED_WHERE,
      select: SWEEP_SELECT,
      orderBy: { updatedAt: "asc" },
      take: DISPUTE_STAMP_SWEEP_PAGE,
    });
  });

  it("reads the rows asked longest ago only after the ones nobody has asked, and only for the rest of the page", async () => {
    const { deps, findMany } = makeDeps(
      [{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }],
      {},
      [{ id: "o2", paymentIntentId: "pi_2", refundStatus: "manual" }]
    );
    await stampDisputesTheWebhookMissed(deps);

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0]).toEqual({
      where: ASKED_BEFORE_WHERE,
      select: SWEEP_SELECT,
      orderBy: [{ sweepAttemptedAt: "asc" }, { updatedAt: "asc" }],
      take: DISPUTE_STAMP_SWEEP_PAGE - 1,
    });
  });

  it("asks the provider once per payment, not once per order", async () => {
    const { deps, list } = makeDeps([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
      { id: "o2", paymentIntentId: "pi_1", refundStatus: "manual" },
    ]);
    await stampDisputesTheWebhookMissed(deps);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({
      payment_intent: "pi_1",
      limit: DISPUTE_STAMP_SWEEP_DISPUTES,
    });
  });

  it("writes the handler's own stamp, through the handler's own where", async () => {
    const { deps, updateMany } = makeDeps(
      [{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }],
      { pi_1: [{ id: "dp_1", status: "lost" }] }
    );
    const result = await stampDisputesTheWebhookMissed(deps);

    expect(updateMany).toHaveBeenCalledWith({
      where: chargebackLossStampWhere("pi_1", "dp_1"),
      data: {
        needsReconciliationAt: now,
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        reconciliationKind: "dispute",
        // The loss columns are not cleared by this write any more (row 2054): the id is named in a
        // separate per-order write and the figure recomputed from the ledger.
        chargebackDisputeId: "dp_1",
        updatedAt: now,
      },
    });
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
    // The stamp is the whole point: the guard the payout routes ask now refuses the row.
    expect(
      handPayoutBlockedByDispute({
        needsReconciliationAt: now,
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        reconciliationKind: "dispute",
      })
    ).toEqual({ blocked: true, lost: false, message: expect.any(String) });
  });

  it("marks a payment with no dispute as asked, so the next page starts past it", async () => {
    const { deps, updateMany } = makeDeps([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
    ]);
    const result = await stampDisputesTheWebhookMissed(deps);

    // Nothing is stamped, and the row is not left exactly as it was: the mark is what
    // stops this row holding the head of every later page.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(askedMark(["o1"]));
    expect(result).toEqual({ looked: 1, stamped: 0, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("stamps a lost dispute and leaves a won one alone", async () => {
    const { deps, updateMany, list } = makeDeps(
      [
        { id: "o1", paymentIntentId: "pi_won", refundStatus: "manual" },
        { id: "o2", paymentIntentId: "pi_lost", refundStatus: "manual" },
      ],
      { pi_won: [{ id: "dp_won", status: "won" }], pi_lost: [{ id: "dp_lost", status: "lost" }] }
    );
    const result = await stampDisputesTheWebhookMissed(deps);

    // The bank gave the money back on pi_won: no stamp, no loss, and a person is not sent
    // to reconcile a payment that is fine.
    const stampedIntents = updateMany.mock.calls
      .map((call) => call[0])
      .filter((args: any) => args.data?.needsReconciliationAt)
      .map((args: any) => args.where.paymentIntentId);
    expect(stampedIntents).toEqual(["pi_lost"]);
    // And the won row is marked as asked instead of being re-asked every run.
    expect(updateMany).toHaveBeenCalledWith(askedMark(["o1"]));
    expect(list).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ looked: 2, stamped: 1, asked: 2, won: 1, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("still stamps a dispute the provider reports as open, and marks the row asked", async () => {
    const { deps, updateMany } = makeDeps(
      [{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }],
      { pi_1: [{ id: "dp_1", status: "needs_response" }] }
    );
    const result = await stampDisputesTheWebhookMissed(deps);

    // An open dispute is the one the handler stamps on `charge.dispute.created`, and a
    // delivery that never arrived leaves the same hole: the bank may take the money, so
    // the row is held. Only a win is skipped.
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: chargebackLossStampWhere("pi_1", "dp_1") })
    );
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("counts orders, not payments, when one payment stamps several of them", async () => {
    const { deps, updateMany } = makeDeps(
      [
        { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
        { id: "o2", paymentIntentId: "pi_1", refundStatus: "manual" },
        { id: "o3", paymentIntentId: "pi_1", refundStatus: "manual" },
      ],
      { pi_1: [{ id: "dp_1", status: "lost" }] }
    );
    updateMany.mockResolvedValue({ count: 3 });
    const result = await stampDisputesTheWebhookMissed(deps);

    expect(result).toEqual({ looked: 3, stamped: 3, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
    // The row was asked once and the stamp write covered all three orders in one statement. The
    // loss id is named per order rather than by that statement (row 2054: the id a legacy loss
    // carries is each row's own `chargebackDisputeId`), so the calls are the stamp plus one push
    // per order - not one call, and not one push for the payment.
    const stampCalls = updateMany.mock.calls.filter((call: any[]) => call[0].where?.paymentIntentId);
    const pushCalls = updateMany.mock.calls.filter((call: any[]) => call[0].data?.chargebackLossIds);
    expect(stampCalls).toHaveLength(1);
    expect(pushCalls.map((call: any[]) => call[0].where.id).sort()).toEqual(["o1", "o2", "o3"]);
  });

  it("keeps going when the provider cannot be read for one payment, and marks that row asked", async () => {
    const { deps, updateMany, list, logger } = makeDeps(
      [
        { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
        { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
      ],
      { pi_2: [{ id: "dp_2", status: "lost" }] }
    );
    list.mockImplementation(async (params: any) => {
      if (params.payment_intent === "pi_1") throw new Error("provider down");
      return { data: [{ id: "dp_2", status: "lost" }] };
    });

    const result = await stampDisputesTheWebhookMissed(deps);

    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("pi_1"));
    // The stamp, the loss id named on the order it belongs to, then the mark for the payment that
    // could not be read: the row keeps its place in the queue but not the head of the page.
    expect(updateMany).toHaveBeenCalledTimes(3);
    expect(updateMany.mock.calls[0][0].data.chargebackDisputeId).toBe("dp_2");
    expect(updateMany.mock.calls[1][0].data.chargebackLossIds).toEqual({ push: ["dp_2"] });
    expect(updateMany).toHaveBeenCalledWith(askedMark(["o1"]));
    // The one ask the provider refused is counted as refused, not as an ask that found
    // nothing: the caller needs the difference to tell a page it could not read from a page
    // with nothing on it.
    expect(result).toEqual({ looked: 2, stamped: 1, asked: 2, won: 0, failed: 1, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("counts every ask the provider refused, so a page nothing could be read from is not an empty page", async () => {
    const { deps, updateMany, list } = makeDeps([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
      { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
      { id: "o3", paymentIntentId: "pi_3", refundStatus: "manual_pending" },
    ]);
    list.mockRejectedValue(new Error("provider down"));

    const result = await stampDisputesTheWebhookMissed(deps);

    // Nothing was read and nothing was stamped: all three asks are counted as refused, and
    // the only write is the mark that keeps the rows off the head of the next page.
    expect(result).toEqual({ looked: 3, stamped: 0, asked: 3, won: 0, failed: 3, repaired: 0, flagged: 0, cleared: 0 });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(askedMark(["o1", "o2", "o3"]));
  });

  it("stamps a payment whose newer dispute was won when an older one was lost", async () => {
    const { deps, updateMany, list } = makeDeps(
      [{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }],
      // Newest first, as the provider lists them.
      { pi_1: [{ id: "dp_won", status: "won" }, { id: "dp_lost", status: "lost" }] }
    );
    const result = await stampDisputesTheWebhookMissed(deps);

    // The win is about the newer dispute. The bank kept the money on the older one, so
    // that is the dispute this payment is stamped for.
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: chargebackLossStampWhere("pi_1", "dp_lost") })
    );
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
    // One question, wide enough to see the second dispute.
    expect(list).toHaveBeenCalledWith({
      payment_intent: "pi_1",
      limit: DISPUTE_STAMP_SWEEP_DISPUTES,
    });
  });

  it("does not stamp a payment whose disputes were all won", async () => {
    const { deps, updateMany, list } = makeDeps(
      [{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }],
      { pi_1: [{ id: "dp_1", status: "won" }, { id: "dp_2", status: "warning_closed" }] }
    );
    const result = await stampDisputesTheWebhookMissed(deps);

    // Only the mark: nothing is stamped, and the payment is counted once as won rather
    // than once per dispute.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(askedMark(["o1"]));
    expect(result).toEqual({ looked: 1, stamped: 0, asked: 1, won: 1, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
    expect(list).toHaveBeenCalledWith({
      payment_intent: "pi_1",
      limit: DISPUTE_STAMP_SWEEP_DISPUTES,
    });
  });

  it("asks nobody when no row is queued", async () => {
    const { deps, list, updateMany } = makeDeps([]);
    const result = await stampDisputesTheWebhookMissed(deps);
    expect(list).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ looked: 0, stamped: 0, asked: 0, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("refuses to run when the provider client carries no dispute reader", async () => {
    const { deps, findMany, updateMany, logger } = makeDeps([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
    ]);

    await expect(
      stampDisputesTheWebhookMissed({ ...deps, disputes: undefined as any })
    ).rejects.toThrow(/stripe\.disputes/);
    // Refused before anything is read: no row is asked about and no row is marked, so a
    // client without the reader cannot look like a sweep that keeps finding nothing.
    expect(findMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(logger.warning).not.toHaveBeenCalled();
  });
});

describe("which provider statuses are a win", () => {
  it("reads the handler's three won statuses as a win and nothing else", () => {
    expect(disputeStatusIsWin("won")).toBe(true);
    expect(disputeStatusIsWin("warning_closed")).toBe(true);
    expect(disputeStatusIsWin("prevented")).toBe(true);
    expect(disputeStatusIsWin("lost")).toBe(false);
    expect(disputeStatusIsWin("needs_response")).toBe(false);
    expect(disputeStatusIsWin("under_review")).toBe(false);
    expect(disputeStatusIsWin(null)).toBe(false);
    expect(disputeStatusIsWin(undefined)).toBe(false);
  });
});
