// The refund sweep asked the provider one question and acted on the answer as if
// it were two. "Is a refund live?" counts one the provider is still moving,
// which is the right answer for "may I issue another refund" and the wrong one
// for "has the buyer's money come back". It wrote "refunded" on the second
// answer, told the buyer their money had been returned, and closed the row - so
// nothing looked again at a refund that can still fail at the provider.
//
// What is mocked here: the Stripe client (refund list and create, plus the
// intent read the refund body makes), the prisma client, and the modules the
// order-lifecycle job imports at load time. The functions under test -
// refundAlreadyIssued, refundStateAtProvider and settlePendingRefund - are the
// real ones, so the split runs here the way it runs in the sweep.

jest.mock("stripe", () => {
  const refunds = { list: jest.fn(), create: jest.fn() };
  const paymentIntents = { retrieve: jest.fn() };
  const Ctor: any = jest.fn(() => ({ refunds, paymentIntents }));
  Ctor.__m = { refunds, paymentIntents };
  return { __esModule: true, default: Ctor };
});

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

import Stripe from "stripe";
import {
  refundAlreadyIssued,
  refundReadingAtProvider,
  refundStateAtProvider,
  refundAtProvider,
} from "../../apps/order-service/src/utils/processRefund";
import { settlePendingRefund } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { refundedSettledTitle } from "../../packages/utils/refund-copy";

process.env.STRIPE_SECRET_KEY = "sk_test_refund_state";

const stripeRefunds = (Stripe as any).__m.refunds;
const stripeIntents = (Stripe as any).__m.paymentIntents;

const HOUR = 60 * 60 * 1000;
const orderId = "order-1";
const order = {
  id: orderId,
  userId: "user-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_refund_state",
  total: 500,
  updatedAt: new Date(Date.now() - 20 * 60 * 1000),
  refundAttempts: null,
  refundLastAttemptAt: null,
  refundedMinor: 500_00,
  refundOwedMinor: 500_00,
};

