// A cancelled order whose refund is still "pending" used to be confirmed once
import {
  HAND_REFUND_OWED_SENTENCE,
  refundedCardSentence,
  refundedSettledSentence,
  refundedSettledTitle,
} from "../../packages/utils/refund-copy";
import { refundLine } from "../../apps/user-ui/src/shared/refund-status";

import { transactionView } from "../helpers/interactive-transaction-fixture";
// and then left: the buyer was told it "will be settled shortly" while nothing
// retried. These tests pin the settle step: retry only when the provider
// definitely has no refund, never when the state is unknown, and tell the buyer
// the truth at each state.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

// The sweep records its run; that write is not what these tests are about.
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn().mockResolvedValue(undefined),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387),
  // so a mock of this module has to carry these two or every registered job
  // throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

// One shared object, so a test can read what the job's own module-level logger
// said: the two alert helpers log through it, not through injected deps.
const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockJobLogger,
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import prismaMock from "@packages/libs/prisma";
import {
  REFUND_JOB_ALERT_TITLE,
  alertRefundJobFailure,
  settlePendingRefund,
} from "../../apps/order-service/src/jobs/order-lifecycle.job";
import {
  PROVIDER_REFUSED_REFUND_NOTE,
  UNVERIFIED_REFUND_ESCALATED_NOTE,
  UNVERIFIED_REFUND_NOTE,
  refundVerifyPatienceMs,
} from "../../apps/order-service/src/utils/settle-pending-refund";
import { noCaseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";
import { chargebackLossAbsentWhere } from "@packages/utils/reconciliation-chargeback";
import { unset } from "@packages/libs/mongo/unset";
import cron from "node-cron";




// The sweep is registered through scheduleJob, which hands the handler to
// node-cron; the mock keeps the registration, so the job is run the way the cron
// runs it rather than through a copy of its body. Captured here, at module load,
// because the beforeEach below clears the mock's calls.
const refundSweep: () => Promise<any> = (() => {
  const call = (cron.schedule as unknown as jest.Mock).mock.calls.find(
    ([, , options]: any[]) => options?.name === "order-reconcile-refunds",
  );
  if (!call) throw new Error("no job registered as order-reconcile-refunds");
  return call[1];
})();

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// The order was cancelled 20 minutes ago: past the 15 minute wait, well before
// the 24 hour manual cutoff.
const cancelledAt = new Date(Date.now() - 20 * MINUTE);

const makeOrder = (overrides: any = {}) => ({
  id: "order-1",
  // The number the buyer's refund sentence names the order by. A row without one prints the
  // six-character fragment instead, which is the fallback for a database before the backfill -
  // not what a seeded row should be asserting against.
  orderNumber: "ORD-1042",
  userId: "user-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  total: 100,
  updatedAt: cancelledAt,
  refundAttempts: null,
  refundLastAttemptAt: null,
  stateVersion: 7,
  // A row that can actually exist: the cancel path committed the whole total as
  // a reservation, and recorded what a person still has to send. A fixture
  // without refundedMinor made the old subtraction look right.
  refundedMinor: 100_00,
  refundOwedMinor: 100_00,
  ...overrides,
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  // The status write and the reversal are one commit now, so this client must be able to
  // open a transaction. The writer's own arithmetic is proved against a real database
  // (tests/integration/seller-wallet-ledger.spec.ts); this file is about the states.
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  releaseDelayDaysForShop: jest.fn(async () => 7),
  ORDER_LEDGER_SELECT: {},
}));

const makeDeps = (overrides: any = {}) => {
  // The row carries 2, so the version write lands on 3 - the number the writer compares a reply
  // against. Its own store, because each case builds its own client.
  const rowVersions = new Map<string, number>();
  const moveVersion = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (rowVersions.get(String(orderId)) ?? 2) + 1;
    rowVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  const prisma: any = {
    orders: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // The event writer reads the sequence it is about to write under.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 2 }),
    },
    // The unverified transition appends an event in the same transaction as its
    // column write, so the double has to carry the log - otherwise this file is
    // asserting against a fake that could not run the real path.
    $runCommandRaw: jest.fn(async (command: any) => moveVersion(command)),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  // One commit for the status and the reversal: the transaction hands the same tables
  // back, so what the callback writes is what these assertions read.
  prisma.$transaction = jest.fn(async (fn: any) => fn(transactionView(prisma)));
  return {
    prisma,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    ...overrides,
  };
};

const titles = (deps: any) =>
  deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.title);

const messages = (deps: any) =>
  deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.message);


// The census above is every write that names a status, and since this cut that includes the attempt
// claim: it names `pending` on the row it enters. A case about a decision wants the write that
// decides, so it asks for the entries that carry no attempt counter - the claim is the only one that
// does. The claim's own landing, and the row leaving the population because of it, is driven in
// recon-owed-and-unread-settles.spec.ts rather than asserted here by shape.
const decisionWrites = (deps: any) =>
  statusWrites(deps).filter((write: any) => !("refundAttempts" in (write.data || {})));

const statusWrites = (deps: any) =>
  deps.prisma.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((arg: any) => arg.data?.refundStatus);

