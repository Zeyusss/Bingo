// Row 693, the release half: the money an order's cases were holding is released
// once, when the last open case closes. These cases pin the three ways that goes
// wrong - a release while another case still holds the order, a second release for
// the same order, and a release of an amount nobody knows - plus the reopen cycle,
// which is the one a per-cycle reading would get wrong.
const { releaseOrderMoneyIfLastCaseClosed } = require("../../apps/order-service/src/utils/case-release");
const { releaseRefusalSentence } = require("../../packages/utils/release-refusal");
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";

const NOW = new Date("2026-12-08T09:00:00Z");

// total 100.00 at a 10.00 fee leaves the seller 90.00.
const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  total: 100,
  paymentMethod: "card",
  platformFeeMinor: 10_00,
  platformFeeRecordedAt: new Date("2026-12-01T00:00:00Z"),
  refundedMinor: 0,
  refundStatus: null,
  refundUnattributedAt: null,
  releasedMinor: null,
  ...over,
});

// The release asks whether the order still has a holding case through the both-types reader,
// so the fake answers that pipeline from a store: `openCases` is how many holding cases this
// order has, and each one is a real row the predicate has to match.
const holdingRows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `case-other-${i + 1}`, orderId: "order-1", status: "open" }));

const txFor = (opts: { openCases?: number; order?: any | null; writeCount?: number } = {}) => {
  const tx: any = {
    order_cases: {
      aggregateRaw: caseRowsAggregateRaw(holdingRows(opts.openCases ?? 0)),
    },
    orders: {
      findUnique: jest.fn(async () => (opts.order === undefined ? order() : opts.order)),
      updateMany: jest.fn(async () => ({ count: opts.writeCount ?? 1 })),
    },
    case_events: { create: jest.fn(async () => ({})) },
  };
  return tx;
};

const release = (tx: any, caseId = "case-1") =>
  releaseOrderMoneyIfLastCaseClosed({ tx, orderId: "order-1", caseId, now: NOW });

