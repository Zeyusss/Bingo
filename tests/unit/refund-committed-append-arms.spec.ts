// The two pending-refund arms that hand an order to a person raise the committed figure, and the
// order's log has to say so in the same commit. Measured before the fix: the day-old hand-off wrote
// `refundedMinor` to the order's total and appended nothing, and the nothing-to-refund cash arm did
// the same - so the log showed no reason for a commitment the row carried, and a person reading it
// saw money committed with no event behind it.
//
// A per-function count of appends called these covered. The append has to be on the same branch as
// the write, which is why each case below also asserts the arm that writes no figure appends
// nothing: an append moved off the figure arm passes a "the function appends" test and fails these.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), update: jest.fn(), count: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

const HOUR = 60 * 60 * 1000;

/**
 * The client the sweep is handed, plus the events its appends wrote.
 *
 * The transaction handle is the one the writer asserts on: `recordOrderEventIn` refuses a handle
 * that can write but cannot open a transaction, because two commits are the defect the append
 * exists to remove. The version read answers a row with no version yet, so the writer's own first
 * append takes it to 1 and the reply it gets back is the row it landed on.
 */
const makeDeps = (options: { appendThrows?: boolean } = {}) => {
  const events: any[] = [];
  const base: any = {
    orders: { findUnique: jest.fn(async () => ({ stateVersion: 0 })), updateMany: jest.fn(async () => ({ count: 1 })) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
  };
  const prisma: any = {
    ...base,
    $transaction: (fn: any) =>
      fn(
        asTransactionHandle({
          ...base,
          order_events: {
            findMany: jest.fn(async () => []),
            findUnique: jest.fn(async () => null),
            create: jest.fn(async (args: any) => {
              // Only the refund_committed append throws: the arm's own figure write has already
              // happened, and what this exercises is the append failing after it.
              if (options.appendThrows && args?.data?.kind === "refund_committed") throw new Error("the log is down");
              events.push(args?.data ?? {});
              return args?.data ?? {};
            }),
          },
          $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
        }),
      ),
  };
  const deps: any = {
    prisma,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    // A cash order never reaches the provider; a card order's answer here is "nothing to refund",
    // which is the arm at settle-pending-refund.ts:1236.
    processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: false, message: "no refund at the provider" }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
  };
  return { deps, events, prisma };
};

const cashOrder = (over: any = {}) => ({
  id: "order-cash",
  userId: "buyer-1",
  status: "Cancelled",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 100,
  // Past the day-long hand-over: this row is the day-old arm at :784.
  updatedAt: new Date(Date.now() - 25 * HOUR),
  refundAttempts: 0,
  refundLastAttemptAt: null,
  refundStatus: "pending",
  refundedMinor: null,
  // A cap: refundPayoutPrice answers `cap` for any positive refundOwedMinor.
  refundOwedMinor: 100_00,
  refundNote: "The buyer cancelled.",
  ...over,
});

const committedEvents = (events: any[]) => events.filter((e) => e?.kind === "refund_committed");


/**
 * Whether a claim's `refundedMinor` pin matches the row, in both shapes `sameNumberAsRead` writes.
 *
 * A row that carried a figure is pinned to that number; a row that carried none is pinned to its
 * ABSENCE - `unset("refundedMinor")`, which is `{ OR: [{ refundedMinor: null }, { refundedMinor: {
 * isSet: false } }] }`. Both have to be evaluated here or the null-read branch of the pin is
 * driven by nothing: a helper that only reads numbers answers "no pin" and lets every write through.
 */
const pinMatches = (where: any, store: { refundedMinor: number | null }): boolean => {
  if (!where || typeof where !== "object") return true;
  if (typeof where.refundedMinor === "number") return where.refundedMinor === store.refundedMinor;
  if (Array.isArray(where.OR)) {
    // The absence pin, as `unset` writes it: a row that carries a figure fails both arms.
    const absencePin = where.OR.every((arm: any) => {
      if (!arm || typeof arm !== "object" || !("refundedMinor" in arm)) return false;
      const want = arm.refundedMinor;
      if (want === null) return true;
      return want && typeof want === "object" && want.isSet === false;
    });
    if (absencePin) return store.refundedMinor === null;
  }
  for (const value of Object.values(where)) {
    if (Array.isArray(value)) {
      if (!value.every((clause) => pinMatches(clause, store))) return false;
    } else if (value && typeof value === "object") {
      if (!pinMatches(value, store)) return false;
    }
  }
  return true;
};

