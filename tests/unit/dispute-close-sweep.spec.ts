// The sweep that completes a close whose process died between the claim and the order writes.
//
// The window is row 1523's: the claim commits the decision on the dispute row, then the order
// writes run. The handler's catch and Stripe's retry both need the process to survive; a crash
// runs neither, and the row stays decided over orders nobody touched. The sweep finishes the
// writes, and it finishes them by calling the handler's own function rather than a second copy
// of them, which is what these cases hold it to.
// The modules under test import the client and the cache at load time, and neither is what
// these cases are about: every one of them injects the store it drives.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { chargeback_disputes: { findMany: jest.fn(), updateMany: jest.fn() }, orders: { findMany: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { hget: jest.fn(), hset: jest.fn(), hgetall: jest.fn(), hdel: jest.fn() },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  syncSellerLedgerQuietly: jest.fn(),
}));

import { syncSellerLedgerQuietly } from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  completeDecidedDisputeWrites,
  DISPUTE_SWEEP_GRACE_MS,
  DISPUTE_SWEEP_QUEUE_KIND,
  disputeSweepEventId,
} from "../../apps/order-service/src/utils/chargeback-close-sweep";

type DisputeRow = {
  orderId: string;
  disputeId: string;
  paymentIntentId: string | null;
  state: string;
  providerAmountMinor: number | null;
  decidedAt: Date;
  /** Absent on a row written before the column existed, which is not the same as null. */
  ordersWrittenAt?: Date | null;
};

const crashRow = (over: Partial<DisputeRow> = {}): DisputeRow => ({
  orderId: "o1",
  disputeId: "dp_1",
  paymentIntentId: "pi_1",
  state: "lost",
  providerAmountMinor: 25000,
  decidedAt: new Date(Date.now() - DISPUTE_SWEEP_GRACE_MS - 60_000),
  ordersWrittenAt: null,
  ...over,
});

const order = (over: Record<string, any> = {}) => ({
  id: "o1",
  paymentIntentId: "pi_1",
  isDeleted: false,
  refundStatus: null,
  shop: { sellerId: "seller-1" },
  ...over,
});

/**
 * The store the sweep and the handler's writes run against.
 *
 * The filters are modelled, not ignored: whether a row is picked up at all is the question
 * these cases answer, and a double that matched everything would answer it "yes" for a row
 * written before the column existed.
 */
const makeDb = (options: {
  disputes?: DisputeRow[];
  orders?: Array<Record<string, any>>;
  readError?: Error;
  countError?: Error;
}) => {
  const disputes = options.disputes ?? [];
  const orders = options.orders ?? [order()];
  const orderWrites: Array<Record<string, any>> = [];
  const markerWrites: Array<Record<string, any>> = [];
  const upserts: Array<Record<string, any>> = [];

  const db = {
    chargeback_disputes: {
      findMany: jest.fn(async ({ where, take }: any) => {
        if (options.readError) throw options.readError;
        const states: string[] = where.state?.in ?? [];
        const cutoff: Date | undefined = where.decidedAt?.lt;
        return disputes
          .filter((row) => states.includes(row.state))
          // Exactly null: a row with the field absent is history, not a crash.
          .filter((row) => row.ordersWrittenAt === null)
          .filter((row) => (cutoff ? row.decidedAt < cutoff : true))
          .slice(0, take ?? undefined)
          .map((row) => ({
            orderId: row.orderId,
            disputeId: row.disputeId,
            paymentIntentId: row.paymentIntentId,
            state: row.state,
            providerAmountMinor: row.providerAmountMinor,
          }));
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        markerWrites.push({ where, data });
        const ids: string[] = where.orderId?.in ?? [];
        let count = 0;
        for (const row of disputes) {
          if (row.disputeId !== where.disputeId) continue;
          if (!ids.includes(row.orderId)) continue;
          if (row.state !== where.state) continue;
          if (row.ordersWrittenAt !== null) continue;
          row.ordersWrittenAt = data.ordersWrittenAt;
          count += 1;
        }
        return { count };
      }),
      // Modelled the same way as the read, including the one filter the read cannot make:
      // isSet false is a document that never carried the field, which a null filter misses.
      count: jest.fn(async ({ where }: any) => {
        if (options.countError) throw options.countError;
        const states: string[] = where.state?.in ?? [];
        const isSet = where.ordersWrittenAt?.isSet;
        const gte: Date | undefined = where.decidedAt?.gte;
        return disputes
          .filter((row) => states.includes(row.state))
          .filter((row) => (isSet === false ? !("ordersWrittenAt" in row) : row.ordersWrittenAt === null))
          .filter((row) => (gte ? row.decidedAt >= gte : true)).length;
      }),
      upsert: jest.fn(async (args: any) => {
        upserts.push(args);
        return args.create;
      }),
    },
    orders: {
      findMany: jest.fn(async ({ where }: any) =>
        orders.filter((row) => row.paymentIntentId === where.paymentIntentId && row.isDeleted !== true),
      ),
      updateMany: jest.fn(async (args: any) => {
        orderWrites.push(args);
        return { count: orders.length };
      }),
    },
  };
  return { db, disputes, orders, orderWrites, markerWrites, upserts };
};

