// One invariant over the guarded writes that never read their count: a guarded
// write's count is read, or the write is unconditional and says why. None of
// these is unconditional, so each block below drives the real path with the
// write made to miss - count 0, or a write that throws - and asserts what the
// system then does: what the caller is told, what the buyer or seller reads,
// whether a retry happens, and whether a person is raised.
//
// The double is the point. A fake that resolves successfully where the real
// write returns { count: 0 } leaves the zero path untested no matter what the
// suite says, so every write here is made to miss on purpose, one at a time,
// and the assertion that carries the behaviour is named in each test's comment.
//
// Rows: 596 settlePendingRefund, 597 the webhook's unattributed mark, 598
// resolveDeliveryDispute, 599 cancelOrder, 600 the recovery stamp, 601 the three
// writes in runOrderNotifications, 602 the recovery "already handled" mark, 603
// the receipt-reminder rollback.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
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
  // The cancel path claims the order and restocks in one transaction; the mock
  // runs the callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
  // mock of this module has to carry those two or every registered job throws.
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

const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => mockJobLogger }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() },
  },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

const mockProcessRefund = jest.fn();
const mockRefundAlreadyIssued = jest.fn();
const mockRefundState = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
  refundStateAtProvider: (...a: any[]) => mockRefundState(...a),
}));

import { settlePendingRefund, PROVIDER_REFUSED_REFUND_NOTE } from "../../apps/order-service/src/utils/settle-pending-refund";
import { sameNumberAsRead } from "../../apps/order-service/src/utils/order-refund-record";
import { refundableFrom } from "../../apps/order-service/src/utils/settle-pending-refund";
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The sweep's refund writes now append their order event in the same transaction as the column
// write, so a double for `deps.prisma` has to be able to open one: `recordOrderEventIn` refuses a
// handle that is neither the client nor an interactive transaction, because a two-commit write is
// the defect the append exists to remove. This wraps a partial double in that shape and adds the
// two delegates the append itself uses, so each case below still asserts only what it is about.
const txClient = (client: any) => ({
  ...client,
  $transaction: (fn: any) =>
    fn(
      asTransactionHandle({
        ...client,
        // The append keys its event on the row's version, so the writer reads the row inside this
        // transaction; a double that cannot answer that read is a fixture gap, not a missing case.
        orders: {
          // A row with no version yet: the writer's own first append takes it to 1, which is the
          // number the version write below answers with. A fixture that answers 1 to the read and 1
          // to the write makes the writer refuse a reply that is below what it computed, which is a
          // property of the fixture rather than of the path.
          findUnique: jest.fn(async () => ({ stateVersion: 0 })),
          updateMany: jest.fn(async () => ({ count: 1 })),
          ...(client.orders || {}),
        },
        order_events: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => null),
          create: jest.fn(async (args: any) => args?.data ?? {}),
        },
        $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
      }),
    ),
});


// A cash refund is handed over; a card refund appears on a statement. Both the
// cancellation and the reconcile sweep used to give a cash order the card
// sentences, so a buyer who paid cash was told a payment provider was confirming
// their refund and then told to watch a statement for 5 to 10 business days -
// an instruction that cannot be followed, because there is no provider and no
// statement. The money is owed either way; only the route was misdescribed.