describe("releasing an order's money when its last case closes", () => {
  it("does not release while another case still holds the order", async () => {
    const tx = txFor({ openCases: 1 });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "cases_open" });
    // Nothing is stamped - this is not a refusal - but a mark an earlier attempt left
    // is cleared, or the row keeps saying why it was refused after the answer moved on.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", AND: [{ releaseRefusedReason: { isSet: true } }] },
      data: { releaseRefusedAt: null, releaseRefusedReason: null, releaseRefusedCaseId: null      },
    });
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("releases once, guarded, and records the release as a case event", async () => {
    const tx = txFor({ openCases: 0 });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: true, amountMinor: 90_00, reason: "released" });
    // The guard is the write's own condition, not only the read above it: a retry
    // and a second closer both match nothing here rather than writing over the
    // first release. The clause shape matters on Mongo - an absent field is not
    // null - so it is asserted exactly.
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        AND: [{ OR: [{ releasedMinor: null }, { releasedMinor: { isSet: false } }] }],
      },
      // The mark a refused attempt may have left is cleared by the release itself.
      data: {
        releasedMinor: 90_00,
        releaseNumber: 1,
        releaseRefusedAt: null,
        releaseRefusedReason: null,
        releaseRefusedCaseId: null,
           },
    });
    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: {
        caseId: "case-1",
        at: NOW,
        actorType: "system",
        kind: "release_recorded",
        amountMinor: 90_00,
      },
    });
  });

  it("writes nothing when the order is already released", async () => {
    const tx = txFor({ openCases: 0, order: order({ releasedMinor: 90_00, releaseNumber: 1 }) });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("releases when the order's other case is decided, because a decided case holds nothing", async () => {
    // The direction that pays out is pinned by the case above; this is the direction that
    // never pays: a predicate that counted every row as holding would refuse this release,
    // and a seller who is never paid is a defect too. The row here is on the order, is a
    // case, and is decided - so it must not count.
    const tx: any = {
      order_cases: {
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-2", orderId: "order-1", status: "decided", decidedAt: "2026-12-01T09:00:00.000Z" },
        ]),
      },
      orders: {
        findUnique: jest.fn(async () => order()),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      case_events: { create: jest.fn(async () => ({})) },
    };

    const outcome = await release(tx);

    expect(outcome).toMatchObject({ released: true });
    expect(tx.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ releasedMinor: expect.any(Number) }) }),
    );
  });

  it("does not release a second time after a reopen closes again", async () => {
    // The cycle: the last case closes and the money is released; an admin reopens
    // a case on the same order, which freezes it again; that case closes. A
    // per-cycle release would pay the seller's earning twice, and the earning is
    // one ledger row per order.
    let releasedMinor: number | null = null;
    const tx: any = {
      order_cases: { aggregateRaw: caseRowsAggregateRaw(holdingRows(0)) },
      orders: {
        findUnique: jest.fn(async () => order({ releasedMinor })),
        // A store that honours the guard and refuses a second write, and that
        // accepts an unguarded one - which is what makes this case fail if the
        // guard ever leaves the where clause.
        updateMany: jest.fn(async (args: any) => {
          // Only the release carries an amount; every other write here is the refusal
          // mark being cleared.
          if (args?.data?.releasedMinor === undefined) return { count: 0 };
          const guarded = JSON.stringify(args?.where ?? {}).includes("isSet");
          if (!guarded) {
            releasedMinor = 90_00;
            return { count: 1 };
          }
          if (releasedMinor !== null) return { count: 0 };
          releasedMinor = 90_00;
          return { count: 1 };
        }),
      },
      case_events: { create: jest.fn(async () => ({})) },
    };

    tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw(holdingRows(0)));
    expect((await release(tx, "case-1")).released).toBe(true);

    // Reopened: the case holds the order again.
    tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw(holdingRows(1)));
    expect((await release(tx, "case-1")).reason).toBe("cases_open");

    // Decided again: the order is case-free, and the release must not move.
    tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw(holdingRows(0)));
    const second = await release(tx, "case-1");

    expect(second).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
    // Two writes: the release, and the clear the reopen's cases_open answer asked for.
    // A third release never happens, and that is what this case is for.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.case_events.create).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when another transaction took the release first", async () => {
    // The count is read: two closers that both see no open cases cannot both
    // release, and the loser is an answer rather than an error.
    const tx = txFor({ openCases: 0, writeCount: 0 });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("refuses to release an amount it cannot compute, rather than releasing zero", async () => {
    // A fee of zero with no marker is a fee write that never landed, not a waived
    // commission. Writing 0 here would say the seller is owed nothing.
    const tx = txFor({ openCases: 0, order: order({ platformFeeMinor: 0, platformFeeRecordedAt: null }) });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "earning_unknown" });
    // The mark lands here, in the transaction that closed the case, rather than only
    // from the post-commit path: a refusal on the request path used to leave the row
    // unmarked until the next sweep, and a deploy that never swept left it for good.
    // The where is the id alone - the first shape filtered on `releaseRefusedReason:
    // { not: reason }`, which on Mongo matches nothing for a row that has never been
    // marked, so the mark never landed at all.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { releaseRefusedAt: NOW, releaseRefusedReason: "earning_unknown", releaseRefusedCaseId: "case-1"      },
    });
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("names the fee that is bigger than the amount kept, and the operator is told so", async () => {
    // The order is the one tests/unit/seller-negative-fee-share.spec.ts:66-72 pins as
    // real (row 1053 / issue #1063): charged 10.00 after a 990.00 coupon, carrying 50.00
    // of the session fee, so the seller's earning is -40.00. Every reader used to drop
    // that negative. The release stamped it earning_unknown, so the admin queue told an
    // operator "no platform fee is recorded on this order" about an order whose fee is
    // recorded and pinned by that spec. Two causes, two reasons.
    const tx = txFor({
      openCases: 0,
      order: order({ total: 10, discountAmount: 990, platformFeeMinor: 5000 }),
    });

    const outcome = await release(tx);

    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "fee_above_kept_amount" });
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: {
        releaseRefusedAt: NOW,
        releaseRefusedReason: "fee_above_kept_amount",
        releaseRefusedCaseId: "case-1",
           },
    });
    // What the queue prints for it, from the same token: the fee is bigger than the
    // amount the order kept, not missing.
    expect(releaseRefusalSentence(outcome.reason)).toContain(
      "larger than the amount the order kept",
    );
    expect(releaseRefusalSentence(outcome.reason)).not.toContain("no platform fee");
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("says on the row which case asked and when, and clears it when the answer is not a refusal", async () => {
    const tx = txFor({ openCases: 0, order: order({ platformFeeMinor: 0, platformFeeRecordedAt: null }) });
    await release(tx, "case-7");

    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { releaseRefusedAt: NOW, releaseRefusedReason: "earning_unknown", releaseRefusedCaseId: "case-7"      },
    });

    // The same order, a case reopened and then closed while another is open: the
    // answer is cases_open, and the stale reason must not stand. Measured by the
    // reviewer: mark earning_unknown, open a case, ask again, and the row still read
    // earning_unknown with nothing saying it was stale.
    const reopened = txFor({ openCases: 1 });
    await release(reopened, "case-8");

    expect(reopened.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", AND: [{ releaseRefusedReason: { isSet: true } }] },
      data: { releaseRefusedAt: null, releaseRefusedReason: null, releaseRefusedCaseId: null      },
    });
  });
});