describe("settlePendingRefund", () => {
  it("tells the buyer when a refund confirmed at the provider clears", async () => {
    // The buyer was told we would say when it clears; the reconciled branch
    // used to write the status and say nothing.
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("issued"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }) });
    const result = await settlePendingRefund(makeOrder(), deps);
    expect(result.state).toBe("refunded");
    expect(titles(deps)).toEqual([refundedSettledTitle()]);
  });

  it("clears the reservation and the note on the reconciled branch too", async () => {
    // The other settled write in this job. Both branches close the row the same
    // way, so neither may leave the claim's sentence behind.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    await settlePendingRefund(makeOrder(), deps);
    expect(decisionWrites(deps)).toEqual([
      {
        where: {
          id: "order-1",
          AND: [
            {
              OR: [
                { refundStatus: { in: ["pending", "unverified"] } },
                { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] },
              ],
            },
            // The column this write overwrites, pinned to the figure the pass read, so a raise
            // landing in the window makes the write miss rather than being erased by an absolute
            // figure priced from the stale load.
            { refundedMinor: 100_00 },
          ],
          // The marker as the transaction read it: the movement this write appends names the figure
          // it lands on, so a marker that moved in between makes the write miss rather than leaving
          // an entry naming a figure the row has left.
          OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
        },
        data: {
          refundStatus: "refunded",
          refundedMinor: 100_00,
          refundOwedMinor: null,
          // The marker is the money that moved, and the base is 0 because the cap it
          // was written beside is cleared in this same write: a null base reads to
          // caseHandRefundPrice as a row from before the column existed, and prices the
          // settled 100.00 as still owed.
          refundSettledBaseMinor: 0,
          refundSettledMinor: 100_00,
          refundSettledAt: expect.any(Date),
          refundNote: null,
          // The identity the marker records beside the figure: the order and what it settled, since
          // the provider named no refund on this answer. The payment is null because this write is
          // handed the order id and the refund ids rather than the row, so it has no payment to
          // record beside an id-less entry - and a release of such an entry refuses rather than
          // guessing, which is the quiet direction.
          refundSettledMovements: {
            push: [{ refundId: null, amountMinor: 10000, landedMinor: 10000, paymentIntentId: "pi_1" }],
          },
        },
      },
    ]);
  });

  it("records the refund ids the provider named, and refuses an id already counted or failed", async () => {
    // Every other case in this file answers the provider with an empty id list, so the claim
    // was `{}` and the id path had no coverage at all - the caller the whole feature exists for
    // was exercised only where it did nothing. This is that path with the ids the provider
    // names, and the refusal beside it.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: ["re_1"] }),
    });
    await settlePendingRefund(makeOrder(), deps);

    const [write] = statusWrites(deps);
    expect(write.data.refundSettledIds).toEqual({ push: ["re_1"] });
    // The ids ride the data, and the where carries no list condition: the refusal is decided in
    // code, from the row the write's own transaction reads, because Prisma's "does not contain"
    // filter excludes a document whose list field is absent - which is what an omitted String[]
    // is, on most rows.
    const where = JSON.stringify(write.where);
    expect(where).not.toContain("refundSettledIds");
    expect(where).not.toContain("refundFailedIds");
  });

  it("writes nothing for a refund the row already reported failed", async () => {
    // The in-code claim, driven rather than described. The row carries the provider's id in
    // refundFailedIds, which is the tombstone a failed refund leaves; the provider then reports
    // that same refund as paid. Counting it would put money on the order that the provider says
    // never arrived, and the marker would carry it for good.
    //
    // It cannot be a where clause: Prisma leaves an omitted String[] absent in the document and
    // its "does not contain" filter excludes an absent field, which is most rows - so the
    // refusal is decided from the row the transaction re-reads. This case is what makes that
    // decision reachable; a double can hold a failed id, an absent field it cannot.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: ["re_failed"] }),
    });
    // The refusal is decided inside the write's transaction, from the row it re-reads there -
    // so the double has to answer that read with the tombstone.
    deps.prisma.orders.findUnique.mockResolvedValue({
      stateVersion: 2,
      refundSettledIds: [],
      refundFailedIds: ["re_failed"],
    });
    await settlePendingRefund(makeOrder({ refundFailedIds: ["re_failed"] }), deps);

    expect(statusWrites(deps)).toHaveLength(0);
  });

  it("refuses an id that failed between the load and the write", async () => {
    // The interleaving window, and the reason the refusal lives inside the write's transaction
    // rather than in the row the sweep loaded. The failure arm writes the marker and the
    // tombstone and deliberately leaves refundStatus alone, so the status compare-and-set
    // cannot see it: a failure that lands in this gap would otherwise let this write raise the
    // very refund the provider just failed, and the marker would carry it for good.
    //
    // The double is the point: the loaded row carries nothing, and the row the transaction
    // re-reads carries the tombstone. Only a refusal decided from the second read catches it.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: ["re_raced"] }),
    });
    deps.prisma.orders.findUnique.mockResolvedValue({
      stateVersion: 2,
      refundSettledIds: [],
      refundFailedIds: ["re_raced"],
    });
    await settlePendingRefund(makeOrder({ refundFailedIds: [] }), deps);

    expect(statusWrites(deps)).toHaveLength(0);
  });

  it("names the movement when the provider names no refund", async () => {
    // No ids is no longer no claim: the marker records what it counted even when the provider named
    // nothing, keyed on the order and the figure it settled - the grain that cannot repeat. Without
    // it the list stays a partial account and a reader cannot tell whether the money was counted.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    await settlePendingRefund(makeOrder(), deps);

    const [write] = statusWrites(deps);
    expect(write.data.refundSettledMovements).toEqual({
      push: [{ refundId: null, amountMinor: 10000, landedMinor: 10000, paymentIntentId: "pi_1" }],
    });
    expect(JSON.stringify(write.where)).not.toContain("NOT");
  });

  it("appends no second movement when a replay finds the figure already counted", async () => {
    // The marker already stands at the total and the account already carries the movement. There is
    // nothing to count, so nothing is appended: a second entry for the same money would let a later
    // failure take it off twice. (The duplicate protection is the figure, not a name - the name a
    // movement counted under no longer has to be unique for this write to be safe.)
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    deps.prisma.orders.findUnique.mockResolvedValue({
      stateVersion: 2,
      refundSettledMinor: 100_00,
      refundSettledIds: [],
      refundSettledMovements: [{ refundId: null, amountMinor: 100_00, landedMinor: 100_00 }],
    });
    const result = await settlePendingRefund(makeOrder({ refundSettledMinor: 100_00 }), deps);

    // Nothing moved, so the write states the figure it found and appends no entry. The status still
    // closes the row, which is the write that was lost.
    const writes = statusWrites(deps);
    expect(writes).toHaveLength(1);
    expect(writes[0].data.refundSettledMovements).toBeUndefined();
    expect(result.state).toBe("refunded");
    expect(titles(deps)).toEqual([refundedSettledTitle()]);
  });

  it("does not answer refunded when the write that records the refund did not land", async () => {
    // Another writer moved the row off "pending" between the read and the write. The provider did
    // confirm the refund, but this run recorded nothing - so the answer must not be "refunded",
    // which is the sentence the independent reviewer refused this cut for.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });

    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(titles(deps)).toEqual([]);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("the write that records it did not land"),
    );
  });

  it("records a second part of the same size, because the key is the figure it lands on", async () => {
    // The independent reviewer's repro: 200.00 order, the first 100.00 settled and counted, the
    // second 100.00 owed. Keyed on the increment, the second half carries the same figure as the
    // first and reads as a duplicate - the status is never written and the money is uncounted.
    // The key is the figure the write leaves, so the two halves are two keys.
    const row: any = {
      refundSettledMinor: 100_00,
      refundSettledIds: [],
      refundSettledMovements: [{ refundId: null, amountMinor: 100_00, landedMinor: 100_00 }],
      refundFailedIds: [],
    };
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    // A row, not a queue of answers: the marker has to land where the write leaves it, or this is
    // an assertion about a mock.
    deps.prisma.orders.findUnique.mockImplementation(async () => ({ stateVersion: 2, ...row }));
    deps.prisma.orders.updateMany.mockImplementation(async ({ data }: any) => {
      if (data?.refundSettledMinor?.increment) row.refundSettledMinor += data.refundSettledMinor.increment;
      if (data?.refundSettledMovements?.push) row.refundSettledMovements = [...row.refundSettledMovements, ...data.refundSettledMovements.push];
      return { count: 1 };
    });

    const result = await settlePendingRefund(makeOrder({ total: 200, refundSettledMinor: 100_00 }), deps);

    expect(result.state).toBe("refunded");
    expect(statusWrites(deps)).toHaveLength(1);
    expect(row.refundSettledMinor).toBe(200_00);
    // Two movements, each with its own amount and the figure it landed on: the second half is a
    // movement of the same size, not a repeat of the first.
    // The first entry is the row's own, written before the field existed; the second is the one
    // this write pushes, and it names the payment it was counted against - null here, because this
    // helper is handed the order id and the ids rather than the row.
    expect(row.refundSettledMovements).toEqual([
      { refundId: null, amountMinor: 100_00, landedMinor: 100_00 },
      { refundId: null, amountMinor: 100_00, landedMinor: 200_00, paymentIntentId: "pi_1" },
    ]);
  });

  it("completes the status write on a retry that moves nothing, rather than skipping it", async () => {
    // The crash case: the marker write landed and the status write did not. The retry moves no
    // figure, so it carries no identity and nothing can read it as a duplicate - the write that
    // was lost goes through, and the row stops being pending.
    const row: any = {
      refundSettledMinor: 100_00,
      refundSettledIds: [],
      refundSettledMovements: [{ refundId: null, amountMinor: 100_00, landedMinor: 100_00 }],
      refundFailedIds: [],
    };
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });
    deps.prisma.orders.findUnique.mockImplementation(async () => ({ stateVersion: 2, ...row }));
    deps.prisma.orders.updateMany.mockImplementation(async ({ data }: any) => {
      if (data?.refundSettledMovements?.push) row.refundSettledMovements = [...row.refundSettledMovements, ...data.refundSettledMovements.push];
      return { count: 1 };
    });

    const result = await settlePendingRefund(makeOrder({ refundSettledMinor: 100_00 }), deps);

    expect(result.state).toBe("refunded");
    expect(statusWrites(deps)).toHaveLength(1);
    expect(row.refundSettledMovements).toEqual([{ refundId: null, amountMinor: 100_00, landedMinor: 100_00 }]);
    expect(row.refundSettledMinor).toBe(100_00);
  });

  it("asks the provider for what the row still owes, not for the order's whole total", async () => {
    // The row the verifier drove on the live stack: total 300.00, a recorded cap of 50.00,
    // nothing settled and nothing at the provider, so the queue has a row to send. The send
    // was priced by `total` and asked for 300.00 - the buyer paid five times what the order
    // owed back, and the seller carried it. A plain cancel writes the cap as the whole total,
    // which is why every other case here agreed with the wrong figure.
    const deps = makeDeps();
    const order = makeOrder({
      total: 300,
      refundedMinor: 0,
      refundOwedMinor: 5000,
      refundSettledMinor: 0,
      refundSettledBaseMinor: 0,
    });

    await settlePendingRefund(order, deps);

    expect(deps.processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 300 }),
      expect.objectContaining({ amountMinor: 5000 }),
    );
  });

  it("asks the provider for the commitment bounded by the order's total, not the unbounded excess", async () => {
    // The row the hand settle priced at 100.00 before the bound: 350.00 committed against a 300.00
    // order with 250.00 settled. Nobody is watching this call - the sweep sends it - so the bound is
    // what stops the machine asking a provider for money the order never took.
    const deps = makeDeps();
    const order = makeOrder({
      total: 300,
      refundedMinor: 35_000,
      refundOwedMinor: 0,
      refundSettledMinor: 25_000,
      refundSettledBaseMinor: 0,
    });

    await settlePendingRefund(order, deps);

    // The amount and the key together: the key's amount segment is the figure the body moves, and
    // on this row that is the order less what settled - 5000, not the 10000 the column alone prices.
    expect(deps.processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 300 }),
      expect.objectContaining({
        amountMinor: 5000,
        idempotencyKey: "pending-request:order-1:pi_1:5000:25000",
      }),
    );
  });

  it("prices a commitment at the order's total exactly as it always did", async () => {
    // The control at this call site: at the total the bound is the identity. 300.00 committed on a
    // 300.00 order with 100.00 settled still asks for the 200.00 that has not moved.
    const deps = makeDeps();
    const order = makeOrder({
      total: 300,
      refundedMinor: 30_000,
      refundOwedMinor: 0,
      refundSettledMinor: 10_000,
      refundSettledBaseMinor: 0,
    });

    await settlePendingRefund(order, deps);

    expect(deps.processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ total: 300 }),
      expect.objectContaining({
        amountMinor: 20000,
        idempotencyKey: "pending-request:order-1:pi_1:20000:10000",
      }),
    );
  });

  it("keys the send to the promise, settled figure and all", async () => {
    // The row the reviewer's mutation was built on: a cap recorded when the row was parked
    // (100.00), and 40.00 already settled. Nothing lowers the cap when money moves, so the two
    // promises on this row - before and after the 40.00 - differ only in the settled figure. A key
    // built from the cap alone sends the second promise under the first one's key, the provider
    // answers with the first refund, and the row records money that never left.
    const deps = makeDeps();
    const result = await settlePendingRefund(
      makeOrder({ refundOwedMinor: 100_00, refundSettledMinor: 40_00 }),
      deps,
    );

    expect(result.state).toBe("refunded");
    // The key and the body together: the key's amount segment must be the figure the body moves, and
    // on this row that is the cap less what has settled since the base - 6000, not the 10000 cap.
    // Asserting the key alone let the key describe an amount the send did not move, which is the
    // defect this cut exists for.
    expect(deps.processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: "order-1" }),
      expect.objectContaining({
        amountMinor: 6000,
        idempotencyKey: "pending-request:order-1:pi_1:6000:4000",
      }),
    );
  });

  it("does not repeat that notice when the order was already settled", async () => {
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("issued"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }) });
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });
    await settlePendingRefund(makeOrder(), deps);
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("retries the refund when the provider definitely has none, then tells the buyer", async () => {
    const deps = makeDeps();
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("refunded");
    // Two arguments, which is the shape the real send reads: the order, then its options.
    // Handed one object, every option below landed on the order and was read as nothing -
    // the send was priced by the total and asked the provider the question this sweep had
    // just asked (row 1472), and no case could see it because a double answers any shape.
    expect(deps.processRefund).toHaveBeenCalledWith(
      {
        id: "order-1",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1",
        total: 100,
      },
      {
        // The figure to send, named rather than left to the order's total. On this row the
        // two agree - the cap is the whole total - which is why the send could be wrong for
        // years without a case noticing; the case below is the row where they disagree.
        amountMinor: 100_00,
        // The promise this send belongs to, from the same pair the refund_committed event
        // discriminates on. A key naming only the order made a second promise on one order a
        // replay of the first at the provider.
        idempotencyKey: "pending-request:order-1:pi_1:10000:0",
        // This sweep asked refundAlreadyIssued itself and answered "not-issued" to
        // get here, so the send must not ask the provider the same question again
        // in the same pass (row 1472).
        providerChecked: true,
      },
    );
    // The reservation and the note the cancellation claim wrote go with the
    // refund: a settled row that keeps "still with the provider" is a sentence
    // about a wait that is over.
    expect(decisionWrites(deps)).toEqual([
      {
        where: {
          id: "order-1",
          AND: [
            {
              OR: [
                { refundStatus: { in: ["pending", "unverified"] } },
                { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] },
              ],
            },
            // The column this write overwrites, pinned to the figure the pass read, so a raise
            // landing in the window makes the write miss rather than being erased by an absolute
            // figure priced from the stale load.
            { refundedMinor: 100_00 },
          ],
          // The marker as the transaction read it: the movement this write appends names the figure
          // it lands on, so a marker that moved in between makes the write miss rather than leaving
          // an entry naming a figure the row has left.
          OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
        },
        data: {
          refundStatus: "refunded",
          refundedMinor: 100_00,
          refundOwedMinor: null,
          // The marker is the money that moved, and the base is 0 because the cap it
          // was written beside is cleared in this same write: a null base reads to
          // caseHandRefundPrice as a row from before the column existed, and prices the
          // settled 100.00 as still owed.
          refundSettledBaseMinor: 0,
          refundSettledMinor: 100_00,
          refundSettledAt: expect.any(Date),
          refundNote: null,
          // No refund id on this answer either, so the marker names the order and the figure it counted.
          refundSettledMovements: {
            push: [{ refundId: null, amountMinor: 10000, landedMinor: 10000, paymentIntentId: "pi_1" }],
          },
        },
      },
    ]);
    expect(titles(deps)).toEqual([refundedSettledTitle()]);
  });

  it("counts the attempt before calling the provider, so a crash does not retry every run", async () => {
    const deps = makeDeps();
    await settlePendingRefund(makeOrder(), deps);
    const claim = deps.prisma.orders.updateMany.mock.calls[0][0];
    expect(claim.data.refundAttempts).toBe(1);
    expect(claim.data.refundLastAttemptAt).toBeInstanceOf(Date);
  });

  it("does not claim an attempt on a row the bank already took back", async () => {
    // The mover guards itself rather than trusting each caller to have asked. The sweep's
    // where excludes a lost row and the manual CLI reads the same projection, but a guard at
    // the thing that reads the row is what stops the next caller being written without one,
    // and a refund sent on a payment the bank already reversed pays the buyer twice.
    const deps = makeDeps();
    // The store answers the claim the way it would: a lost row matches nothing.
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });
    const lost = makeOrder({ chargebackLostAt: new Date(), chargebackLostMinor: 100_00 });

    await settlePendingRefund(lost, deps);

    const claim = deps.prisma.orders.updateMany.mock.calls[0][0];
    expect(claim.where.AND).toEqual(expect.arrayContaining([chargebackLossAbsentWhere()]));
    // A claim that matched nothing writes nothing, so no refund is sent on the row.
    expect(deps.processRefund).not.toHaveBeenCalled();
    expect(decisionWrites(deps)).toEqual([]);
  });

  it("does not count an attempt or tell the buyer when the provider could not be read", async () => {
    // The outage is not a fact about the refund. Counting it as an attempt burns
    // the backoff the retries depend on, and telling the buyer "we are still
    // confirming" on a failed read is a claim about the provider that nobody
    // checked. The next sweep asks again, so nothing is decided here.
    //
    // What the read does do is write the transition, which is the state that says
    // "nobody could read this": an unverified row is asked on every pass, is not in
    // the queue a person works, and carries the clock the escalation runs on. The
    // write is one event and one column, and it tells nobody - the escalation
    // returns at once on a row that was not unverified when the pass read it, so the
    // pass that marks the row is silent and the next pass is the one that can speak.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }),
    });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(deps.processRefund).not.toHaveBeenCalled();
    // No claim, so no attempt counted: the one updateMany is the transition, and it
    // is pinned to a row still reading "pending".
    expect(deps.prisma.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(deps.prisma.orders.updateMany.mock.calls[0][0].where).toEqual({ id: "order-1", AND: [{ OR: [{ refundStatus: { in: ["pending"] } }, { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] }] }] });
    expect(deps.prisma.orders.updateMany.mock.calls[0][0].data).toMatchObject({ refundStatus: "unverified" });
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
    expect(deps.logger.warning).toHaveBeenCalledWith(expect.stringContaining("could not be read"));
  });

  it("still hands a day-old row to a person when the provider stays unreadable", async () => {
    // The retry is unbounded, but a refund nobody can confirm for a day is a
    // person's job whatever the reason - the queue row says the provider could
    // not be read, which is true and is not "no refund exists".
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }),
    });
    const result = await settlePendingRefund(
      makeOrder({ updatedAt: new Date(Date.now() - 25 * HOUR) }),
      deps,
    );

    expect(result.state).toBe("manual");
    expect(deps.processRefund).not.toHaveBeenCalled();
    expect(titles(deps)).toEqual([
      "Cancelled order refund needs manual settling",
      "We still owe you this refund",
    ]);
  });

  it("never issues a refund when the provider cannot say what is on the intent", async () => {
    // A hand refund from the Stripe dashboard, or another order's money: the
    // old code refunded the buyer a second time here.
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(deps.processRefund).not.toHaveBeenCalled();
    expect(decisionWrites(deps)).toEqual([]);
    expect(titles(deps)).toEqual(["We are still confirming your refund"]);
  });

  it("says nothing more on later runs when the state stays unknown", async () => {
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    const result = await settlePendingRefund(
      makeOrder({ refundAttempts: 1, refundLastAttemptAt: cancelledAt }),
      deps,
    );
    expect(result.state).toBe("pending");
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("waits out the backoff before the next attempt", async () => {
    const deps = makeDeps();
    const result = await settlePendingRefund(
      makeOrder({ refundAttempts: 1, refundLastAttemptAt: new Date(Date.now() - 5 * MINUTE) }),
      deps,
    );
    expect(result.state).toBe("pending");
    expect(deps.processRefund).not.toHaveBeenCalled();
  });

  it("tries again once the backoff has passed", async () => {
    const deps = makeDeps();
    const result = await settlePendingRefund(
      makeOrder({
        updatedAt: new Date(Date.now() - 2 * HOUR),
        refundAttempts: 1,
        refundLastAttemptAt: new Date(Date.now() - 31 * MINUTE),
      }),
      deps,
    );
    expect(result.state).toBe("refunded");
    expect(deps.processRefund).toHaveBeenCalledTimes(1);
  });

  // Row 4223. The sweep retried an `unverified` row every half hour and wrote nothing at all: on the
  // arm where the row is already unverified and the provider still cannot be read, the transition is
  // skipped by design and the escalation writes nothing until its band, so the pass left zero writes
  // and the queue read "last attempt not attempted yet". The stamp is the attempt, on the row the
  // guard protects and on no other state.
  //
  // Drive: remove either stamp and its own assertion fails; widen or drop either guard and the where
  // assertion fails, which is the assertion that carries the guard; add the counter and the "carries no
  // counter" assertion fails. The neighbouring-state drives record that neither a `pending` nor a
  // `manual` row reaches these arms at all - they are gating evidence, not guard evidence.
  it("stamps the attempt on the unverified row it cannot read, and on no other state", async () => {
    // A double that honours the where. The first version of this case answered on `data`, so it could
    // not tell the unverified row from any other row it was handed - the reviewer ran it against
    // `unverified`, `pending` and `manual` and it passed identically all three times.
    const drive = async (refundStatus: string) => {
      const deps = makeDeps({
        refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable"),
      });
      deps.prisma.orders.updateMany.mockImplementation(async (arg: any) =>
        (arg?.where?.refundStatus ?? null) === refundStatus ? { count: 1 } : { count: 0 },
      );
      const result = await settlePendingRefund(makeOrder({ refundStatus }), deps);
      const writes = deps.prisma.orders.updateMany.mock.calls.map((call: any[]) => call[0]);
      // Tolerant of the filter's shape on purpose: this is the "a stamp exists on this row" assertion,
      // and it must not be the one that reds when the guard is widened - that is the neighbour
      // assertion's job, one line below the positive case.
      const stamp = writes.find(
        (w: any) => w?.data?.refundLastAttemptAt && JSON.stringify(w?.where ?? {}).includes('"unverified"'),
      );
      return { result, writes, stamp };
    };

    const unverified = await drive("unverified");
    expect(unverified.result.state).toBe("pending");
    expect(unverified.stamp).toBeTruthy();
    // Nothing about the row moves but the stamp: no state, no note, no counter.
    expect(unverified.stamp.data.refundStatus).toBeUndefined();
    expect(unverified.stamp.data.refundNote).toBeUndefined();
    expect(unverified.stamp.data.refundAttempts).toBeUndefined();

    // The guard is the flag, exactly: not a broader filter that would let a row another writer owns
    // take this write, and not a narrower one that would drop the row this arm is about.
    expect(unverified.stamp.where).toEqual({ id: "order-1", refundStatus: "unverified" });

    // And the arm is not reached from a neighbouring state at all: a `pending` row takes the mark
    // above it and a `manual` row is refused before the send, so neither can pick this stamp up. This
    // records the gating rather than the guard's width - the guard is pinned one line up.
    for (const other of ["pending", "manual"]) {
      const neighbour = await drive(other);
      expect(neighbour.writes.some((w: any) => w?.data?.refundLastAttemptAt)).toBe(false);
    }
  });

  it("stamps the unverified row whose retry throws, on the arm the mark cannot reach", async () => {
    // The other population. `claimAttempt()` is skipped for a row that is already unverified, so this
    // row reaches the catch with its send thrown, and the mark's where is pinned to `pending` - it
    // cannot land here. Without the stamp this pass wrote nothing at all for the row the sweep asks
    // every fifteen minutes, which is the state row 4223 exists to end.
    const deps = makeDeps({ processRefund: jest.fn().mockRejectedValue(new Error("stripe down")) });
    deps.prisma.orders.updateMany.mockImplementation(async (arg: any) => {
      const status = arg?.where?.refundStatus;
      return status === "unverified" ? { count: 1 } : { count: 0 };
    });

    const result = await settlePendingRefund(makeOrder({ refundStatus: "unverified" }), deps);
    expect(result.state).toBe("pending");

    const writes = deps.prisma.orders.updateMany.mock.calls.map((call: any[]) => call[0]);
    const stamp = writes.find((w: any) => w?.data?.refundLastAttemptAt);
    expect(stamp?.where).toEqual({ id: "order-1", refundStatus: "unverified" });
    expect(stamp?.data?.refundStatus).toBeUndefined();
    expect(stamp?.data?.refundNote).toBeUndefined();
    expect(stamp?.data?.refundAttempts).toBeUndefined();

    // And the mark is not written for this row: its where is pinned to `pending`, so it cannot match an
    // unverified row - the stamp is the only thing that lands.
    const mark = writes.find((w: any) => w?.data?.refundStatus === "unverified");
    expect(mark).toBeDefined();
    expect(JSON.stringify(mark.where)).toContain("pending");
  });

  it("tells the buyer once when a retry fails, and marks the row unverified rather than pending", async () => {
    const deps = makeDeps({
      processRefund: jest.fn().mockRejectedValue(new Error("stripe down")),
    });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    // The row no longer keeps claiming that a retry is what it is waiting for: a call that never
    // came back is an unreadable answer, and the unverified clock is what escalates it to a person.
    // The buyer's notice is unchanged - it is sent on the first failed attempt either way.
    expect(decisionWrites(deps).map((write: any) => write.data.refundStatus)).toEqual(["unverified"]);
    expect(titles(deps)).toEqual(["We are still confirming your refund"]);

    // The next attempt failing again does not send a second notice.
    const later = makeDeps({ processRefund: jest.fn().mockRejectedValue(new Error("stripe down")) });
    await settlePendingRefund(
      makeOrder({
        updatedAt: new Date(Date.now() - 2 * HOUR),
        refundAttempts: 1,
        refundLastAttemptAt: new Date(Date.now() - 31 * MINUTE),
      }),
      later,
    );
    expect(later.processRefund).toHaveBeenCalledTimes(1);
    expect(later.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("hands the order to a person after a day, and tells both the admin and the buyer", async () => {
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    const result = await settlePendingRefund(
      makeOrder({ updatedAt: new Date(Date.now() - 25 * HOUR) }),
      deps,
    );

    expect(result.state).toBe("manual");
    // The buyer sentence this status selects. The row is unwatched rather than refused - the sweep
    // could not watch it, and nothing automatic was attempted - so the line may not claim an attempt
    // failed, which is the sentence this state used to select.
    const buyerLine = refundLine("manual");
    expect(buyerLine).toBe(HAND_REFUND_OWED_SENTENCE);
    expect(buyerLine).not.toMatch(/did not go through/i);
    expect(deps.processRefund).not.toHaveBeenCalled();
    // The queue row carries its reason: the write that says a person is needed
    // is the same write that says why.
    // The arm's own write, named by the status it lands: the same transaction now also carries the
    // `refund_committed` append's projection write, so a case that asserted the whole call list
    // would be asserting the append's shape as well as the arm's.
    // Subset-matched on the arm's own fields, with the array's length asserted beside it: the same
    // commit also writes the fold's projection, and a length that is not pinned would let a second
    // event appear in that commit without a case noticing.
    expect(decisionWrites(deps).filter((w: any) => w?.data?.refundStatus === "manual")).toHaveLength(1);
    expect(decisionWrites(deps).filter((w: any) => w?.data?.refundStatus === "manual")).toMatchObject([
      {
        // Keyed on "pending" alone, and that is the design: this write hands the row
        // to a person to settle by hand, and an unverified row is one nobody could
        // read. Accepting it here would turn "we could not ask" into "pay this by
        // hand" after a day, on money that may already be back. Unverified has its
        // own escalation and keeps being retried.
        // Keyed on "pending" alone. It was widened to the owed-and-unread row and narrowed back:
        // this arm's clock is `updatedAt`, which on that row was set by the cancellation rather than
        // by an attempt, so it handed a day-old row to a person with the provider never asked.
        // The figure the movement is measured from is pinned to what this pass read, so a writer
        // that raised `refundedMinor` in the window makes this write miss rather than overwrite it.
        where: { id: "order-1", AND: [{ refundStatus: "pending" }, { refundedMinor: 10000 }] },
        data: {
          refundStatus: "manual",
          refundedMinor: 100_00,
          // Read from the order, not recomputed: refundedMinor already holds the
          // whole total as a reservation, so subtracting it would write 0 and
          // the queue would read "nothing left to refund" on an order that owes
          // everything.
          refundOwedMinor: 100_00,
          // Priced by the sweep from the row, and recorded as such.
          refundOwedSource: "cap",
          // The marker this cap is measured from, written with it: nothing has gone
          // back on this order, so the whole cap is still owed (row 1300).
          refundSettledBaseMinor: 0,
          refundNote: "The refund could not be confirmed with the payment provider for more than a day, so a person has to settle it.",
        },
      },
    ]);
    expect(titles(deps)).toEqual([
      "Cancelled order refund needs manual settling",
      "We still owe you this refund",
    ]);
    expect(deps.prisma.notifications.create.mock.calls[0][0].data.receiverId).toBe("admin-1");
  });

  it("never tells the buyer a person is already on it, or that they will hear again", async () => {
    // A person is told about a manual refund; nobody has picked it up, and the
    // settle route does not write the buyer a notification, so the copy must not
    // claim either. This is the promise row 41 was written for.
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    await settlePendingRefund(makeOrder({ updatedAt: new Date(Date.now() - 25 * HOUR) }), deps);

    const buyer = deps.prisma.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.receiverId === "user-1");
    expect(buyer.title).toBe("We still owe you this refund");
    // What the buyer IS told, in full, so the copy cannot drift into something
    // else true-sounding while the banned phrases stay absent.
    expect(buyer.message).toBe(
      "Order ORD-1042 was cancelled. You will still be refunded; our team has been told and will review it. Our team pays these back by hand rather than through your payment method.",
    );
    expect(buyer.message).not.toMatch(/on it now|settling it by hand|you will be told|when it is done/i);
  });

  it("says the same thing whichever branch reaches the manual state", async () => {
    // Two branches can hand the order to a person: the day-long wait, and a
    // provider with nothing to refund. One copy, so they cannot drift again.
    const waited = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    await settlePendingRefund(makeOrder({ updatedAt: new Date(Date.now() - 25 * HOUR) }), waited);

    const nothingToRefund = makeDeps({
      processRefund: jest.fn().mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." }),
    });
    await settlePendingRefund(makeOrder({ paymentIntentId: null }), nothingToRefund);

    const buyerCopy = (deps: any) =>
      deps.prisma.notifications.create.mock.calls
        .map((call: any[]) => call[0].data)
        .find((data: any) => data.receiverId === "user-1");
    // The day-long wait still tells the buyer the refund is still owed: the order's own
    // state says the money has not gone back. A provider's nothing-to-refund answer is not
    // that statement - it does not establish that the buyer ever paid - so that branch
    // sends the buyer nothing at all rather than a promise it cannot keep or a denial it
    // cannot prove. Cash keeps its promise, because there the money was certainly taken.
    expect(buyerCopy(waited)).toBeDefined();
    expect(buyerCopy(nothingToRefund)).toBeUndefined();
  });

  it("says the refund came back, because this job settled it", async () => {
    // The order page and the notification say the same sentence, from the same module, chosen by
    // the same fact. This job only reaches the settled arm once the provider answered that the
    // refund paid out, so the completion claim is one the caller holds - and the processing
    // sentence would understate it on the one notice a buyer reads once and cannot check.
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("issued"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }) });
    await settlePendingRefund(makeOrder(), deps);

    const buyer = deps.prisma.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.receiverId === "user-1");
    expect(buyer.title).toBe(refundedSettledTitle());
    expect(buyer.message).toBe(`Order ORD-1042 was cancelled. ${refundedSettledSentence()}`);
    // The completion words, and not the processing sentence that belongs to the paths which
    // cannot see an end state: this job only gets here on a refund the provider paid out.
    expect(buyer.title).toMatch(/has gone back/i);
    expect(buyer.message).toMatch(/is complete/i);
    expect(buyer.message).not.toContain(refundedCardSentence());
    expect(buyer.message).not.toMatch(/on its way/i);
  });

  it("does not promise a mechanism it does not have while the refund is unconfirmed", async () => {
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("unattributable"), refundStateAtProvider: jest.fn().mockResolvedValue({ state: "unknown", refundIds: [] }) });
    await settlePendingRefund(makeOrder(), deps);

    const buyer = deps.prisma.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.receiverId === "user-1");
    expect(buyer.title).toBe("We are still confirming your refund");
    expect(buyer.message).toBe(
      "Order ORD-1042 was cancelled. We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
    // The two lies the old sentence told: that a provider had it, and that a day
    // bounded the escalation. Both are asserted absent so either can come back only
    // as a red test.
    expect(buyer.message).not.toMatch(/on its way|provider has it/i);
    expect(buyer.message).not.toContain("payment provider");
    expect(buyer.message).not.toContain("within a day");
  });

  it("does nothing twice when another runner already settled the order", async () => {
    const deps = makeDeps();
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });
    const result = await settlePendingRefund(makeOrder(), deps);
    expect(result.state).toBe("skipped");
    expect(deps.processRefund).not.toHaveBeenCalled();
  });

  it("notifies nobody when its own manual write did not land", async () => {
    // Another writer moved the order off "pending" between the read and this
    // write. The claim landed, so the branch runs, but the decision is not this
    // branch's: it must not tell an admin or the buyer that it made one.
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." }),
    });
    deps.prisma.orders.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const result = await settlePendingRefund(makeOrder({ paymentIntentId: null }), deps);

    expect(result.state).toBe("skipped");
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("keeps a pending answer pending, and calls it neither refunded nor manual", async () => {
    // Stripe accepted the refund and has not settled it. Recording "refunded"
    // says the money is back while it is still at Stripe; "manual" stops the job
    // watching a refund that is already on its way and tells the buyer a person
    // took over. Neither: the order stays pending for the next sweep.
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: true,
        message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
      }),
    });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(deps.processRefund).toHaveBeenCalledTimes(1);
    expect(decisionWrites(deps)).toEqual([]);
    expect(titles(deps)).toEqual([]);
  });

  it("marks an order with nothing to refund as manual, without promising the buyer money", async () => {
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        message: "No paymentIntentId on record — process refund manually in Stripe dashboard.",
      }),
    });
    const result = await settlePendingRefund(makeOrder({ paymentIntentId: null }), deps);

    expect(result.state).toBe("manual");
    // The row keeps its status and its person, and stops recording money the answer
    // cannot back: this branch used to write `refundedMinor` at the full total, which
    // told every later reader the whole order had been refunded when nothing had moved,
    // and `refundOwedMinor`, which told the queue the buyer was owed money that may never
    // have been taken. "No paymentIntentId on record" is not evidence the buyer never
    // paid - it is evidence this build cannot find out.
    const [cardWrite] = decisionWrites(deps);
    // The claim now also pins the figure the movement is measured from, so a writer that raised
    // `refundedMinor` in the window makes this write miss instead of overwriting it.
    expect(cardWrite.where).toEqual({
      id: "order-1",
      AND: [
        { OR: [{ refundStatus: { in: ["pending", "unverified"] } }, { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] }] },
        { refundedMinor: 10000 },
      ],
    });
    expect(cardWrite.data).toMatchObject({
      refundStatus: "manual",
      // The provider's answer leads and "did not send a refund" replaces "has nothing to refund":
      // the first is what happened, the second a claim about what was owed. The honest clause - that
      // the answer does not establish the buyer was charged - is the part that survives.
      refundNote:
        "The payment provider did not send a refund for this order: No paymentIntentId on record — process refund manually in Stripe dashboard. That answer does not establish that the buyer was ever charged, so nothing is recorded as refunded or owed until a person checks.",
    });
    // Left untouched rather than written null: this branch is not the only writer, and
    // `refundedMinor` is the cap the next decision reads.
    expect(cardWrite.data).not.toHaveProperty("refundedMinor");
    expect(cardWrite.data).not.toHaveProperty("refundOwedMinor");
    // The admin is told to check. The buyer is told nothing: a manual promise here would
    // commit the platform to money nobody has established is owed. The title says
    // "check", not "settle", because this branch does not establish that the buyer was
    // charged and a settlement here pays money nobody can show is owed.
    expect(titles(deps)).toEqual([
      "Cancelled order: no refund was sent - check before settling",
    ]);
  });

  it("tells the admin the provider refused, on a row that arrived carrying the refusal", async () => {
    // The shape the cancel door writes for a check the provider will not let be read: `manual` with
    // no stamp and the kind saying which refusal it was. This arm is where every answer it does not
    // special-case lands, so before this cut the admin read "nothing to refund" - the harmless fact -
    // over an answer that was a refusal, and the row's own note said the same. The message is the
    // subject of the row rather than a bystander, so it is asserted here rather than assumed.
    const answer =
      "The payment provider refused the refund-state check (a permanent failure, not an outage), so nobody can say whether a refund already exists for this order.";
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        manual: true,
        manualReason: "provider-unreadable-permanent",
        message: answer,
      }),
    });
    const result = await settlePendingRefund(
      makeOrder({ refundStatus: "pending", refundProviderRefusedAt: null, refundRefusalKind: "refused_check" }),
      deps,
    );

    expect(result.state).toBe("manual");
    const [message] = messages(deps);
    // The leading clause is asserted in full, not by a phrase the answer itself also contains: the
    // answer says "refused the refund-state check", so `toContain("refused the refund")` passed on
    // the harmless branch too - measured, and it is why this reads the clause rather than a word.
    expect(message).toContain(
      "Order order-1 was cancelled and the payment provider refused the refund:",
    );
    expect(message).toContain(answer);
    expect(message).not.toContain("did not send a refund");
    expect(message).not.toContain("has nothing to refund");
    expect(titles(deps)).toEqual([
      "Cancelled order: the provider refused the refund - check before settling",
    ]);
    // And the row says the same thing, because the queue reads the note rather than the notice.
    const [cardWrite] = decisionWrites(deps);
    expect(cardWrite.data.refundNote).toBe(PROVIDER_REFUSED_REFUND_NOTE);
  });
});

  it("keeps a refund a card row already carries", async () => {
    // The branch is not the only writer of `refundedMinor`: a hand-recorded or settled partial
    // is money that really went back, and that column is the cap the next decision reads.
    // Writing null here would let a later decision pay the order's whole total on top of it.
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." }),
    });
    await settlePendingRefund(makeOrder({ paymentIntentId: null, refundedMinor: 40_00 }), deps);

    const row = decisionWrites(deps)[0];
    expect(row.data).toMatchObject({ refundStatus: "manual" });
    expect(row.data).not.toHaveProperty("refundedMinor");
    expect(row.data).not.toHaveProperty("refundOwedMinor");
  });

  it("records the amounts only on the rail that certainly took the money", async () => {
    // The same branch, one field apart: a cash order's money was collected at the door, so
    // the amount is owed and recorded; a card order's answer does not establish that
    // anything was taken, so nothing is recorded. A regression that gave the card row the
    // cash row's amounts, or the cash row the card row's nulls, fails here.
    const cashDeps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({ refunded: false, message: "COD order — no payment to refund." }),
    });
    await settlePendingRefund(makeOrder({ paymentMethod: "COD" }), cashDeps);
    const cashRow = decisionWrites(cashDeps)[0];
    expect(cashRow.data).toMatchObject({ refundStatus: "manual", refundedMinor: 100_00, refundOwedMinor: 100_00 });

    const cardDeps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." }),
    });
    await settlePendingRefund(makeOrder({ paymentIntentId: null }), cardDeps);
    const cardRow = decisionWrites(cardDeps)[0];
    expect(cardRow.data).toMatchObject({ refundStatus: "manual" });
    expect(cardRow.data).not.toHaveProperty("refundedMinor");
    expect(cardRow.data).not.toHaveProperty("refundOwedMinor");
  });

  it("keeps a refund the provider is still moving pending, and does not call it issued", async () => {
    // "Live at the provider" counts a pending or requires_action refund: the
    // right answer for "may I issue another", the wrong one for "is the money
    // back". Recording it as refunded closed the row and told the buyer their
    // money had been returned while the provider had not paid it out.
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "inflight", refundIds: [] }),
    });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(decisionWrites(deps)).toEqual([]);
    expect(titles(deps)).toEqual([]);
    expect(deps.processRefund).not.toHaveBeenCalled();
    // The log says what was seen. "In flight" is a fact about the money; the
    // unreadable case below must not borrow it.
    expect(deps.logger.info.mock.calls[0][0]).toContain("in flight");
    expect(deps.logger.error).not.toHaveBeenCalled();
  });

  it("hands a refund that never paid out to a person after a day", async () => {
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "inflight", refundIds: [] }),
    });
    const result = await settlePendingRefund(makeOrder({ updatedAt: new Date(Date.now() - 25 * HOUR) }), deps);

    expect(result.state).toBe("manual");
    expect(deps.processRefund).not.toHaveBeenCalled();
    expect(titles(deps)).toEqual([
      "Cancelled order refund needs manual settling",
      "We still owe you this refund",
    ]);
  });

  it("does not close the order when the second read cannot say whether it paid", async () => {
    const deps = makeDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockRejectedValue(new Error("stripe down")),
    });
    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(decisionWrites(deps)).toEqual([]);
    expect(deps.processRefund).not.toHaveBeenCalled();
    // Nothing was learned, so nothing may be claimed: the message says the read
    // failed, not that the refund is in flight.
    expect(deps.logger.error.mock.calls[0][0]).toContain("could not say");
    expect(deps.logger.info).not.toHaveBeenCalled();
  });

