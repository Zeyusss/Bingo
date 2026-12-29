// The sweep met a permanent refusal and did nothing with it.
//
// `settle-pending-refund.ts` claimed one attempt, logged one line, told the buyer the refund was still
// being confirmed, and returned - writing no status and no stamp. The row stayed `pending`, which the
// refund queue does not list, and the `attempts > 0` return above made every later pass silent before
// the provider was even asked. A day on, the hand-over arm wrote `manual` with the note "The refund
// could not be confirmed with the payment provider for more than a day", cleared the stamp it had never
// written, and handed a person a row whose reason had been deleted on the way over.
//
// Held here, in the order a row lives through it:
//   - the refusal pass writes `manual` and the stamp in one conditional update, and never leaves
//     `pending` behind it;
//   - the status it writes is one the refund queue lists, so the row is visible on the first look
//     rather than after a day;
//   - a second pass does not overwrite the note (the conditional write loses, and nothing is written);
//   - the hand-over arm keeps a stamp the row arrived with, and the note that belongs to it;
//   - the buyer hears that the provider's record could not be read, not that a refund was refused
//     and not the "still confirming" one. The refusal sentence says "the provider refused our
//     request", and on this arm no refund was ever sent: the request that failed was this pass
//     reading the provider's record.
//
// Not held here: the queue route itself. Driving `getRefundsNeedingAttention` needs the shop/seller/user
// chain its include requires, which is a fixture the row's own measurement built separately; what this
// file pins is the status the sweep writes and that the queue's list carries it. The route was measured
// at master 2c16937a by the reviewer: 0 rows at pass 2, listed at pass 3.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    order_events: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
    $runCommandRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/libs/stripe/client", () => ({ stripeClientOptions: () => ({}) }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

jest.mock("stripe", () => {
  const refunds = { list: jest.fn(), create: jest.fn() };
  const paymentIntents = { retrieve: jest.fn() };
  const Ctor: any = jest.fn(() => ({ refunds, paymentIntents }));
  Ctor.__m = { refunds, paymentIntents };
  return { __esModule: true, default: Ctor };
});

import {
  settlePendingRefund,
  PROVIDER_REFUSED_REFUND_NOTE,
  PROVIDER_UNREADABLE_REFUND_NOTE,
} from "../../apps/order-service/src/utils/settle-pending-refund";
import { REFUND_QUEUE_LISTED_STATUSES } from "../../apps/order-service/src/utils/refund-queue-statuses";
import { HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE, REFUND_PENDING_SENTENCE } from "../../packages/utils/refund-copy";

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  releaseDelayDaysForShop: jest.fn(async () => 7),
  ORDER_LEDGER_SELECT: {},
}));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-refused",
  orderNumber: "0D76B7",
  userId: "user-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_refused",
  total: 500,
  refundStatus: "pending" as string | null,
  refundAttempts: 0,
  refundLastAttemptAt: null,
  refundedMinor: 500_00,
  refundOwedMinor: 500_00,
  refundSettledMinor: 0,
  refundNote: null,
  refundProviderRefusedAt: null,
  updatedAt: new Date(Date.now() - 20 * MINUTE),
  ...over,
});

const makeDeps = (overrides: Record<string, unknown> = {}) => {
  const prisma: any = {
    orders: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({
        refundSettledIds: [],
        refundFailedIds: [],
        stateVersion: 1,
        stateProjection: null,
        lastEventAt: null,
        refundSettledMinor: 0,
        total: 100,
      }),
    },
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    $runCommandRaw: jest.fn().mockResolvedValue({ value: { stateVersion: 2 } }),
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(transactionView(prisma)));
  return {
    prisma,
    // The provider's own record could not be read, permanently: nothing was sent and no provider
    // answered one, which is the whole of what this file drives.
    refundAlreadyIssued: jest.fn().mockResolvedValue("provider-unreadable-permanent"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    processRefund: jest.fn(),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    ...overrides,
  };
};

const statusWrites = (deps: any) =>
  deps.prisma.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((arg: any) => arg?.data && Object.prototype.hasOwnProperty.call(arg.data, "refundStatus"));

const titles = (deps: any) =>
  deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.title);
const messages = (deps: any) =>
  deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.message);

beforeEach(() => {
  jest.clearAllMocks();
});

it("writes manual and the refusal stamp on the first look, and never leaves pending behind it", async () => {
  const deps = makeDeps();
  const result = await settlePendingRefund(order() as any, deps as any);

  expect(result.state).toBe("manual");
  const writes = statusWrites(deps);
  // One status write in the pass, and it is the refusal's own: the row the person picks up says what
  // happened, on the look that found out.
  expect(writes).toHaveLength(1);
  expect(writes[0].data.refundStatus).toBe("manual");
  expect(writes[0].data.refundProviderRefusedAt).toBeInstanceOf(Date);
  // This arm's own sentence: the provider's record could not be read, so nothing was sent and no
  // request was refused. The send refusal's note is asserted on the arm that has one, below.
  expect(writes[0].data.refundNote).toBe(PROVIDER_UNREADABLE_REFUND_NOTE);
  // And which refusal it was, in the column that carries both. The stamp alone cannot say it: the
  // send refusal writes the same stamp, so without this a reader asking "was a send refused" gets
  // the same answer on both rows - which is how this arm's row came to print the send's sentence
  // and tell the buyer `manual_refused` about a send that was never made.
  expect(writes[0].data.refundRefusalKind).toBe("refused_check");
  // Nothing in the pass writes `pending` - the state the queue does not list, and the state this row
  // used to sit in for a day.
  expect(writes.map((w: any) => w.data.refundStatus)).not.toContain("pending");
  // The write is conditional on the origin, so a row another writer moved is not overwritten.
  expect(JSON.stringify(writes[0].where)).toContain("pending");
});