describe("a hand-off that commits a refund figure appends the event that says so", () => {
  beforeEach(() => jest.clearAllMocks());

  it("appends refund_committed with the cap it wrote on the day-old arm", async () => {
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(cashOrder() as any, deps);

    expect(result.state).toBe("manual");
    // The figure and the event are one commit: the arm's write carries it...
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(100_00);
    // ...and the log entry names the same figure, so the log's sum is the column's figure.
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].kind).toBe("refund_committed");
    expect(committed[0].data?.amountMinor).toBe(100_00);
    expect(committed[0].actorType).toBe("system");
  });

  it("appends the movement, not the figure, when the row already carries a commitment", async () => {
    // The fold sums the events; the arm sets the column. On a row that already carries 200.00 and a
    // 300.00 cap, appending 300.00 makes the log claim 500.00 committed on a column holding 300.00 -
    // the double count this case exists to catch. The movement is 100.00.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({ id: "order-already-committed", refundedMinor: 200_00, refundOwedMinor: 300_00, total: 300 }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    // The column is set to the figure, so the row ends holding the whole cap...
    expect(armWrite?.data?.refundedMinor).toBe(300_00);
    // ...and the log names what moved, so the two agree once the events are summed.
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(100_00);
  });

  it("refuses the write when another writer raises the figure in the window", async () => {
    // The movement is measured from the figure this pass read, so the write has to refuse if that
    // figure moved before it landed: otherwise the column takes the absolute total while the event
    // claims `total - the stale read`, and the log overstates what went back. The double evaluates
    // the pin the way the server would - a where that names a figure the row no longer holds
    // matches nothing - and raises the row first, which is the other writer landing in the window.
    const { deps, events, prisma } = makeDeps();
    let store = { refundedMinor: 200_00 };
    let first = true;
    prisma.orders.updateMany.mockImplementation(async (args: any) => {
      if (first) {
        first = false;
        // The other writer, between this pass's read and its write.
        store = { refundedMinor: 250_00 };
      }
      if (!pinMatches(args?.where, store)) return { count: 0 };
      if (typeof args?.data?.refundedMinor === "number") store = { refundedMinor: args.data.refundedMinor };
      return { count: 1 };
    });

    const result = await settlePendingRefund(
      cashOrder({ id: "order-raced", refundedMinor: 200_00, refundOwedMinor: 300_00, total: 300 }) as any,
      deps,
    );

    // Refused, not written with a smaller number: the arm hands the row back to the next pass.
    // Asserted as `skipped` rather than "not manual", because `refunded` is the state that says
    // money moved and a negative assertion would pass on it.
    expect(result.state).toBe("skipped");
    expect(committedEvents(events)).toHaveLength(0);
    expect(store.refundedMinor).toBe(250_00);
  });

  it("refuses the nothing-to-refund write when the figure moves in the window", async () => {
    // The same race one arm over. This arm's predicate is the surprising one - a commitment already
    // on the row is not preserved - so it is the arm where a stale read and a raised column diverge
    // most, and its pin needs its own case rather than the day-old arm's.
    const { deps, events, prisma } = makeDeps();
    let store = { refundedMinor: 200_00 };
    let first = true;
    prisma.orders.updateMany.mockImplementation(async (args: any) => {
      if (first) {
        first = false;
        store = { refundedMinor: 250_00 };
      }
      if (!pinMatches(args?.where, store)) return { count: 0 };
      if (typeof args?.data?.refundedMinor === "number") store = { refundedMinor: args.data.refundedMinor };
      return { count: 1 };
    });

    const result = await settlePendingRefund(
      cashOrder({
        id: "order-raced-cash",
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        total: 500,
        refundOwedMinor: 500_00,
        refundedMinor: 200_00,
      }) as any,
      deps,
    );

    expect(result.state).toBe("skipped");
    expect(committedEvents(events)).toHaveLength(0);
    expect(store.refundedMinor).toBe(250_00);
  });

  it("refuses the day-old write when a row with no figure gains one in the window", async () => {
    // The null-read branch of the pin. A row that carried no `refundedMinor` is pinned to its
    // ABSENCE (`unset("refundedMinor")`), so a writer that sets a figure in the window makes the
    // write miss. Without this case the absence pin is driven by nothing: a helper that read only
    // numeric pins would answer "no pin" and let this write through.
    const { deps, events, prisma } = makeDeps();
    let store: { refundedMinor: number | null } = { refundedMinor: null };
    let first = true;
    prisma.orders.updateMany.mockImplementation(async (args: any) => {
      if (first) {
        first = false;
        // The other writer, in the window, on a row that had carried nothing.
        store = { refundedMinor: 50_00 };
      }
      if (!pinMatches(args?.where, store)) return { count: 0 };
      if (typeof args?.data?.refundedMinor === "number") store = { refundedMinor: args.data.refundedMinor };
      return { count: 1 };
    });

    const result = await settlePendingRefund(
      cashOrder({ id: "order-null-read", refundedMinor: null, refundOwedMinor: 300_00, total: 300 }) as any,
      deps,
    );

    expect(result.state).toBe("skipped");
    expect(committedEvents(events)).toHaveLength(0);
    expect(store.refundedMinor).toBe(50_00);
  });

  it("still writes a row that carried no figure, so the absence pin admits it", async () => {
    // The other half of the absence pin, and the half that keeps it honest: a row with no
    // `refundedMinor` must still be written when nothing moved. A pin of `{ refundedMinor: 0 }`
    // instead of `unset(...)` would refuse every such row for good - Prisma does not match null
    // against an absent field - so the refusal case above needs this control beside it.
    const { deps, events, prisma } = makeDeps();
    let store: { refundedMinor: number | null } = { refundedMinor: null };
    prisma.orders.updateMany.mockImplementation(async (args: any) => {
      if (!pinMatches(args?.where, store)) return { count: 0 };
      if (typeof args?.data?.refundedMinor === "number") store = { refundedMinor: args.data.refundedMinor };
      return { count: 1 };
    });

    const result = await settlePendingRefund(
      cashOrder({ id: "order-null-healthy", refundedMinor: null, refundOwedMinor: 300_00, total: 300 }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    expect(store.refundedMinor).toBe(300_00);
    expect(committedEvents(events)).toHaveLength(1);
  });

  it("appends nothing on the day-old arm when the row prices a commitment and not a cap", async () => {
    // No cap: refundPayoutPrice answers `commitment`, the arm writes no figure, and an append here
    // would claim a commitment this write did not make - the same lie in the other direction.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(cashOrder({ refundOwedMinor: null, refundedMinor: 60_00 }) as any, deps);

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBeUndefined();
    expect(committedEvents(events)).toHaveLength(0);
  });

  it("appends refund_committed with the cash cap the nothing-to-refund arm wrote", async () => {
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      // Recent, so the day-old arm is not reached: this row falls to the nothing-to-refund arm.
      cashOrder({ id: "order-cash-recent", updatedAt: new Date(Date.now() - 20 * 60 * 1000), total: 500, refundOwedMinor: 500_00 }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(500_00);
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(500_00);
  });

  it("appends the movement on the nothing-to-refund arm too, not the figure", async () => {
    // The same double count one arm over, and this is the arm where it is likeliest: a cash row
    // with nothing to refund at the provider does not preserve a commitment already on it, so a
    // row arriving with 200.00 against a 500.00 total is exactly the shape where the figure and the
    // movement diverge. The column is set to 500.00; the log must name the 300.00 that moved.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({
        id: "order-cash-already-committed",
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        total: 500,
        refundOwedMinor: 500_00,
        refundedMinor: 200_00,
      }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBe(500_00);
    const committed = committedEvents(events);
    expect(committed).toHaveLength(1);
    expect(committed[0].data?.amountMinor).toBe(300_00);
  });

  it("names the log write when the nothing-to-refund arm's event could not be appended", async () => {
    // The append is the last write in the arm's transaction, so its failure rolls the figure back -
    // and the enclosing catch reports the retry. That sentence is true and does not say which write
    // failed, so the failure is named where it happened. Both halves are asserted: a case that only
    // checked the new words would let a later edit drop the retry sentence in silence.
    const { deps, events } = makeDeps({ appendThrows: true });
    const result = await settlePendingRefund(
      cashOrder({ id: "order-cash-log-down", updatedAt: new Date(Date.now() - 20 * 60 * 1000), total: 500, refundOwedMinor: 500_00 }) as any,
      deps,
    );

    const said = (deps.logger.error as jest.Mock).mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(said).toContain("the refund_committed event could not be appended");
    // The clause that says what the failure did to the write, not only which write failed: the prefix
    // above is satisfied by any sentence that starts the same way, and a case that pinned only the
    // prefix let "so the retry's write was abandoned" through - a sentence that says the opposite of
    // what this arm is supposed to establish. The cause is not asserted here and cannot be on this
    // path: the enclosing catch interpolates `${error}`, `Error.prototype.toString()` drops `cause`,
    // and the object never escapes the function.
    expect(said).toContain("so the retry's write was rolled back");
    expect(said).toContain("the log is down");
    expect(said).toContain("Retry of the refund for order");
    // And the arm did not report a manual hand-off it could not record: the retry stays pending,
    // and no event landed - read from the store the double writes into, because a call that threw
    // is still a call and `mock.calls` cannot tell an appended row from an attempted one.
    expect(result.state).toBe("pending");
    expect(committedEvents(events)).toHaveLength(0);
  });

  it("names the log write when the pending-request event could not be appended", async () => {
    // The provider accepted the refund and the row stays "pending"; the append is the last write in
    // that arm, so a throw from it reaches the enclosing catch, which reports the retry as failed
    // and writes a note saying the last attempt failed. Both sentences were written for a provider
    // answer, and on this path the provider said yes - so the failure is named where it happened and
    // the sentence says what it means for the money, not only which write failed.
    const { deps, events } = makeDeps({ appendThrows: true });
    (deps.processRefund as jest.Mock).mockResolvedValue({ refunded: false, pending: true, message: "accepted" });
    const result = await settlePendingRefund(
      cashOrder({
        id: "order-pending-log-down",
        paymentMethod: "Card",
        paymentIntentId: "pi_pending",
        updatedAt: new Date(Date.now() - 20 * 60 * 1000),
      }) as any,
      deps,
    );

    const said = (deps.logger.error as jest.Mock).mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(said).toContain("the refund_committed event for the pending request could not be appended");
    expect(said).toContain("the refund itself was accepted");
    expect(said).toContain("the log is down");
    expect(said).toContain("Retry of the refund for order");
    // The money did move, so the pass does not claim a manual hand-off and does not claim nothing
    // happened: the row stays pending for the next sweep, and no event landed.
    expect(result.state).toBe("pending");
    expect(committedEvents(events)).toHaveLength(0);
    // And the note a person reads does not deny, in its first clause, what its second says: the
    // provider accepted this refund, so the note names the recording as what failed.
    const noteWrite = (deps.prisma.orders.updateMany as jest.Mock).mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => typeof args?.data?.refundNote === "string");
    expect(noteWrite?.data?.refundNote).toContain("The refund was accepted, but recording it failed:");
    expect(noteWrite?.data?.refundNote).not.toContain("The last refund attempt failed:");
  });

  it("appends nothing on the card path of the nothing-to-refund arm", async () => {
    // A card row keeps its status and carries no figure: the provider's answer does not establish
    // that the buyer was charged, so nothing is recorded as refunded - and nothing is appended.
    const { deps, events, prisma } = makeDeps();
    const result = await settlePendingRefund(
      cashOrder({ id: "order-card", paymentMethod: "Card", paymentIntentId: "pi_1", updatedAt: new Date(Date.now() - 20 * 60 * 1000) }) as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const armWrite = prisma.orders.updateMany.mock.calls.map((c: any[]) => c[0]).find((w: any) => w?.data?.refundStatus === "manual");
    expect(armWrite?.data?.refundedMinor).toBeUndefined();
    expect(committedEvents(events)).toHaveLength(0);
  });
});