describe("the sweep's own query", () => {
  // An in-flight refund now stays "pending" across runs, so rows accumulate and
  // take: 50 decides which ones a run ever sees. Without an order the database
  // may hand back the newest fifty every time, and the oldest refund - the one
  // nearest its day-long hand-over - is never looked at.
  const runSweep = async () => {
    const cron = require("node-cron").default;
    // By name, not by cadence: several jobs in this file share "*/30 * * * *".
    const call = cron.schedule.mock.calls.find((args: any[]) => args[2]?.name === "order-reconcile-refunds");
    expect(call).toBeDefined();
    await call[1]();
    return (prismaMock as any).orders.findMany.mock.calls.at(-1)[0];
  };

  it("takes the oldest rows first, so a backlog cannot starve the sweep", async () => {
    const db = prismaMock as any;
    db.orders.findMany.mockResolvedValue([]);

    const query = await runSweep();

    expect(query.orderBy).toEqual({ updatedAt: "asc" });
    expect(query.take).toBe(50);
    // Oldest first is the only ordering: a descending order here would reverse it.
    expect(JSON.stringify(query)).not.toContain('"desc"');
  });
});

describe("alertRefundJobFailure", () => {
  const db = prismaMock as any;

  beforeEach(() => {
    jest.clearAllMocks();
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    db.notifications.findFirst.mockResolvedValue(null);
    db.notifications.create.mockResolvedValue({});
  });

  it("tells the admin when the job dies, so a stale client cannot stop refunds silently", async () => {
    await alertRefundJobFailure("The refund reconciliation job failed: Unknown field refundAttempts");
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "Refund reconciliation job needs attention",
        receiverId: "admin-1",
        message: expect.stringContaining("refundAttempts"),
      }),
    });
  });

  it("does not repeat the alert while one was sent in the last hour", async () => {
    db.notifications.findFirst.mockResolvedValue({ id: "note-1" });
    await alertRefundJobFailure("still failing");
    expect(db.notifications.create).not.toHaveBeenCalled();
  });
});