/** The run's own line, captured instead of printed: what a quiet run says is a case below. */
const silent = { info: jest.fn(), error: jest.fn() };
const saidLine = () => String((silent.info as jest.Mock).mock.calls.at(-1)?.[0] ?? "");

beforeEach(() => {
  jest.clearAllMocks();
});

it("completes the writes a crash left undone, on the row's own decision", async () => {
  const { db, disputes, orderWrites, markerWrites } = makeDb({ disputes: [crashRow()] });

  const result = await completeDecidedDisputeWrites({ db, log: silent, now: new Date() });

  expect(result.problem).toBeNull();
  expect(result.completed).toEqual([{ orderId: "o1", disputeId: "dp_1", blocked: 1 }]);
  expect(result.queued).toEqual([]);

  // The handler's own two order writes ran: the loss stamp, then the refund state.
  expect(orderWrites).toHaveLength(2);
  expect(orderWrites[0].data).toEqual(
    expect.objectContaining({ chargebackDisputeId: "dp_1", chargebackLostMinor: null }),
  );
  expect(orderWrites[0].data.needsReconciliationAt).toBeInstanceOf(Date);
  expect(orderWrites[1].data).toEqual(
    expect.objectContaining({ refundStatus: "disputed", updatedAt: expect.any(Date) }),
  );
  // And the wallet sync, which is the third thing a close does.
  expect(syncSellerLedgerQuietly).toHaveBeenCalledWith("o1", expect.anything());
  // The row stops saying the writes have not landed.
  expect(disputes[0].ordersWrittenAt).toBeInstanceOf(Date);
  expect(markerWrites[0].where).toEqual({
    disputeId: "dp_1",
    orderId: { in: ["o1"] },
    state: "lost",
    ordersWrittenAt: null,
  });
});

it("does not write the dispute row again: the decision is already on it", async () => {
  const { db, upserts } = makeDb({ disputes: [crashRow()] });

  await completeDecidedDisputeWrites({ db, log: silent });

  // Writing the row here would put the decision back after the writes it decided, which is
  // the shape row 1523 removed. The sweep only finishes what the row already says.
  expect(upserts).toEqual([]);
});

it("leaves a row alone while its own request could still be running", async () => {
  const fresh = crashRow({ decidedAt: new Date() });
  const { db, orderWrites } = makeDb({ disputes: [fresh] });

  const result = await completeDecidedDisputeWrites({ db, log: silent });

  expect(result.completed).toEqual([]);
  expect(orderWrites).toEqual([]);
  expect(fresh.ordersWrittenAt).toBeNull();
  // And it is counted, so a run held back by the window does not read as a run with nothing
  // to do: "in grace 1" is a request that may still be running.
  expect(result.inGrace).toBe(1);
  expect(saidLine()).toContain("in grace 1");
});

it("does not touch a row written before the column existed", async () => {
  // The marker is absent, not null: that is every decided row from before this deploy, and
  // sweeping one would re-run a close whose writes landed months ago.
  const legacy = crashRow();
  delete legacy.ordersWrittenAt;
  const { db, orderWrites, markerWrites } = makeDb({ disputes: [legacy] });

  const result = await completeDecidedDisputeWrites({ db, log: silent });

  expect(result.completed).toEqual([]);
  expect(orderWrites).toEqual([]);
  expect(markerWrites).toEqual([]);
  expect("ordersWrittenAt" in legacy).toBe(false);
  // Counted, not silently absent: the reader learns there are decided rows the sweep skips on
  // purpose, which is the difference between history and a blind zero.
  expect(result.legacy).toBe(1);
  expect(result.inGrace).toBe(0);
  expect(saidLine()).toContain("legacy 1");
});

it("queues that one row and leaves it unmarked when its writes fail", async () => {
  const queued: any[] = [];
  const settled: string[] = [];
  const { db, disputes } = makeDb({
    disputes: [crashRow(), crashRow({ orderId: "o2", disputeId: "dp_2" })],
  });
  const writes = jest.fn(async (input: any) => {
    if (input.disputeId === "dp_1") throw new Error("WriteConflict");
    return { blocked: 1, synced: [] };
  });

  const result = await completeDecidedDisputeWrites({
    db,
    log: silent,
    writes,
    queue: (async (record: any) => {
      queued.push(record);
      return record;
    }) as any,
    settle: (async (eventId: string) => {
      settled.push(eventId);
    }) as any,
  });

  // Only the row that failed: the other payment's close was completed, and completing it is
  // not something anyone has to read.
  expect(result.completed).toEqual([{ orderId: "o2", disputeId: "dp_2", blocked: 1 }]);
  expect(result.queued).toEqual([
    { orderId: "o1", disputeId: "dp_1", reason: "lost writes failed (WriteConflict)" },
  ]);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toEqual(
    expect.objectContaining({
      eventId: disputeSweepEventId({ disputeId: "dp_1", orderId: "o1" }),
      intentId: "pi_1",
      kind: DISPUTE_SWEEP_QUEUE_KIND,
      orderIds: ["o1"],
    }),
  );
  // Left null on purpose: the next run tries again, and the queue entry is the notice.
  expect(disputes[0].ordersWrittenAt).toBeNull();
  expect(disputes[1].ordersWrittenAt).toBeInstanceOf(Date);
  expect(settled).toEqual([disputeSweepEventId({ disputeId: "dp_2", orderId: "o2" })]);
});