const refundAt = (status: string) => ({
  id: `re_${status}`,
  amount: 500_00,
  status,
  metadata: { orderId },
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  // One commit for the status and the reversal: see the note in reconcile-refunds.spec.ts.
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
  const prisma: any = {
    orders: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // The write's own transaction re-reads the two id lists before it raises, so the double
      // has to answer that read. A row with neither list is the ordinary shape. The version, the
      // snapshot and the marker are what the order-event append reads in the same transaction: it
      // states the figure the marker landed on against the order's own total.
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
    // The append writes the order's log and moves its version with one server-side statement.
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    $runCommandRaw: jest.fn().mockResolvedValue({ value: { stateVersion: 2 } }),
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return {
    prisma,
    // The real checks, not mocks: the bug was in how the two answers were
    // combined, so the combination is what these tests run.
    refundAlreadyIssued,
    // The sweep reads the state with the refund ids it was decided from; the flattened reader
    // below is what every other caller asks.
    refundStateAtProvider: refundAtProvider,
    processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." }),
    logger: { info: jest.fn(), error: jest.fn() },
    ...overrides,
  };
};

const statusWrites = (deps: any) =>
  deps.prisma.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((arg: any) => arg.data?.refundStatus);

const titles = (deps: any) =>
  deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.title);

beforeEach(() => {
  jest.clearAllMocks();
  stripeIntents.retrieve.mockResolvedValue({ transfer_data: null, application_fee_amount: 0 });
  stripeRefunds.create.mockResolvedValue({ id: "re_repair", status: "pending" });
});

describe("refundAlreadyIssued keeps answering 'may I issue another'", () => {
  it.each(["succeeded", "pending", "requires_action"])(
    "counts a %s refund for this order as money already returned",
    async (status) => {
      // A second refund on top of any of these pays the buyer twice, so this
      // question must keep counting a refund the provider is still moving.
      stripeRefunds.list.mockResolvedValue({ data: [refundAt(status)] });
      await expect(refundAlreadyIssued(order)).resolves.toBe("issued");
    },
  );

  it.each(["failed", "canceled"])(
    "does not count a %s refund, and the repair path sends one",
    async (status) => {
      stripeRefunds.list.mockResolvedValue({ data: [refundAt(status)] });
      // The question never sends, with or without an argument: the repair block it used to reach
      // is deleted, and the sweep's own send path is where a retry happens.
      await expect(refundAlreadyIssued(order)).resolves.toBe("not-issued");
      expect(stripeRefunds.create).not.toHaveBeenCalled();
    },
  );
});

describe("refundStateAtProvider answers 'is the money back'", () => {
  it.each([
    ["succeeded", "succeeded"],
    ["pending", "inflight"],
    ["requires_action", "inflight"],
    ["failed", "none"],
    ["canceled", "none"],
  ])("reads a %s refund as %s", async (status, expected) => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt(status)] });
    await expect(refundStateAtProvider(order)).resolves.toBe(expected);
  });

  it("says none when the intent carries no refund at all", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [] });
    await expect(refundStateAtProvider(order)).resolves.toBe("none");
  });

  it("says unknown when the provider cannot be read", async () => {
    stripeRefunds.list.mockRejectedValue(new Error("stripe down"));
    await expect(refundStateAtProvider(order)).resolves.toBe("unknown");
  });

  it("says unknown for a partial refund of the order's share", async () => {
    // 200 of 500 back is neither paid nor on its way: a person has to look. The string view
    // keeps saying that - six callers ask only "is the money back", and none of them may
    // start acting differently because the classification got finer.
    stripeRefunds.list.mockResolvedValue({
      data: [{ id: "re_part", amount: 200_00, status: "succeeded", metadata: { orderId } }],
    });
    await expect(refundStateAtProvider(order)).resolves.toBe("unknown");
  });

  // Row 1196. The same shape, read with its amount instead of flattened: the provider holds
  // 200.00 of the order's 500.00, so the clear can say so rather than saying the provider's
  // figure could not be established.
  it("reads a settled partial as partial, with the amounts the provider holds", async () => {
    stripeRefunds.list.mockResolvedValue({
      data: [{ id: "re_part", amount: 200_00, status: "succeeded", metadata: { orderId } }],
    });
    await expect(refundReadingAtProvider(order)).resolves.toEqual({
      state: "partial",
      refundIds: ["re_part"],
      settledMinor: 200_00,
      liveMinor: 200_00,
      expectedMinor: 500_00,
    });
  });

  it("separates a settled partial from money that is still moving", async () => {
    stripeRefunds.list.mockResolvedValue({
      data: [
        { id: "re_paid", amount: 100_00, status: "succeeded", metadata: { orderId } },
        { id: "re_moving", amount: 100_00, status: "pending", metadata: { orderId } },
      ],
    });
    await expect(refundReadingAtProvider(order)).resolves.toEqual({
      state: "partial",
      refundIds: ["re_paid", "re_moving"],
      settledMinor: 100_00,
      liveMinor: 200_00,
      expectedMinor: 500_00,
    });
  });

  // Row 1190. The five situations that shared one "unknown" are separated here, because the
  // clear's sentence to an operator depends on which one it was.
  it("classifies a failed read, a rail with no listing and a missing intent apart", async () => {
    stripeRefunds.list.mockRejectedValue(new Error("stripe down"));
    await expect(refundReadingAtProvider(order)).resolves.toEqual({
      state: "unaskable",
      why: "provider_read_failed",
    });

    await expect(
      refundReadingAtProvider({ ...order, paymentMethod: "Paymob" }),
    ).resolves.toEqual({ state: "unaskable", why: "rail_without_a_refund_listing" });

    await expect(
      refundReadingAtProvider({ ...order, paymentIntentId: null }),
    ).resolves.toEqual({ state: "unaskable", why: "no_payment_intent" });
  });

  it("classifies an answer it cannot attribute apart from a question it could not put", async () => {
    // A live refund with no order id on it: the provider answered, and the answer may be
    // another order's money. Not an outage, and not this order's refund either.
    stripeRefunds.list.mockResolvedValue({
      data: [{ id: "re_hand", amount: 100_00, status: "succeeded", metadata: {} }],
    });
    await expect(refundReadingAtProvider(order)).resolves.toEqual({
      state: "unattributable",
      why: "refund_carries_no_order_id",
    });

    // Attempts exist, none matches this order, and there is no total to measure them
    // against: nothing can be tied to the row.
    stripeRefunds.list.mockResolvedValue({
      data: [{ id: "re_other", amount: 300_00, status: "failed", metadata: {} }],
    });
    await expect(
      refundReadingAtProvider({ ...order, total: undefined }),
    ).resolves.toEqual({ state: "unattributable", why: "no_order_total" });
  });
});