// Row 228: no admin account used to mean a silent skip, on every one of these
// paths. The alert that was not written is the failure, and the only trace left
// is the log - so the log has to say which alert it lost.
describe("an admin alert with no admin account to receive it", () => {
  beforeEach(() => jest.clearAllMocks());

  it("says in the log that the refund job alert was not written, and writes nothing", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue(null);

    await expect(alertRefundJobFailure("the refund job died")).resolves.toBeUndefined();

    expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
    expect(mockJobLogger.warning).toHaveBeenCalledWith(
      expect.stringContaining(`${REFUND_JOB_ALERT_TITLE} was not written`),
    );
    expect(mockJobLogger.error).toHaveBeenCalledWith(expect.stringContaining("No admin account"));
  });

  it("asks for the oldest admin, so the alert does not move between runs", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue({ id: "admin-1" });
    (prismaMock as any).notifications.findFirst.mockResolvedValue(null);
    (prismaMock as any).notifications.create.mockResolvedValue({});

    await alertRefundJobFailure("the refund job died");

    expect((prismaMock as any).users.findFirst).toHaveBeenCalledWith({
      where: { role: "admin" },
      // The flags are selected now, so an admin who was deleted or blocked can be
      // skipped instead of winning the pick forever.
      select: { id: true, isDeleted: true, isBlocked: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("still records the manual decision when there is nobody to tell about it", async () => {
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        message: "No paymentIntentId on record - process refund manually in Stripe dashboard.",
      }),
    });
    deps.prisma.users.findFirst.mockResolvedValue(null);

    const result = await settlePendingRefund(makeOrder({ paymentIntentId: null }), deps);

    // The order still ends up in the queue: a person owes the buyer that money
    // whether or not an admin notification went out.
    expect(result.state).toBe("manual");
    expect(decisionWrites(deps)).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ refundStatus: "manual" }) }),
    ]);
    // Neither notice is written now: the admin notice is the one that had nowhere to go,
    // and this branch sends the buyer nothing because the provider's answer does not
    // establish that they ever paid.
    expect(titles(deps)).toEqual([]);
    expect(deps.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("no admin account exists to tell"),
    );
  });
});