describe("asking for the release again after the decision committed", () => {
  const { releaseOrderMoneyAfterCommit } = require("../../apps/order-service/src/utils/case-release");

  it("takes the release in a transaction of its own when the first attempt could not see it", async () => {
    const tx = txFor({ openCases: 0 });
    const transaction = jest.fn(async (work: any) => work(tx));

    const outcome = await releaseOrderMoneyAfterCommit({
      orderId: "order-1",
      caseId: "case-1",
      now: NOW,
      transaction,
    });

    expect(outcome).toEqual({ released: true, amountMinor: 90_00, reason: "released" });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("answers a failed second attempt with attempt_failed instead of throwing at the decision", async () => {
    const transaction = jest.fn(async () => {
      throw new Error("WriteConflict");
    });

    const outcome = await releaseOrderMoneyAfterCommit({
      orderId: "order-1",
      caseId: "case-1",
      now: NOW,
      transaction,
    });

    // The decision has already committed and been recorded. An error here would tell
    // an admin their decision failed when it did not, so the refusal is reported and
    // the sweep retries it.
    expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "attempt_failed" });
  });
});

describe("the release sweep", () => {
  const { releaseClosedCaseOrders } = require("../../apps/order-service/src/utils/case-release");

  it("asks about the oldest unreleased orders, newest case each, and skips the rest", async () => {
    const db = {
      order_cases: {
        // The newest decided case per order comes through the both-types reader, so the rows
        // arrive here with the status and the decision stamp the sweep sorts on.
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-b2", orderId: "order-b", status: "decided", decidedAt: "2026-12-03T09:00:00.000Z" },
          { id: "case-b1", orderId: "order-b", status: "decided", decidedAt: "2026-12-02T09:00:00.000Z" },
          { id: "case-c1", orderId: "order-c", status: "decided", decidedAt: "2026-12-01T09:00:00.000Z" },
        ]),
        findMany: jest.fn(async (args: any) =>
          args?.where?.orderId
            ? [
                // Newest first, as the query asks.
                { id: "case-b2", orderId: "order-b" },
                { id: "case-b1", orderId: "order-b" },
                { id: "case-c1", orderId: "order-c" },
              ]
            : [
                // Oldest decided first, as the page query asks.
                { id: "case-a1", orderId: "order-a" },
                { id: "case-a2", orderId: "order-a" },
                { id: "case-b1", orderId: "order-b" },
                { id: "case-c1", orderId: "order-c" },
              ],
        ),
      },
      // order-a has its release recorded, so its decided cases are not work.
      orders: { findMany: jest.fn(async (args?: any) => [{ id: "order-b" }, { id: "order-c" }]) },
    };
    const outcomes: Record<string, any> = {
      "order-b": { released: true, amountMinor: 90_00, reason: "released" },
      "order-a": { released: false, amountMinor: 0, reason: "already_released" },
      "order-c": { released: false, amountMinor: 0, reason: "cases_open" },
    };
    const asked: Array<{ orderId: string; caseId: string }> = [];
    const attempt = jest.fn(async (input: any) => {
      asked.push({ orderId: input.orderId, caseId: input.caseId });
      return outcomes[input.orderId];
    });

    const result = await releaseClosedCaseOrders({ db, now: NOW, start: new Date(0), attempt });

    expect(result.released).toEqual([{ orderId: "order-b", amountMinor: 90_00 }]);
    expect(result.skipped).toEqual([{ orderId: "order-c", reason: "cases_open" }]);
    // One attempt per order, not per case, and the case it names is the newest
    // decided one - the close whose event the release is recorded against.
    expect(asked).toEqual([
      { orderId: "order-b", caseId: "case-b2" },
      { orderId: "order-c", caseId: "case-c1" },
    ]);
    // Selected by whether the release happened, not by age: no lower bound on
    // decidedAt, oldest first, and the orders query is the one that drops the
    // released ones rather than letting them take slots in the batch.
    const page = db.order_cases.findMany.mock.calls[0][0];
    expect(page.where).toEqual({ status: "decided", decidedAt: { gte: new Date(0) } });
    expect(page.orderBy).toEqual([{ decidedAt: "asc" }, { id: "asc" }]);
    // The orders query asks through the guard, which covers both shapes of "no
    // release yet": the column set to null, and the field absent on a row written
    // before the column existed. A bare `releasedMinor: null` here would compile,
    // pass a mock and match nothing in production.
    const orderQuery: any = (db.orders.findMany as any).mock.calls[0][0];
    expect(Array.isArray(orderQuery.where.id.in)).toBe(true);
    expect(orderQuery.where.AND).toEqual([{ OR: [{ releasedMinor: null }, { releasedMinor: { isSet: false } }] }]);
    expect(orderQuery.where.releasedMinor).toBeUndefined();
  });

  it("reads past a page of already-released orders instead of starving the batch", async () => {
    // The first page is entirely one released order's cases - the shape that left the
    // ten oldest orders unreleased run after run in the first version.
    const releasedPage = Array.from({ length: 200 }, (_, i) => ({
      id: `case-a${String(i).padStart(3, "0")}`,
      orderId: "order-a",
    }));
    const db = {
      order_cases: {
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-z1", orderId: "order-z", status: "decided", decidedAt: "2026-12-03T09:00:00.000Z" },
        ]),
        findMany: jest.fn(async (args: any) => {
          if (args?.where?.orderId) return [{ id: "case-z1", orderId: "order-z" }];
          if (args?.cursor) return [{ id: "case-z1", orderId: "order-z" }];
          return releasedPage;
        }),
      },
      orders: {
        findMany: jest.fn(async (args: any) =>
          (args?.where?.id?.in ?? []).includes("order-z") ? [{ id: "order-z" }] : [],
        ),
      },
    };
    const asked: Array<{ orderId: string; caseId: string }> = [];
    const attempt = jest.fn(async (input: any) => {
      asked.push({ orderId: input.orderId, caseId: input.caseId });
      return { released: true, amountMinor: 90_00, reason: "released" };
    });

    const result = await releaseClosedCaseOrders({ db, now: NOW, start: new Date(0), limit: 1, attempt });

    expect(asked).toEqual([{ orderId: "order-z", caseId: "case-z1" }]);
    expect(result.released).toEqual([{ orderId: "order-z", amountMinor: 90_00 }]);
    // It asked the store for the next page rather than giving up on a short batch.
    expect(db.order_cases.findMany.mock.calls[1][0].cursor).toEqual({ id: "case-a199" });
  });
});

  it("finds the decided case on an order whose case row holds a plain string orderId", async () => {
    const { releaseClosedCaseOrders } = require("../../apps/order-service/src/utils/case-release");
    // The withhold direction of the row this cut is about: the typed read cannot match this row
    // (Prisma casts the filter to an ObjectId, the column holds a plain string), so the order
    // fell out of `newestByOrder` and the sweep skipped it as `no_decided_case` - a seller never
    // paid, with nothing thrown and the run reporting success.
    const db = {
      order_cases: {
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-s1", orderId: "order-s", status: "decided", decidedAt: "2026-12-02T09:00:00.000Z" },
        ]),
        // The typed read, modelled: the page query sees the row, the id-filtered one does not.
        findMany: jest.fn(async (args: any) =>
          args?.where?.orderId ? [] : [{ id: "case-s1", orderId: "order-s" }],
        ),
      },
      orders: { findMany: jest.fn(async () => [{ id: "order-s" }]) },
    };
    const asked: Array<{ orderId: string; caseId: string }> = [];
    const attempt = jest.fn(async (input: any) => {
      asked.push({ orderId: input.orderId, caseId: input.caseId });
      return { released: true, amountMinor: 90_00, reason: "released" };
    });

    const result = await releaseClosedCaseOrders({ db, now: NOW, start: new Date(0), attempt });

    expect(asked).toEqual([{ orderId: "order-s", caseId: "case-s1" }]);
    expect(result.released).toEqual([{ orderId: "order-s", amountMinor: 90_00 }]);
    expect(result.skipped).toEqual([]);
  });