describe("a cash order is told about cash", () => {
  beforeEach(() => jest.clearAllMocks());


  it("tells the admin to hand cash back, not to check a provider, when the sweep takes the row", async () => {
    const created: any[] = [];
    const deps: any = {
      // The answers the real provider module gives for a cash order.
      refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
      processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: false, message: "COD order - no payment to refund." }),
      prisma: txClient({
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
        notifications: {
          create: jest.fn(async (args: any) => { created.push(args.data); return {}; }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const result = await settlePendingRefund(
      {
        id: "order-cod",
        userId: "buyer-1",
        status: "Cancelled",
        paymentMethod: "Cash on Delivery",
        paymentIntentId: null,
        total: 100,
        updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        refundAttempts: 0,
        refundLastAttemptAt: null,
        refundStatus: "pending",
        refundedMinor: 0,
        refundOwedMinor: 10000,
        refundNote: "The buyer cancelled: the refund is with the payment provider and has not settled yet.",
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const admin = created.find((data: any) => data.receiverId === "admin-1");

    // The buyer's own sentence is pinned in refund-copy-cash-state.spec.ts, which
    // drives this same path; what this case owns is the admin notice and the row.

    // The admin: hand the cash back and record it, not "check Stripe".
    expect(admin.message).toContain("hand the cash back");
    // Converted from a negative to an exact sentence when the card wording changed: a
    // `not.toContain` on a phrase the source no longer writes cannot fail, so it stops guarding
    // anything. This pins the cash sentence itself, which is the branch this case is about.
    expect(admin.message).toBe(
      "Order order-cod was cancelled and its money was collected in cash, so there is nothing for the payment provider to refund. A person has to hand the cash back to the buyer and record it.",
    );
    expect(admin.message).not.toContain("Check Stripe");

    // The queue row says the same thing, because that is what a person reads.
    const row = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.refundStatus === "manual");
    // The guard, not only the outcome. This write refuses when the marker moved between the read
    // and the write, and the double answers `{ count: 1 }` whatever the where says - so a case that
    // asserts only the note passes with the guard deleted. Asserted through the call itself, so the
    // guard is named where the write is made rather than only where its result is read back.
    // Both clauses of this where: the status the row was read in, and the marker it was priced from.
    // Asserted by calling the two helpers, not by naming them - a name in a string would satisfy a
    // mention and prove nothing about what the write asks for.
    expect(deps.prisma.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            refundableFrom("pending", "unverified"),
            sameNumberAsRead("refundedMinor", 0),
          ]),
        }),
      }),
    );
    expect(row.data.refundNote).toContain("collected in cash");
    expect(row.data.refundNote).toBe(
      "The money for this order was collected in cash, so no payment provider will refund it; a person has to hand it back and record it.",
    );
  });

  // The other operator-facing cash branch: an order that has sat pending for more
  // than a day. It reaches a different note and a different admin message, and a
  // regression to the card wording there would leave the buyer's route described
  // wrongly on exactly the rows a person is about to pick up.
  it("carries the row's refusal kind through the day-old hand-over instead of deciding one", async () => {
    // The row arrives knowing which refusal it carries: a refused CHECK writes `refused_check` and no
    // stamp, by design. The hand-over gated the kind on the stamp, so on that row it wrote null - a
    // claim about the refusal the pass never read, erasing the only column that recorded it.
    const created: any[] = [];
    const deps: any = {
      refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
      processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: true, message: "still waiting" }),
      prisma: txClient({
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
        notifications: {
          create: jest.fn(async (args: any) => { created.push(args.data); return {}; }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const result = await settlePendingRefund(
      {
        id: "order-card-check-old",
        userId: "buyer-1",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1",
        total: 100,
        updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        refundAttempts: 0,
        refundLastAttemptAt: null,
        refundStatus: "pending",
        refundedMinor: 0,
        refundOwedMinor: 10000,
        refundNote: null,
        refundRefusalKind: "refused_check",
        refundProviderRefusedAt: null,
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const row = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.refundStatus === "manual");
    expect(row.data.refundRefusalKind).toBe("refused_check");
  });

  it("carries the row's refusal kind through the unpriced hand-over instead of deciding one", async () => {
    // The same row shape, one arm over: a refused CHECK writes the kind and no stamp, by design. This
    // arm gated the kind on the stamp too, so it wrote null for a refusal the pass had just read.
    const deps: any = {
      refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
      processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: true, message: "still waiting" }),
      prisma: txClient({
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
        notifications: {
          create: jest.fn(async () => ({})),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const result = await settlePendingRefund(
      {
        id: "order-card-check-unpriced",
        userId: "buyer-1",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1",
        total: 100,
        // Two hours old, so the day-old hand-over above does not take the row first.
        updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        refundAttempts: 0,
        refundLastAttemptAt: null,
        refundStatus: "pending",
        refundedMinor: 0,
        // No cap and no commitment: the figure this row owes cannot be priced.
        refundOwedMinor: null,
        refundNote: null,
        refundRefusalKind: "refused_check",
        refundProviderRefusedAt: null,
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    // The unpriced arm, not the send: nothing reached the provider.
    expect(deps.processRefund).not.toHaveBeenCalled();
    const row = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.refundStatus === "manual");
    expect(row.data.refundRefusalKind).toBe("refused_check");
  });

  it("carries the row's refusal kind through the nothing-to-refund hand-over instead of deciding one", async () => {
    // The third arm, on the same row shape: priced, and the provider answers that it holds no refund.
    // A refused CHECK's kind and no stamp still arrive together, and the hand-over must not rewrite
    // the kind to null because the stamp it gated on is absent.
    const deps: any = {
      refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
      // The shape the door writes: every reasonless false/false it can return is either the COD arm or
      // the `refusedAmount` arm the caller catches earlier, so a bare false/false is a fixture no
      // provider answer produces. A permanent unreadable answer is `manual: true` with its reason.
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        manual: true,
        manualReason: "provider-unreadable-permanent",
        message: "The payment provider refused this refund permanently, so nothing was sent.",
      }),
      prisma: txClient({
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
        notifications: {
          create: jest.fn(async () => ({})),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const result = await settlePendingRefund(
      {
        id: "order-card-check-nothing-to-refund",
        userId: "buyer-1",
        status: "Cancelled",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1",
        total: 100,
        updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        refundAttempts: 0,
        refundLastAttemptAt: null,
        refundStatus: "pending",
        refundedMinor: 0,
        // Priced, so the row reaches the provider and comes back with "nothing to refund".
        refundOwedMinor: 10000,
        refundNote: null,
        refundRefusalKind: "refused_check",
        refundProviderRefusedAt: null,
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    expect(deps.processRefund).toHaveBeenCalled();
    const row = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.refundStatus === "manual");
    expect(row.data.refundRefusalKind).toBe("refused_check");
    // The arm's own sentence, written at this site: calling the provider rules out the unpriced arm,
    // but only this distinguishes the arm from any future one that also calls the provider and writes
    // `manual`.
    // The row arrived carrying the refusal, so the refusal sentence is what it says - not the
    // harmless one with the refusal in brackets. Reverting `refusalHere` at the note reds this.
    expect(row.data.refundNote).toBe(PROVIDER_REFUSED_REFUND_NOTE);
    expect(row.data.refundNote).not.toContain("nothing to refund");
  });

  it("tells the admin to hand cash back on the day-old branch, not to check a provider", async () => {
    const created: any[] = [];
    const deps: any = {
      refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
      processRefund: jest.fn().mockResolvedValue({ refunded: false, pending: true, message: "still waiting" }),
      prisma: txClient({
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
        notifications: {
          create: jest.fn(async (args: any) => { created.push(args.data); return {}; }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const result = await settlePendingRefund(
      {
        id: "order-cod-old",
        userId: "buyer-1",
        status: "Cancelled",
        paymentMethod: "Cash on Delivery",
        paymentIntentId: null,
        total: 100,
        // Past the day-long hand-over, so the row becomes a person's job.
        updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        refundAttempts: 0,
        refundLastAttemptAt: null,
        refundStatus: "pending",
        refundedMinor: 0,
        refundOwedMinor: 10000,
        refundNote: null,
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const admin = created.find((data: any) => data.receiverId === "admin-1");

    const row = deps.prisma.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.refundStatus === "manual");
    expect(row.data.refundNote).toContain("not handed over within a day");
    expect(row.data.refundNote).not.toContain("payment provider");

    expect(admin.message).toContain("hand the cash back");
    expect(admin.message).not.toContain("Check Stripe");
    expect(admin.message).not.toContain("payment provider");
  });
});