// The settle step has fourteen cases and the query that feeds it had none, so
// every guard in the selection could be deleted and the suite stayed green. These
// pin the selection itself: which orders the sweep is responsible for, which ones
// the guards keep out of it, and the page it reads them in.
describe("the refund sweep's selection", () => {
  const findMany = () => (prismaMock as any).orders.findMany as jest.Mock;
  it("asks only for the orders it is responsible for", async () => {
    await refundSweep();

    const where = findMany().mock.calls[0][0].where;
    expect(where.status).toBe("Cancelled");
    // "unverified" is in the list on purpose: a provider nobody could read is a
    // question to ask again, and the only way the sweep asks it again is by
    // selecting the row. It is still not the same as "pending" - the two are told
    // apart inside the settle step, where the provider is actually asked.
    // Two arms, and the second one is the owed-and-unread row: a cancel that could not read the
    // provider writes the cap and no status, and no other queue lists a null status. The pair is
    // in an OR of its own, beside the guards' AND array, because a top-level OR is a key of its
    // own and the guards are AND clauses.
    expect(where.OR).toEqual([
      { refundStatus: { in: ["pending", "unverified"] } },
      { AND: [unset("refundStatus"), { refundOwedMinor: { gt: 0 } }] },
    ]);
    // Past the wait, so a refund the provider is still working on is not retried
    // every half hour.
    expect(where.updatedAt.lt).toBeInstanceOf(Date);
  });

  it("keeps out an order a case is holding, in the query rather than after it", async () => {
    await refundSweep();

    // A case that holds the money is the only path allowed to refund it. This
    // job refunds unattended, so a held order must never reach the settle step -
    // and the guard has to be in the query, because a filter after it would let
    // the page fill with orders it then throws away.
    // Both guards are OR clauses of their own (unset() returns one), so each has
    // to sit in the AND array: spread side by side at the top level the second
    // replaced the first and the sweep went on paying what the other refused.
    const where = findMany().mock.calls[0][0].where;
    expect(where.AND).toEqual(expect.arrayContaining([noCaseHoldsTheMoney()]));
    // The top-level OR is the population pair, not a guard: the guards stay in the AND array,
    // because a guard spread into the OR would widen the page instead of narrowing it.
    expect(where.OR).toEqual([
      { refundStatus: { in: ["pending", "unverified"] } },
      { AND: [unset("refundStatus"), { refundOwedMinor: { gt: 0 } }] },
    ]);
    // One guard, in one array: a copy in the OR would let a held row through on the arm it sat
    // in, which is the defect the array exists to prevent.
    expect(where.AND.filter((clause: any) => JSON.stringify(clause) === JSON.stringify(noCaseHoldsTheMoney()))).toHaveLength(1);
  });

  it("keeps out a stamped order, because a dispute has to be looked at before it is paid", async () => {
    await refundSweep();

    // A chargeback stamps every order of its payment (orders.ts:1189-1210). This
    // job refunds unattended, and paying a refund the bank is already reversing is
    // the one thing that must not happen, so the stamp keeps the order out of the
    // page rather than out of the payout after it.
    const where = findMany().mock.calls[0][0].where;
    expect(where.AND).toEqual(expect.arrayContaining([unset("needsReconciliationAt")]));
    // The case guard it sits beside is still in the query, in the same array: two
    // top-level ORs would mean one of them had replaced the other.
    expect(where.AND).toEqual(expect.arrayContaining([noCaseHoldsTheMoney()]));
    expect(where.OR).toEqual([
      { refundStatus: { in: ["pending", "unverified"] } },
      { AND: [unset("refundStatus"), { refundOwedMinor: { gt: 0 } }] },
    ]);
  });

  it("keeps out an order whose payment the bank already took back, and reads the columns that answer it", async () => {
    await refundSweep();

    // A cancellation after a recorded loss used to queue a refund, and this sweep
    // asks only the stamp and the cases - so it would try to send the buyer money the
    // bank had already returned. The exclusion is the shared clause, in the same AND
    // array as the other two guards, because a top-level OR would replace one of them.
    const args = findMany().mock.calls[0][0];
    expect(args.where.AND).toEqual(expect.arrayContaining([chargebackLossAbsentWhere()]));
    expect(args.where.AND).toEqual(expect.arrayContaining([unset("needsReconciliationAt")]));
    // The OR carries the population pair and the loss guard stays in the AND array beside the
    // other two: the guard is an AND of two ORs itself, so it cannot be spread into the OR.
    expect(args.where.OR).toEqual([
      { refundStatus: { in: ["pending", "unverified"] } },
      { AND: [unset("refundStatus"), { refundOwedMinor: { gt: 0 } }] },
    ]);
    // A sweep that cannot see the loss cannot exclude it: the projection carries the
    // columns the clause asks about.
    expect(args.select.chargebackLostAt).toBe(true);
    expect(args.select.chargebackLostMinor).toBe(true);
  });

  it("reads the oldest first, with a page, so a backlog cannot starve the oldest order", async () => {
    await refundSweep();

    const args = findMany().mock.calls[0][0];
    expect(args.orderBy).toEqual({ updatedAt: "asc" });
    expect(args.take).toBe(50);
  });

  it("settles nothing and alerts nobody when the selection is empty", async () => {
    await refundSweep();

    expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
    expect(mockJobLogger.error).not.toHaveBeenCalled();
  });
});