it("writes a status the refund queue lists, so the row is visible on the first look", async () => {
  const deps = makeDeps();
  await settlePendingRefund(order() as any, deps as any);
  const written = statusWrites(deps)[0].data.refundStatus;
  expect(REFUND_QUEUE_LISTED_STATUSES).toContain(written);
});

it("does not overwrite the note on a second pass, because the write cannot match a manual row", async () => {
  // The row is `manual` now. The pass still issues the write - the guard is the where clause, not the
  // caller's politeness - and a store holding a manual row matches nothing, which the double answers.
  const deps = makeDeps();
  deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });
  const result = await settlePendingRefund(order({ refundStatus: "manual" }) as any, deps as any);

  expect(result.state).toBe("skipped");
  const writes = statusWrites(deps);
  expect(writes).toHaveLength(1);
  // The origins it admits are the two the sweep asks about, and `manual` is not one of them: a second
  // pass cannot reach the row this one wrote, so the note it wrote is the note that stands.
  const admitted = JSON.stringify(writes[0].where);
  expect(admitted).toContain('"pending"');
  expect(admitted).toContain('"unverified"');
  expect(admitted).not.toContain('"manual"');
  // And nobody is told a second time.
  expect(titles(deps)).toHaveLength(0);
});

it("keeps a stamp the row arrived with at the hand-over, and the note that belongs to it", async () => {
  const refusedAt = new Date(Date.now() - 3 * HOUR);
  const refusalNote = "A person already read this one and named the refusal.";
  const deps = makeDeps();
  // Old enough for the day-long hand-over arm, and carrying a stamp from an earlier episode.
  const result = await settlePendingRefund(
    order({
      updatedAt: new Date(Date.now() - 25 * HOUR),
      refundProviderRefusedAt: refusedAt,
      refundNote: refusalNote,
    }) as any,
    deps as any,
  );

  expect(result.state).toBe("manual");
  const handOver = statusWrites(deps).find((w: any) => w.data.refundStatus === "manual");
  expect(handOver).toBeTruthy();
  // Not cleared: the stamp is a provider's refusal, and deleting it is how the row lost its reason.
  expect(handOver.data.refundProviderRefusedAt).toEqual(refusedAt);
  // And the note is the refusal's own, not "nobody could confirm it for more than a day".
  expect(handOver.data.refundNote).toBe(refusalNote);
});

it("keeps a stamp the row arrived with at the unpriced hand-off, and writes both reasons", async () => {
  // The second settle arm: a row owed a refund that records no figure to price one from. It used to
  // clear the stamp on the rationale that nothing was refused here, which is true of the arm and
  // false of the row.
  const refusedAt = new Date(Date.now() - 5 * HOUR);
  const deps = makeDeps({ refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued") });
  const result = await settlePendingRefund(
    order({ refundOwedMinor: null, refundedMinor: 0, refundProviderRefusedAt: refusedAt }) as any,
    deps as any,
  );

  expect(result.state).toBe("manual");
  const write = statusWrites(deps).find((w: any) => w.data.refundStatus === "manual");
  expect(write).toBeTruthy();
  expect(write.data.refundProviderRefusedAt).toEqual(refusedAt);
  // Both facts are why this row is in the queue: the refusal came first, the missing figure after.
  expect(write.data.refundNote).toBe(
    "The payment provider refused this refund permanently, and the order records no figure a refund can be priced from, so nothing was sent: record the amount before it is settled.",
  );
});

it("keeps a stamp the row arrived with at the nothing-to-refund hand-off, and writes both reasons", async () => {
  // The third settle arm: the provider says it holds no refund for this order, so a person settles it.
  // Same clear, same row, same sentence - the stamp goes with the state this arm did not write.
  const refusedAt = new Date(Date.now() - 7 * HOUR);
  const deps = makeDeps({
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    processRefund: jest.fn().mockResolvedValue({ message: "No such refund" }),
  });
  const result = await settlePendingRefund(
    order({ refundProviderRefusedAt: refusedAt }) as any,
    deps as any,
  );

  expect(result.state).toBe("manual");
  const write = statusWrites(deps).find((w: any) => w.data.refundStatus === "manual");
  expect(write).toBeTruthy();
  expect(write.data.refundProviderRefusedAt).toEqual(refusedAt);
  // The refusal alone: this arm's own sentence says the provider has nothing to refund, which
  // contradicts a row where it refused to send one, so it is not written beside it.
  expect(write.data.refundNote).toBe(PROVIDER_REFUSED_REFUND_NOTE);
});

it("tells the buyer the provider's record could not be read, not that a refund was refused", async () => {
  const deps = makeDeps();
  await settlePendingRefund(order() as any, deps as any);

  // Not "We still owe you this refund": on a refused read nobody knows whether the money has
  // already gone back, and the sentence below disclaims exactly that claim. The title is the one
  // true of both facts, and it is the same word the order list prints for this row.
  expect(titles(deps)).toContain("Your refund needs a person");
  const said = messages(deps).join("\n");
  // The sentence this arm used to send: it says the provider refused our request, and on this arm
  // nothing was asked of it. What failed was our read of their record, which is what the buyer is
  // told now - the sentence is the arm's own, not the send refusal's.
  expect(said).toContain("could not read your payment provider's record");
  expect(said).not.toContain(HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE);
  // The sentence that was false here: the provider answered, and no sweep asks again.
  expect(said).not.toContain(REFUND_PENDING_SENTENCE);
  expect(titles(deps)).not.toContain("We are still confirming your refund");
});