describe("settlePendingRefund only closes the order on money that is back", () => {
  it("keeps the row pending while the provider has not paid the refund out", async () => {
    // The bug: requires_action was live, so the sweep wrote "refunded", told the
    // buyer their money had been returned, and took the row out of the sweep.
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("requires_action")] });
    const deps = makeDeps();

    const result = await settlePendingRefund(order as any, deps);

    expect(result.state).toBe("pending");
    expect(statusWrites(deps)).toEqual([]);
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
    // Nothing is issued on top of a refund that is already live.
    expect(deps.processRefund).not.toHaveBeenCalled();
  });

  it("keeps the row pending for a pending refund too", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("pending")] });
    const deps = makeDeps();

    const result = await settlePendingRefund(order as any, deps);

    expect(result.state).toBe("pending");
    expect(statusWrites(deps)).toEqual([]);
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("hands a refund that never paid out to a person after a day", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("requires_action")] });
    const deps = makeDeps();

    const result = await settlePendingRefund(
      { ...order, updatedAt: new Date(Date.now() - 25 * HOUR) } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    expect(statusWrites(deps)).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ refundStatus: "manual", refundOwedMinor: 500_00 }),
      }),
    ]);
    expect(titles(deps)).toEqual([
      "Cancelled order refund needs manual settling",
      // The buyer's notice used to read "We could not refund this order
      // automatically", which describes the failure rather than what is still
      // owed. The bell also clipped the body to two lines, so the reassurance at
      // the end of the sentence was never shown.
      "We still owe you this refund",
    ]);
  });

  it("still closes the order and tells the buyer when the provider has paid", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("succeeded")] });
    const deps = makeDeps();

    const result = await settlePendingRefund(order as any, deps);

    expect(result.state).toBe("refunded");
    expect(statusWrites(deps)).toEqual([
      // Settled: the reservation and the claim's note do not outlive the refund.
      {
        // Widened with the state: a row whose provider could not be read is still a
        // refund the sweep is asking about, and when the provider answers "settled"
        // this write is the one that closes it. Keyed on "pending" alone it would
        // have refused an unverified row and left it stuck in a state that no longer
        // matched what the provider said.
        where: {
          id: orderId,
          refundStatus: { in: ["pending", "unverified"] },
          // No list condition here: the sweep records which refund it counted, and refuses one
          // the row already counts or already reported failed in code, from the row it loaded.
          // A where clause cannot say it - Prisma's "does not contain" filter excludes a
          // document whose list field is absent, and an omitted String[] is absent, not empty.
          //
          // The marker is pinned, though: the movement this write appends names the figure it
          // lands on, so a marker that moved in between makes the write miss instead of recording
          // an entry the row has left behind. This row carries 0, so the pin is that number.
          refundSettledMinor: 0,
        },
        data: {
          refundStatus: "refunded",
          refundedMinor: 500_00,
          // The movement this write counted, in the one shape a later failure can match on.
          // It carries the payment it was counted against too, and here that is null: this write
          // counts exactly one named refund, so the entry's identity is the provider's refund id
          // and no payment is recorded beside it. An id-less entry is the one that needs the
          // payment, and this helper is handed the order id and the ids rather than the row, so
          // it has none to record - a release of such an entry refuses rather than guessing.
          refundSettledMovements: {
            push: [
              { refundId: "re_succeeded", amountMinor: 500_00, landedMinor: 500_00, paymentIntentId: null },
            ],
          },
          refundOwedMinor: null,
          refundSettledIds: { push: ["re_succeeded"] },
          // The marker and a 0 base: the money is back, and the cap this clears is gone
          // in the same write, so there is no obligation left for a baseline to measure.
          refundSettledBaseMinor: 0,
          refundSettledMinor: 500_00,
          refundSettledAt: expect.any(Date),
          refundNote: null,
        },
      },
    ]);
    expect(titles(deps)).toEqual([refundedSettledTitle()]);
  });

  it("does not close the order when the provider cannot say whether it paid", async () => {
    stripeRefunds.list.mockRejectedValue(new Error("stripe down"));
    const deps = makeDeps();

    const result = await settlePendingRefund(order as any, deps);

    expect(result.state).toBe("pending");
    expect(statusWrites(deps)).toEqual([]);
    expect(deps.processRefund).not.toHaveBeenCalled();
  });
});