// A provider that refuses the request is not a provider that is down. The row is
// money owed that no sweep will send, so it counts as an attempt and the buyer
// hears once, instead of the answer falling through as unhandled.
describe("a provider record that cannot be read, permanently", () => {
  it("counts the attempt and tells the buyer, rather than leaving it unhandled", async () => {
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable-permanent") });

    await settlePendingRefund(makeOrder(), deps);

    expect(deps.logger.error.mock.calls.flat().join(" ")).toContain("a person has to send it");
    expect(deps.prisma.notifications.create).toHaveBeenCalled();
    // The write this arm leaves is a listed row: `manual` is in REFUND_QUEUE_LISTED_STATUSES, and the
    // stamp it writes beside the status is the fact the queue's sentence reads. A property of the
    // writer, not of the filter - the queue's other arms can still hide a listed row.
    const listed = require("../../apps/order-service/src/utils/refund-queue-statuses").REFUND_QUEUE_LISTED_STATUSES;
    const manualWrite = statusWrites(deps).find((write: any) => write.data.refundStatus);
    expect(manualWrite).toBeDefined();
    expect(listed).toContain(manualWrite.data.refundStatus);
    expect(manualWrite.data.refundProviderRefusedAt).toEqual(expect.any(Date));
  });

  it("tells the buyer the provider's record could not be read, not that a refund was refused", async () => {
    // The refusal sentence says "The provider refused our request". On this arm no refund was ever
    // sent: the request that failed was this pass reading the provider's own record. A buyer waiting
    // for money read a refusal the platform never received.
    const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable-permanent") });

    await settlePendingRefund(makeOrder(), deps);

    const [message] = messages(deps);
    expect(message).toContain("could not read your payment provider's record");
    expect(message).not.toContain("refused our request");
    // The title is the one that is true of both facts, and it does not change with the sentence.
    expect(titles(deps)).toEqual(["Your refund needs a person"]);
  });
});