describe("the release sweep's start bound", () => {
  const { releaseClosedCaseOrders } = require("../../apps/order-service/src/utils/case-release");

  it("takes nothing when the deploy instant is not set, and says so", async () => {
    const attempt = jest.fn();
    const db = {
      order_cases: { findMany: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]) },
      orders: { findMany: jest.fn(async () => [{ id: "order-1" }]) },
    };

    // No start anywhere: not passed, and not in the environment.
    const saved = process.env.CASE_RELEASE_SWEEP_START;
    delete process.env.CASE_RELEASE_SWEEP_START;
    const result = await releaseClosedCaseOrders({ db, now: NOW, attempt });
    if (saved !== undefined) process.env.CASE_RELEASE_SWEEP_START = saved;

    // A case decided before this mechanism existed must not be stamped released by a
    // cron, so an unconfigured deploy records nothing rather than rewriting history.
    expect(result).toEqual({ released: [], skipped: [], problem: "unset", start: null });
    expect(attempt).not.toHaveBeenCalled();
    expect(db.order_cases.findMany).not.toHaveBeenCalled();
  });

  it("tells an unreadable deploy instant apart from an unset one, and takes nothing either way", async () => {
    const attempt = jest.fn();
    const db = {
      order_cases: { findMany: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]) },
      orders: { findMany: jest.fn(async () => [{ id: "order-1" }]) },
    };

    const saved = process.env.CASE_RELEASE_SWEEP_START;
    process.env.CASE_RELEASE_SWEEP_START = "yesterday-ish";
    const result = await releaseClosedCaseOrders({ db, now: NOW, attempt });
    if (saved !== undefined) process.env.CASE_RELEASE_SWEEP_START = saved;
    else delete process.env.CASE_RELEASE_SWEEP_START;

    // Both take nothing, and they are not the same fact: one deploy has not gone live,
    // the other has a typo in it. The run says which, and the job record follows it.
    expect(result).toEqual({ released: [], skipped: [], problem: "unparseable", start: null });
    expect(attempt).not.toHaveBeenCalled();
  });

  it("bounds the selection on the deploy instant rather than on age", async () => {
    const start = new Date("2026-12-01T00:00:00Z");
    const attempt = jest.fn(async () => ({ released: true, amountMinor: 90_00, reason: "released" }));
    const db = {
      order_cases: {
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-1", orderId: "order-1", status: "decided", decidedAt: "2026-12-02T09:00:00.000Z" },
        ]),
        findMany: jest.fn(async (args?: any) => [{ id: "case-1", orderId: "order-1" }]),
      },
      orders: { findMany: jest.fn(async (args?: any) => [{ id: "order-1" }]) },
    };

    await releaseClosedCaseOrders({ db, now: NOW, start, attempt });

    const pageQuery: any = (db.order_cases.findMany as any).mock.calls[0][0];
    expect(pageQuery.where.decidedAt).toEqual({ gte: start });
  });
});

