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
  return {
    deps: {
      orders: { findMany, updateMany },
      ledger: { findMany: ledgerFindMany },
      disputes: { list },
      logger,
      now: () => now,
    },
    findMany,
    updateMany,
    list,
    logger,
  };
};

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
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0 });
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
    expect(result).toEqual({ looked: 1, stamped: 0, asked: 1, won: 0, failed: 0 });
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
    expect(result).toEqual({ looked: 2, stamped: 1, asked: 2, won: 1, failed: 0 });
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
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0 });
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

    expect(result).toEqual({ looked: 3, stamped: 3, asked: 1, won: 0, failed: 0 });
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
    expect(result).toEqual({ looked: 2, stamped: 1, asked: 2, won: 0, failed: 1 });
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
    expect(result).toEqual({ looked: 3, stamped: 0, asked: 3, won: 0, failed: 3 });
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
    expect(result).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0 });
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
    expect(result).toEqual({ looked: 1, stamped: 0, asked: 1, won: 1, failed: 0 });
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
    expect(result).toEqual({ looked: 0, stamped: 0, asked: 0, won: 0, failed: 0 });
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