// A provider nobody could read is a question, not a settlement.
//
// Two orders in a live run carried the same columns and the same owed amount, and
// the only difference was a sentence in refundNote that the sweep overwrites on the
// next failed attempt: one had had its refund refused, the other had had its provider
// read throw a 500. "The money is owed, send it" and "we do not know, ask again" are
// different instructions, and one of them pays a buyer twice. These cases pin the
// state that carries the second one.
describe("an unverified refund", () => {
  const unreadAnswer = () => ({
    refunded: false,
    pending: false,
    manual: true,
    manualReason: "provider-unreadable" as const,
    message: "The payment provider could not be read, so no refund was sent.",
  });

  it("records the unread provider as its own state, not as a hand settlement", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });

    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    // The claim is the transition itself: "pending", not "pending or unverified".
    // A claim that also matched an already-unverified row would append the event on
    // every pass and move the clock the escalation reads.
    expect(decisionWrites(deps)).toEqual([
      {
        where: { id: "order-1", AND: [{ OR: [{ refundStatus: { in: ["pending"] } }, { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] }] }] },
        data: {
          refundStatus: "unverified",
          refundNote: UNVERIFIED_REFUND_NOTE,
          // The writer's own two fields: the row moves under a stateVersion claim and
          // records when its last event was.
          stateProjection: expect.anything(),
          lastEventAt: expect.any(Date),
        },
      },
    ]);
    // And the fact is in the log, once, keyed on the transition.
    expect(deps.prisma.order_events.create).toHaveBeenCalledTimes(1);
    expect(deps.prisma.order_events.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        orderId: "order-1",
        kind: "refund_unverified",
        actorType: "system",
        // The key names the version the writer read inside the write (`makeDeps` answers
        // `stateVersion: 2`), not the 7 the sweep's own `order` carries: the number in this key is
        // the row's position, and the sweep's is a memory that a provider call can outlive.
        idempotencyKey: "refund_unverified:order-1:pending-to-unverified:v2",
      }),
    );
    // The write must not be a "manual" one: that is the state a person settles from.
    expect(statusWrites(deps).some((w: any) => w.data.refundStatus === "manual")).toBe(false);
  });

  it("hands a throw the provider refused to a person, in the state the closes write for the same answer", async () => {
    // `processRefund` marks the thrown error with `providerRefusal` when the provider answered that it
    // will not send this refund. That is an answer, not a lost one: nothing moved, a retry cannot change
    // it, and the row is a hand refund - the state `orders.ts:6699-6708` and `:9891-9892` write for the
    // same event, with the stamp that says which answer it was.
    const refused = Object.assign(new Error("Stripe answered refund failed for order order-1; the money was not returned."), {
      providerRefusal: "failed",
    });
    const deps = makeDeps({ processRefund: jest.fn().mockRejectedValue(refused) });
    // Required here, not imported at the top: a top-level import of this module runs before the
    // mocks above are initialised, which is the hoisting trap this file's imports already sit below.
    const { PROVIDER_REFUSED_REFUND_NOTE } = require("../../apps/order-service/src/utils/settle-pending-refund");
    const { REFUND_QUEUE_LISTED_STATUSES } = require("../../apps/order-service/src/utils/refund-queue-statuses");

    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("manual");
    const handOver = statusWrites(deps).filter((write: any) => write.data.refundStatus === "manual");
    expect(handOver).toHaveLength(1);
    expect(handOver[0]).toEqual({
      where: { id: "order-1", refundStatus: "pending" },
      data: {
        refundStatus: "manual",
        refundProviderRefusedAt: expect.any(Date),
        // The kind this arm records: a send was made and refused, which is what the row says now.
        refundRefusalKind: "refused_send",
        refundNote: PROVIDER_REFUSED_REFUND_NOTE,
      },
    });
    // The row this arm leaves is listed: `manual` is one of REFUND_QUEUE_LISTED_STATUSES, and the
    // stamp beside it is what the queue's sentence reads. Asserted as the predicate, because "can be
    // listed" is a property of the status a writer wrote, not of the queue's filter.
    expect(REFUND_QUEUE_LISTED_STATUSES).toContain(handOver[0].data.refundStatus);
    // Not an unverified row: a refusal is a received answer, and the settle route's own guard is what
    // stops anyone paying it before the provider has been read.
    expect(statusWrites(deps).some((write: any) => write.data.refundStatus === "unverified")).toBe(false);
    expect(deps.prisma.order_events.create).not.toHaveBeenCalled();
    // And the buyer is told the sentence that says the provider refused, not the plain hand-over
    // promise. The two arms no longer share a title either: "We still owe you this refund" is the
    // claim the refused sentence disclaims, so the title says a person is needed and the message
    // says what will not happen.
    expect(titles(deps)).toEqual(["Your refund needs a person"]);
    const { HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE, HAND_REFUND_OWED_SENTENCE } = require("../../packages/utils/refund-copy");
    // The copy builder prefixes the order's own line, so the sentence is contained rather than equal.
    expect(messages(deps)).toHaveLength(1);
    expect(messages(deps)[0]).toContain(HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE);
    expect(messages(deps)[0]).not.toContain(HAND_REFUND_OWED_SENTENCE);
  });

  it("marks a throw that carries no answer as unverified, instead of leaving the row reading pending", async () => {
    // A timeout, a dropped connection, a provider 500: the money may have moved with the reply that
    // never came back. The row used to keep "pending" - the state that says a retry is what it is
    // waiting for - with a note saying the attempt failed, which is the one thing nobody knows. The
    // closes ask the marker (`hasProviderRefundRefusal`); this is the same question on the arm that
    // retries, and a throw with no marker is an unreadable answer.
    const deps = makeDeps({ processRefund: jest.fn().mockRejectedValue(new Error("provider timeout")) });

    const result = await settlePendingRefund(makeOrder(), deps);

    expect(result.state).toBe("pending");
    expect(decisionWrites(deps)).toEqual([
      {
        where: { id: "order-1", AND: [{ OR: [{ refundStatus: { in: ["pending"] } }, { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] }] }] },
        data: {
          refundStatus: "unverified",
          refundNote: UNVERIFIED_REFUND_NOTE,
          stateProjection: expect.anything(),
          lastEventAt: expect.any(Date),
        },
      },
    ]);
    // The fact is in the log, once, and the row did not become a hand settlement.
    expect(deps.prisma.order_events.create).toHaveBeenCalledTimes(1);
    expect(deps.prisma.order_events.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ orderId: "order-1", kind: "refund_unverified", actorType: "system" }),
    );
    expect(statusWrites(deps).some((w: any) => w.data.refundStatus === "manual")).toBe(false);
  });

  it("names the row's version, not the one the sweep read, so a stale read cannot key a position the row never had", async () => {
    // The sweep reads the row, spends a provider call, and writes afterwards, so the number it
    // remembers is one the row may have left. Two sweeps that read different versions of the same
    // row and write to the same row must build the same key: the key is the position the fact lands
    // at. Built from the caller's read instead, the second sweep writes a second event for one
    // transition - or, on the row's real version, collides with a key that describes a position the
    // row was never at.
    const keyFrom = async (readVersion: number) => {
      const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
      await settlePendingRefund(makeOrder({ stateVersion: readVersion }), deps);
      const created = (deps.prisma.order_events.create as jest.Mock).mock.calls[0]?.[0]?.data;
      return created?.idempotencyKey;
    };

    // `makeDeps` answers the writer's own read with `stateVersion: 2` in both runs.
    expect(await keyFrom(3)).toBe("refund_unverified:order-1:pending-to-unverified:v2");
    expect(await keyFrom(7)).toBe("refund_unverified:order-1:pending-to-unverified:v2");
  });

  it("carries an operator sentence that names the action and never instructs a payment", async () => {
    expect(UNVERIFIED_REFUND_NOTE).toContain("Ask the provider again");
    expect(UNVERIFIED_REFUND_NOTE).not.toMatch(/settle it by hand|pay it|send the money/i);
    // And it is not the refusal sentence, which is the whole reason the two orders
    // in the live run were told apart by copy alone.
    expect(UNVERIFIED_REFUND_NOTE).not.toContain("The provider refused this refund");
  });

  it("tells a person once the wait is past what the amount is worth, and keeps asking", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    // A row an earlier pass already marked unverified, still unread, 20,000 EGP and
    // three hours past that pass: past the two-hour band for this size.
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      updatedAt: new Date(Date.now() - 3 * HOUR),
      refundNote: UNVERIFIED_REFUND_NOTE,
    });
    // The row has been unverified since the pass that marked it, three hours ago.
    deps.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 3 * HOUR) }]);

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    // Its own title, and it is the point of the escalation: an operator reading only
    // the list must not be told to settle money the provider may already have returned.
    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
    // The state does not move to "manual": that is the double pay.
    expect(statusWrites(deps).every((w: any) => w.data.refundStatus !== "manual")).toBe(true);
    // The escalation is a marker, so a second pass on the same row says nothing more.
    const escalated = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((arg: any) => arg.data?.refundNote === UNVERIFIED_REFUND_ESCALATED_NOTE);
    expect(escalated).toHaveLength(1);
    expect(escalated[0].data).toEqual({ refundNote: UNVERIFIED_REFUND_ESCALATED_NOTE });
    const where = escalated[0].where as any;
    expect(where.id).toBe("order-1");
    expect(where.refundStatus).toBe("unverified");
    // The match is an EXCLUSION of the marker, not an equality against the plain note (row 4378). The
    // `null` arm beside it is defensive - no code path puts an unverified row on the table without a
    // note - so this asserts the exclusion and deliberately not the arm.
    // Structural, not a string search: the clause must be an exclusion of the MARKER. A string check
    // would also pass on an equality against the marker, which is the defect this row is about.
    // The canonical pair for this database: the exclusion for a row carrying a sentence, and
    // `isSet: false` for a row carrying no key at all (a `null` clause matches neither, measured in
    // optional-column-filters.spec.ts).
    const clauses = where.OR as any[];
    expect(clauses.some((clause: any) => clause?.refundNote?.not === UNVERIFIED_REFUND_ESCALATED_NOTE)).toBe(true);
    expect(clauses.some((clause: any) => clause?.refundNote?.isSet === false)).toBe(true);
    expect(where.refundNote).not.toBe(UNVERIFIED_REFUND_NOTE);
  });

  it("escalates a row carrying a caller's own note, and carries that sentence into the notice", async () => {
    // Row 4378, the shape that is live at master. `markUnverified` takes a note and one caller passes a
    // truer sentence - a refund the provider accepted whose recording failed is not a provider nobody
    // could read. The escalation matched `refundNote` to the PLAIN sentence, so that row sat in
    // `unverified`, past the band, and no operator was ever told.
    //
    // The double answers like the database on the MATCH, not on the shape: an exclusion matches every
    // row that does not already carry the marker, an equality matches only its own sentence. That is
    // what lets this case red when the equality comes back without asserting a where clause.
    const CUSTOM = "The provider accepted this refund but our record of it failed, so nothing here may be settled by hand.";
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const row: { refundNote: string | null } = { refundNote: CUSTOM };
    deps.prisma.orders.updateMany.mockImplementation(async (arg: any) => {
      const where = arg?.where ?? {};
      const filter = where.refundNote;
      // Three shapes a database would honour and a double must too: an OR of an exclusion and a null
      // check, a bare exclusion, and an equality. The first two refuse only a row already carrying the
      // marker; the third matches its own sentence and nothing else.
      const matches = where.OR
        ? row.refundNote !== UNVERIFIED_REFUND_ESCALATED_NOTE
        : filter && typeof filter === "object" && "not" in filter
          ? row.refundNote !== (filter as any).not
          : filter === row.refundNote;
      if (!matches) return { count: 0 };
      if (arg?.data?.refundNote) row.refundNote = arg.data.refundNote;
      return { count: 1 };
    });
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      updatedAt: new Date(Date.now() - 3 * HOUR),
      refundNote: CUSTOM,
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 3 * HOUR) },
    ]);

    await settlePendingRefund(order, deps);

    // The alert fires for a row the old match skipped, and it tells the person WHICH fact this is:
    // the row's own sentence is quoted, because the write below replaces it and the event carries no
    // text (row 4378). A marker without the sentence would trade silence for a wrong instruction.
    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
    const bodies = messages(deps);
    expect(bodies).toHaveLength(1);
    // Quoted, so our instruction cannot read as part of the row's sentence, and the sweep count is on
    // this path too - the row's age is what tells a person how long the money has been in this state.
    expect(bodies[0]).toContain(`"${CUSTOM}"`);
    expect(bodies[0]).toContain("sweeps since the last answer");
    expect(bodies[0].indexOf(CUSTOM)).toBeLessThan(bodies[0].indexOf("Nothing may be settled by hand yet"));
    // And the marker is what the row ends up carrying, so a second pass says nothing more.
    expect(row.refundNote).toBe(UNVERIFIED_REFUND_ESCALATED_NOTE);
  });

  it("escalates a row that carries no note at all, which a null clause would have missed", async () => {
    // The third path. `{ refundNote: null }` does not match a document where the key was never written,
    // and neither does the NOT form - this repo measured that against a real mongod
    // (optional-column-filters.spec.ts) - so the arm that reaches this row is `isSet: false`. The row is
    // escalated with the plain clause, because there is no sentence of its own to quote.
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const row: { refundNote?: string | null } = {};
    deps.prisma.orders.updateMany.mockImplementation(async (arg: any) => {
      const where = arg?.where ?? {};
      const clauses = (where.OR ?? []) as any[];
      const excluded = clauses.some((c: any) => c?.refundNote?.not && row.refundNote === c.refundNote.not);
      const reachedByAbsence = clauses.some((c: any) => c?.refundNote?.isSet === false && row.refundNote === undefined);
      const matched = where.OR
        ? !excluded && (row.refundNote !== undefined || reachedByAbsence)
        : where.refundNote === row.refundNote;
      if (!matched) return { count: 0 };
      if (arg?.data?.refundNote) row.refundNote = arg.data.refundNote;
      return { count: 1 };
    });
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      updatedAt: new Date(Date.now() - 3 * HOUR),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 3 * HOUR) },
    ]);

    await settlePendingRefund(order, deps);

    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
    const body = messages(deps)[0] as string;
    expect(body).toContain("could not be read for");
    expect(body).toContain("sweeps since the last answer");
    expect(body).not.toContain("the row's own note says");
    expect(row.refundNote).toBe(UNVERIFIED_REFUND_ESCALATED_NOTE);
  });

  it("dates the wait from the newest unverified event, not the oldest", async () => {
    // The read behind the escalation is `direction: 'desc', take: 1`, and nothing pinned the
    // direction: every fixture in this file holds one refund_unverified event, and with one event
    // take:1 answers the same row whichever way it is ordered. Flipping desc to asc left the whole
    // suite green.
    //
    // A row can carry more than one. A refund goes unreadable, is read, goes unreadable again - the
    // second transition writes a second event - and then the direction decides whether a person is
    // told about a wait that has just restarted or one that was already served. Read oldest-first,
    // this row would be thirty hours into a wait that began ten minutes ago.
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_NOTE,
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 30 * HOUR) },
      { kind: "refund_unverified", seq: 2, at: new Date(Date.now() - 10 * MINUTE) },
    ]);

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    // Ten minutes is inside the two-hour band for a 20,000 EGP row, so nobody is told yet. The
    // control is in the file already: the case above sends the same row with one event three hours
    // old and expects the escalation, so this case cannot pass by never escalating at all.
    expect(titles(deps)).toEqual([]);
    const escalated = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((arg: any) => arg.data?.refundNote === UNVERIFIED_REFUND_ESCALATED_NOTE);
    expect(escalated).toEqual([]);
  });

  it("names what the row still owes, not the order total, when part of it already went back", async () => {
    // The escalation sentence is the one place two figures are both in scope: what the
    // row still owes (the cap less what settled) and what the order was for. Every other
    // fixture in this file has them equal, so swapping one for the other changes nothing
    // and the rest of the file stays green. This row is the shape that tells them apart -
    // 20,000.00 ordered, 5,000.00 already back, so 15,000.00 is the figure a person has
    // to check - and it is a row this job already handles: the send path keys the same
    // arithmetic at 15000 minor ("keys the send to the promise, settled figure and all").
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const order = makeOrder({
      total: 20_000,
      refundOwedMinor: 20_000_00,
      refundSettledMinor: 5_000_00,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_NOTE,
      // Inside the day the cancelled-order manual branch cuts at, so this row is the
      // unverified one and not the "cancelled more than a day ago" branch above it.
      updatedAt: new Date(Date.now() - 3 * HOUR),
    });
    // Three hours: past the two-hour band a 20,000 EGP order gets, so the escalation fires.
    deps.prisma.order_events.findMany.mockResolvedValue([
      { kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 3 * HOUR) },
    ]);

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
    const sentence = messages(deps)[0];
    // What is still owed: 20,000.00 less the 5,000.00 that settled.
    expect(sentence).toContain("has a refund of 15,000.00 EGP");
    // And not the order total, which is the figure the mutation substitutes and the one
    // a person would otherwise go looking for at the provider.
    expect(sentence).not.toContain("20,000.00 EGP");
  });

  it("is asked again on every pass, without spending the row's attempts on an outage", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    // Four attempts already spent and a backoff that has run out: a pending row would
    // be left alone here for good, which is why an unverified one must not be.
    const order = makeOrder({
      refundStatus: "unverified",
      refundAttempts: 4,
      refundNote: UNVERIFIED_REFUND_NOTE,
      refundLastAttemptAt: new Date(Date.now() - 30 * MINUTE),
    });

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    expect(deps.processRefund).toHaveBeenCalledTimes(1);
    // No attempt claimed: nothing that writes refundAttempts for this row.
    const attemptWrites = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((arg: any) => arg.data && "refundAttempts" in arg.data);
    expect(attemptWrites).toEqual([]);
  });

  it("dates the escalation off the event, not off the row's own last write", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    // The row was written a moment ago - every pass writes it, and orders.updatedAt is
    // @updatedAt - while the event that dates the state is three hours old. A clock
    // read off the row would say "just marked" forever and nobody would ever be told.
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_NOTE,
      updatedAt: new Date(),
      refundLastAttemptAt: new Date(),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 3 * HOUR) }]);

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
  });

  it("keeps waiting while the event is younger than the band, however old the last attempt", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    // The mirror of the case above: an old attempt on a row marked ten minutes ago is
    // not an escalation, and a clock that took the later of the two row timestamps
    // would have read three hours and told a person about a row it had just marked.
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_NOTE,
      updatedAt: new Date(),
      refundLastAttemptAt: new Date(Date.now() - 3 * HOUR),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 10 * MINUTE) }]);

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    expect(titles(deps)).toEqual([]);
  });

  it("appends no second event on a pass that finds the row already unverified", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_NOTE,
      refundLastAttemptAt: new Date(Date.now() - 30 * MINUTE),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 30 * MINUTE) }]);

    await settlePendingRefund(order, deps);

    // One event per transition, so the clock cannot be moved by a later pass.
    expect(deps.prisma.order_events.create).not.toHaveBeenCalled();
  });

  it("tells the person once and then keeps asking, so the buyer's retry stays true", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    // A row already escalated: past the band, carrying the escalated marker.
    const order = makeOrder({
      total: 20_000,
      refundStatus: "unverified",
      refundNote: UNVERIFIED_REFUND_ESCALATED_NOTE,
      updatedAt: new Date(Date.now() - 5 * HOUR),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - 5 * HOUR) }]);

    // The double answers the guard the way the database would. Row 4378 made the match an exclusion
    // rather than an equality against the plain note, so what the database refuses to match is a row
    // already carrying the escalated marker - and that is the row this case is about.
    deps.prisma.orders.updateMany.mockImplementation(async () =>
      order.refundNote === UNVERIFIED_REFUND_ESCALATED_NOTE ? { count: 0 } : { count: 1 },
    );

    const result = await settlePendingRefund(order, deps);

    expect(result.state).toBe("pending");
    // Still asked: the sweep keeps its question to the provider after the escalation.
    expect(deps.processRefund).toHaveBeenCalledTimes(1);
    // Not told again, and the marker is not overwritten back to the plain note -
    // that rewrite is what would make the escalation fire on every pass.
    expect(titles(deps)).toEqual([]);
    // The escalation is attempted again and matches nothing (that is the guard doing
    // its job), and crucially the plain note is never written back over the marker.
    const plainNoteWrites = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((arg: any) => arg.data?.refundNote === UNVERIFIED_REFUND_NOTE);
    expect(plainNoteWrites).toEqual([]);
  });

  it("waits longer for money that is worth less waiting for", () => {
    // The bands, at their edges: the sweep fires every 30 minutes, so each band is a
    // multiple of the cadence rather than a number picked to look tidy.
    expect(refundVerifyPatienceMs(200 * 100)).toBe(24 * 60 * 60 * 1000);
    expect(refundVerifyPatienceMs(500 * 100)).toBe(24 * 60 * 60 * 1000);
    expect(refundVerifyPatienceMs(501 * 100)).toBe(8 * 60 * 60 * 1000);
    expect(refundVerifyPatienceMs(5_000 * 100)).toBe(8 * 60 * 60 * 1000);
    expect(refundVerifyPatienceMs(20_000 * 100)).toBe(2 * 60 * 60 * 1000);
    // No currency argument exists, and that is the ruling rather than an omission:
    // orders store no currency, the platform is EGP-only, and a band keyed on a
    // column that does not exist would have been a rule about nothing.
    expect(refundVerifyPatienceMs(200 * 100)).toBe(24 * 60 * 60 * 1000);
    // A figure that is not finite takes the longest wait, not the shortest. Every `<=` against NaN
    // is false, so before this the unknown fell past both bands into the 2-hour one - paging a person
    // about a size nobody measured - and `Math.max(0, NaN)` is NaN, so the clamp could not rescue it.
    // Infinity arrives from a total whose hundredfold overflows, which is the shape a stored value
    // outside the range can produce; NaN from a value that is not a number at all.
    expect(refundVerifyPatienceMs(Number.NaN)).toBe(24 * 60 * 60 * 1000);
    expect(refundVerifyPatienceMs(Number.POSITIVE_INFINITY)).toBe(24 * 60 * 60 * 1000);
  });
});

