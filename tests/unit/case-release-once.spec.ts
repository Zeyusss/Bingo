// Row 693, the release half: the money an order's cases were holding is released
// once, when the last open case closes. These cases pin the three ways that goes
// wrong - a release while another case still holds the order, a second release for
// the same order, and a release of an amount nobody knows - plus the reopen cycle,
// which is the one a per-cycle reading would get wrong.
const { releaseOrderMoneyIfLastCaseClosed } = require("../../apps/order-service/src/utils/case-release");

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

const txFor = (opts: { openCases?: number; order?: any | null; writeCount?: number } = {}) => {
  const tx: any = {
    order_cases: { count: jest.fn(async () => opts.openCases ?? 0) },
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
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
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
      data: { releasedMinor: 90_00, releaseNumber: 1, releaseRefusedAt: null, releaseRefusedReason: null },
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

  it("does not release a second time after a reopen closes again", async () => {
    // The cycle: the last case closes and the money is released; an admin reopens
    // a case on the same order, which freezes it again; that case closes. A
    // per-cycle release would pay the seller's earning twice, and the earning is
    // one ledger row per order.
    let releasedMinor: number | null = null;
    const tx: any = {
      order_cases: { count: jest.fn() },
      orders: {
        findUnique: jest.fn(async () => order({ releasedMinor })),
        // A store that honours the guard and refuses a second write, and that
        // accepts an unguarded one - which is what makes this case fail if the
        // guard ever leaves the where clause.
        updateMany: jest.fn(async (args: any) => {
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

    tx.order_cases.count.mockResolvedValue(0);
    expect((await release(tx, "case-1")).released).toBe(true);

    // Reopened: the case holds the order again.
    tx.order_cases.count.mockResolvedValue(1);
    expect((await release(tx, "case-1")).reason).toBe("cases_open");

    // Decided again: the order is case-free, and the release must not move.
    tx.order_cases.count.mockResolvedValue(0);
    const second = await release(tx, "case-1");

    expect(second).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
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
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.case_events.create).not.toHaveBeenCalled();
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
      orders: { findMany: jest.fn(async () => [{ id: "order-b" }, { id: "order-c" }]) },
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
    const orderQuery = db.orders.findMany.mock.calls[0][0];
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
    expect(result).toEqual({ released: [], skipped: [] });
    expect(attempt).not.toHaveBeenCalled();
    expect(db.order_cases.findMany).not.toHaveBeenCalled();
  });

  it("bounds the selection on the deploy instant rather than on age", async () => {
    const start = new Date("2026-12-01T00:00:00Z");
    const attempt = jest.fn(async () => ({ released: true, amountMinor: 90_00, reason: "released" }));
    const db = {
      order_cases: { findMany: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]) },
      orders: { findMany: jest.fn(async () => [{ id: "order-1" }]) },
    };

    await releaseClosedCaseOrders({ db, now: NOW, start, attempt });

    expect(db.order_cases.findMany.mock.calls[0][0].where.decidedAt).toEqual({ gte: start });
  });
});

describe("the release sweep with no attempt injected", () => {
  const { releaseClosedCaseOrders } = require("../../apps/order-service/src/utils/case-release");

  it("runs the real attempt, in a transaction it opens itself", async () => {
    const db = {
      order_cases: { findMany: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]) },
      orders: { findMany: jest.fn(async () => [{ id: "order-1" }]) },
    };
    const transaction = jest.fn(async (work: any) => work(txFor({ openCases: 0, writeCount: 1 })));

    const result = await releaseClosedCaseOrders({ db, now: NOW, start: new Date(0), transaction });

    expect(result.released).toEqual([{ orderId: "order-1", amountMinor: 90_00 }]);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