describe("the release sweep with no attempt injected", () => {
  const { releaseClosedCaseOrders } = require("../../apps/order-service/src/utils/case-release");

  it("runs the real attempt, in a transaction it opens itself", async () => {
    const db = {
      order_cases: {
        aggregateRaw: caseRowsAggregateRaw([
          { id: "case-1", orderId: "order-1", status: "decided", decidedAt: "2026-12-02T09:00:00.000Z" },
        ]),
        findMany: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]),
      },
      orders: { findMany: jest.fn(async () => [{ id: "order-1" }]) },
    };
    const transaction = jest.fn(async (work: any) => work(txFor({ openCases: 0, writeCount: 1 })));

    const result = await releaseClosedCaseOrders({ db, now: NOW, start: new Date(0), transaction });

    expect(result.released).toEqual([{ orderId: "order-1", amountMinor: 90_00 }]);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});

describe("the historical set, as a report", () => {
  const { releaseSweepBacklog } = require("../../apps/order-service/src/utils/case-release");

  const decidedCase = (id: string, orderId: string, decidedAt: Date) => ({ id, orderId, decidedAt });

  it("counts the whole set, pages it with a cursor, and reads it a batch at a time", async () => {
    const before = new Date("2026-12-01T00:00:00Z");
    const db = {
      order_cases: {
        findMany: jest.fn(async (args?: any) => [
          decidedCase("case-1", "order-1", new Date("2026-11-01T00:00:00Z")),
          decidedCase("case-2", "order-2", new Date("2026-11-02T00:00:00Z")),
          decidedCase("case-3", "order-3", new Date("2026-11-03T00:00:00Z")),
        ]),
      },
      orders: {
        findMany: jest.fn(async (args?: any) => [
          { id: "order-1", deliveredAt: new Date("2026-10-30T00:00:00Z"), fundsFrozenAt: null, releasedMinor: null },
          { id: "order-2", deliveredAt: new Date("2026-10-31T00:00:00Z"), fundsFrozenAt: new Date("2026-11-02T00:00:00Z"), releasedMinor: 90_00 },
          { id: "order-3", deliveredAt: null, fundsFrozenAt: new Date("2026-11-03T00:00:00Z"), releasedMinor: null },
        ]),
      },
      ledger_entries: {
        findMany: jest.fn(async (args?: any) => [
          { orderId: "order-1", entryType: "sale_earning" },
          { orderId: "order-3", entryType: "cod_settlement" },
        ]),
      },
    };

    const first = await releaseSweepBacklog({ db, before, limit: 1 });

    // order-2 carries a release, so the set is order-1 and order-3 - and the total is
    // counted over the whole set, not over the page, because sizing the debt is the
    // one thing this report exists for.
    expect(first.total).toBe(2);
    expect(first.truncated).toBe(false);
    expect(first.rows.map((row: any) => row.orderId)).toEqual(["order-1"]);
    expect(first.rows[0].earning).toBe("recorded");
    expect(first.rows[0].earningEntryType).toBe("sale_earning");
    expect(first.nextCursor).toBe("case-1");
    // One read for the batch's orders and one for its ledger rows, not two per row.
    expect(db.orders.findMany).toHaveBeenCalledTimes(1);
    expect(db.ledger_entries.findMany).toHaveBeenCalledTimes(1);
    // The two types are read off the writers: a card earning is `sale_earning`
    // (packages/utils/seller-ledger.ts:45) and a COD settlement is `cod_settlement`
    // (case-decision.ts:461). A list of "earning" matches nothing in this tree, and
    // "missing" is the answer that invites paying someone twice.
    const ledgerQuery: any = (db.ledger_entries.findMany as any).mock.calls[0][0];
    expect(ledgerQuery.where.entryType).toEqual({ in: ["sale_earning", "cod_settlement"] });

    const second = await releaseSweepBacklog({ db, before, limit: 1, cursor: first.nextCursor });

    expect(second.rows.map((row: any) => row.orderId)).toEqual(["order-3"]);
    expect(second.rows[0].earningEntryType).toBe("cod_settlement");
    expect(second.rows[0].frozen).toBe(true);
    expect(second.nextCursor).toBeNull();
    expect(second.total).toBe(2);
  });

  it("reads nothing when there is no bound to report against", async () => {
    const db = { order_cases: { findMany: jest.fn() }, orders: { findMany: jest.fn() }, ledger_entries: { findMany: jest.fn() } };

    const report = await releaseSweepBacklog({ db, before: null });

    expect(report).toEqual({ total: 0, rows: [], nextCursor: null, truncated: false });
    expect(db.order_cases.findMany).not.toHaveBeenCalled();
  });
});

describe("how a sweep run is recorded", () => {
  const { releaseSweepRunOutcome } = require("../../apps/order-service/src/utils/case-release");

  it("records a run that could not look as failed, and says which bound problem it was", () => {
    const looked = { released: [], skipped: [], problem: null, start: new Date(0) };

    expect(releaseSweepRunOutcome(looked as any)).toEqual({ status: "Success" });

    const unset = releaseSweepRunOutcome({ ...looked, problem: "unset", start: null } as any);
    expect(unset.status).toBe("Failed");
    expect(unset.error).toContain("is not set");

    const unreadable = releaseSweepRunOutcome({ ...looked, problem: "unparseable", start: null } as any, "yesterday-ish");
    expect(unreadable.status).toBe("Failed");
    // Not the same fact as unset: this deploy went live with a typo in it.
    expect(unreadable.error).toContain("yesterday-ish");
    expect(unreadable.error).not.toContain("is not set");
  });
});