// The transition is one commit or neither, and that is a property of the handle the
// sweep passes, not of a comment: `recordOrderEventIn` opens a transaction when the
// client has `$transaction` and joins one when it is a transaction client. Every double
// in this file hands over a client with `$transaction`, so the branch is exercised here
// on purpose, and the fallback is exercised beside it rather than assumed away.
describe("the unverified transition commits as one unit", () => {
  const unreadAnswer = () => ({
    refunded: false,
    pending: false,
    manual: true,
    manualReason: "provider-unreadable" as const,
    message: "The payment provider could not be read, so no refund was sent.",
  });

  const recordingDeps = () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unreadAnswer()) });
    const events: string[] = [];
    let inTransaction = false;
    deps.prisma.$transaction = jest.fn(async (fn: any) => {
      inTransaction = true;
      events.push("begin");
      try {
        return await fn(transactionView(deps.prisma));
      } finally {
        events.push("end");
        inTransaction = false;
      }
    });
    deps.prisma.orders.updateMany.mockImplementation(async (arg: any) => {
      if (arg?.data?.refundStatus === "unverified") {
        events.push(`claim:${inTransaction ? "in" : "out"}`);
      }
      return { count: 1 };
    });
    deps.prisma.order_events.create.mockImplementation(async () => {
      events.push(`event:${inTransaction ? "in" : "out"}`);
      return {};
    });
    return { deps, events };
  };

  it("writes the claim and the event inside one transaction", async () => {
    const { deps, events } = recordingDeps();

    await settlePendingRefund(makeOrder(), deps);

    expect(events).toEqual(["begin", "claim:in", "event:in", "end"]);
  });

  it("refuses a handle that can neither open a transaction nor be one, instead of writing outside it", async () => {
    // This arm used to write the claim and the event as two commits and say so in the order of the
    // journal; the case existed so that lost guarantee was visible rather than silent. Every real
    // caller passes Prisma or a transaction it opened, so the handle that reaches this arm is one a
    // double built - and a write that lands outside its transaction is the shape the lost-webhook
    // refund row is open for. So the writer is asked directly, with a handle that can write and
    // cannot open a transaction: the refusal is the behaviour, and nothing is written before it.
    const { recordOrderEventIn } = require("../../apps/order-service/src/utils/order-events");
    const handle: any = { orders: { updateMany: jest.fn(async () => ({ count: 1 })) }, order_events: { create: jest.fn() } };

    await expect(
      recordOrderEventIn(
        handle,
        { orderId: "order-1", kind: "refund_unverified", actorType: "system", discriminator: "pending-to-unverified" },
        { where: { id: "order-1" }, data: {} },
      ),
    ).rejects.toThrow(/neither a Prisma client nor an interactive transaction/);

    expect(handle.orders.updateMany).not.toHaveBeenCalled();
    expect(handle.order_events.create).not.toHaveBeenCalled();
  });
});

describe("the pass that marks and the pass that speaks", () => {
  // What this checks is silence and speech, not order: the pass that writes the transition appends
  // one event and notifies nobody, and the next pass - reading the row as unverified - is the one
  // that can tell a person. The order is not observable here and a mutation cannot show it: the
  // transition's own event is written at `now`, so no band can have elapsed on the pass that writes
  // it, and the escalation returns on the band whatever the call order. `alreadyUnverified` is read
  // from the row above the branch, which is why escalate-before-mark is not a shape this code can
  // take.
  it("the pass that marks a refused send is silent, and the next pass speaks", async () => {
    const unread = { refunded: false, pending: false, manual: true, manualReason: "provider-unreadable", message: "unreadable" };
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue(unread) });
    const unreadSince = new Date(Date.now() - 3 * HOUR);

    // Pass one: the row is still pending, and this pass is the one that marks it.
    const marking = await settlePendingRefund(makeOrder({ total: 20_000, refundStatus: "pending" }), deps);

    expect(marking.state).toBe("pending");
    const events = deps.prisma.order_events.create.mock.calls.map((c: any[]) => c[0].data);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "refund_unverified" });
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
    expect(decisionWrites(deps).map((w: any) => w.data.refundStatus)).toEqual(["unverified"]);

    // Pass two: the row now reads unverified, the log dates the transition, and the band is past.
    jest.clearAllMocks();
    const next = makeDeps({ processRefund: jest.fn().mockResolvedValue(unread) });
    next.prisma.order_events.findMany.mockResolvedValue([{ kind: "refund_unverified", seq: 1, at: unreadSince }]);
    const speaking = await settlePendingRefund(
      makeOrder({ total: 20_000, refundStatus: "unverified", refundNote: UNVERIFIED_REFUND_NOTE }),
      next,
    );

    expect(speaking.state).toBe("pending");
    // One person told, and no second transition: the event belongs to the pass that marked.
    expect(next.prisma.notifications.create).toHaveBeenCalledTimes(1);
    expect(next.prisma.order_events.create).not.toHaveBeenCalled();
  });
});

describe("the escalation's clock starts at the commitment", () => {
  it("counts from the refund_committed event, not from the transition that marked the row", async () => {
    // A refund committed a day ago that only now failed to be read has already been unread for a
    // day: starting the band at the transition would make every row wait its patience again.
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue({
      refunded: false, pending: false, manual: true, manualReason: "provider-unreadable", message: "unreadable",
    }) });
    deps.prisma.order_events.findMany.mockImplementation(async (args: any) => {
      const kind = args?.where?.kind;
      if (kind === "refund_unverified") return [{ kind, seq: 2, at: new Date(Date.now() - MINUTE) }];
      if (kind === "refund_committed") return [{ kind, seq: 1, at: new Date(Date.now() - 24 * HOUR) }];
      return [];
    });

    await settlePendingRefund(
      makeOrder({ total: 20_000, refundStatus: "unverified", refundNote: UNVERIFIED_REFUND_NOTE }),
      deps,
    );

    // The row was marked a minute ago and would be inside every band if the transition were the
    // clock; it is a day old from the commitment, so the person is told on this pass.
    expect(titles(deps)).toEqual(["Refund could not be verified - do not settle by hand"]);
  });

  it("falls back to the transition when the row has no commitment event", async () => {
    const deps = makeDeps({ processRefund: jest.fn().mockResolvedValue({
      refunded: false, pending: false, manual: true, manualReason: "provider-unreadable", message: "unreadable",
    }) });
    deps.prisma.order_events.findMany.mockImplementation(async (args: any) =>
      args?.where?.kind === "refund_unverified" ? [{ kind: "refund_unverified", seq: 1, at: new Date(Date.now() - MINUTE) }] : [],
    );

    await settlePendingRefund(
      makeOrder({ total: 20_000, refundStatus: "unverified", refundNote: UNVERIFIED_REFUND_NOTE }),
      deps,
    );

    expect(titles(deps)).toEqual([]);
  });
});