it("completes a row once when it runs twice", async () => {
  const { db, disputes, orderWrites } = makeDb({ disputes: [crashRow()] });

  const first = await completeDecidedDisputeWrites({ db, log: silent });
  const second = await completeDecidedDisputeWrites({ db, log: silent });

  expect(first.completed).toHaveLength(1);
  // The marker is what makes the second run find nothing, so the money is not moved twice.
  expect(second.completed).toEqual([]);
  expect(orderWrites).toHaveLength(2);
  expect(syncSellerLedgerQuietly).toHaveBeenCalledTimes(1);
  expect(disputes[0].ordersWrittenAt).toBeInstanceOf(Date);
});

it("queues a decided row that carries no payment, because nothing can complete it", async () => {
  const queued: any[] = [];
  const { db, orderWrites } = makeDb({ disputes: [crashRow({ paymentIntentId: null })] });

  const result = await completeDecidedDisputeWrites({
    db,
    log: silent,
    queue: (async (record: any) => {
      queued.push(record);
      return record;
    }) as any,
    settle: (async () => {}) as any,
  });

  expect(result.completed).toEqual([]);
  expect(result.queued).toEqual([
    { orderId: "o1", disputeId: "dp_1", reason: "no_payment_intent" },
  ]);
  expect(orderWrites).toEqual([]);
  expect(queued[0]).toEqual(expect.objectContaining({ intentId: null, kind: DISPUTE_SWEEP_QUEUE_KIND }));
});

it("reports a problem when it cannot read the rows at all", async () => {
  const { db } = makeDb({ readError: new Error("connection lost") });

  const result = await completeDecidedDisputeWrites({ db, log: silent });

  // A run that could not look is not a run that found nothing.
  expect(result.problem).toBe("the decided rows could not be read (connection lost)");
  expect(result.completed).toEqual([]);
  expect(result.queued).toEqual([]);
});

it("tells a quiet run from a run that could not count, in the line it leaves", async () => {
  // A sweep that completed nothing and a sweep that could not see the rows are the same zero
  // in a log that prints only a count. These two runs differ in one thing - the counts could be
  // read - and the line has to say so.
  const quiet = makeDb({ disputes: [] });
  const quietRun = await completeDecidedDisputeWrites({ db: quiet.db, log: silent });
  expect(quietRun.completed).toEqual([]);
  expect(quietRun.inGrace).toBe(0);
  expect(quietRun.legacy).toBe(0);
  expect(quietRun.more).toBe(false);
  const quietLine = saidLine();
  expect(quietLine).toContain("completed 0");
  expect(quietLine).toContain("in grace 0");
  expect(quietLine).toContain("legacy 0");
  expect(quietLine).not.toContain("unknown");

  // The same run with the counts unreadable: the work still happens, and the line refuses to
  // claim zero.
  const blind = makeDb({ disputes: [], countError: new Error("count timed out") });
  const blindRun = await completeDecidedDisputeWrites({ db: blind.db, log: silent });
  expect(blindRun.problem).toBeNull();
  expect(blindRun.inGrace).toBeNull();
  expect(blindRun.legacy).toBeNull();
  expect(silent.error).toHaveBeenCalledWith(
    expect.stringContaining("could not be counted (count timed out)"),
  );
  const blindLine = saidLine();
  expect(blindLine).toContain("in grace unknown");
  expect(blindLine).toContain("legacy unknown");
  expect(blindLine).not.toContain("in grace 0");
});

it("says when the batch was full, so a count is not read as the whole backlog", async () => {
  // Twenty-five rows is the pass. A run that stopped at the limit completed twenty-five of
  // however many there are, and the line has to admit it stopped rather than leave the reader
  // to assume the backlog is empty.
  const many = Array.from({ length: 30 }, (_, index) =>
    crashRow({ orderId: `o${index}`, disputeId: `dp_${index}`, paymentIntentId: `pi_${index}` }),
  );
  const { db } = makeDb({
    disputes: many,
    orders: many.map((row) => order({ id: row.orderId, paymentIntentId: row.paymentIntentId })),
  });

  const result = await completeDecidedDisputeWrites({ db, log: silent, limit: 5 });

  expect(result.completed).toHaveLength(5);
  expect(result.more).toBe(true);
  expect(saidLine()).toContain("completed 5");
  expect(saidLine()).toContain("batch full");
});
