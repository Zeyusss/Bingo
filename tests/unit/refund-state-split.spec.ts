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

import { transactionView } from "../helpers/interactive-transaction-fixture";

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
import { UNVERIFIED_REFUND_ESCALATED_NOTE, UNVERIFIED_REFUND_NOTE } from "../../apps/order-service/src/utils/settle-pending-refund";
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
  // The marker the row carries, stated here because the double below stands for the same
  // document: the sweep prices its remainder from the row its own transaction reads, so a
  // row handed in with no marker and a double that answers 0 describe two different rows.
  refundSettledMinor: 0,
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
  prisma.$transaction = jest.fn(async (fn: any) => fn(transactionView(prisma)));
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


// The pin the write states, evaluated the way the server would: a where naming a figure the row no
// longer holds matches nothing. Only the shapes this write builds are read - `AND`, `OR` and a
// column compare - and anything else counts as matching, so the case cannot pass by accident on a
// clause it does not understand.
const matchesStore = (where: any, store: { refundedMinor: number }): boolean => {
  if (!where || typeof where !== "object") return true;
  if (Array.isArray(where.AND)) return where.AND.every((clause: any) => matchesStore(clause, store));
  if (Array.isArray(where.OR)) return where.OR.some((clause: any) => matchesStore(clause, store));
  if (Object.prototype.hasOwnProperty.call(where, "refundedMinor")) {
    const pinned = where.refundedMinor;
    return typeof pinned === "number" ? pinned === store.refundedMinor : true;
  }
  return true;
};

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
          // The two origins this write may move: a row already in the machine, and the
          // owed-and-unread row the sweep now selects - a cap with no status. The pair sits in an
          // AND because the marker pin below answers an absent marker with its own OR, and a second
          // top-level OR key is replaced by it rather than merged.
          AND: [
            {
              OR: [
                { refundStatus: { in: ["pending", "unverified"] } },
                { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] },
              ],
            },
            // The column this write overwrites, pinned to the figure the pass read: the clause that
            // keeps a raise landing in the window from being erased.
            { refundedMinor: 500_00 },
          ],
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
          // It carries the payment it was counted against: `recordSettledRefund` took the order id
          // and the ids and no payment, so an entry it wrote could only ever be matched by amount
          // and answered `entry_names_no_payment` - a refusal, not a match. Both callers hold the
          // order's payment, so the writer now records it, and this is the case that pins it: drop
          // the `paymentIntentId` the writer hands `settledRefundMovement` and this line reds.
          //
          // What this does not do is drive the whole loop: the claim side is pinned separately
          // (`settled-refund-movement-claim.spec.ts`, the `matchedBy: "payment"` case) and the two
          // halves are joined by the data shape - the entry this writer pushes, and the field the
          // claim reads off an entry - rather than by one case that runs the writer and then the
          // claim over its output. Saying so is worth more than a case that pretends otherwise.
          refundSettledMovements: {
            push: [
              {
                refundId: "re_succeeded",
                amountMinor: 500_00,
                landedMinor: 500_00,
                paymentIntentId: "pi_refund_state",
              },
            ],
          },
          refundOwedMinor: null,
          refundSettledIds: { push: ["re_succeeded"] },
          // The marker and a 0 base: the money is back, and the cap this clears is gone
          // in the same write, so there is no obligation left for a baseline to measure.
          refundSettledBaseMinor: 0,
          // An increment, not the figure: the row carries a marker of 0, so this write raises it
          // by what moved rather than assigning the total over whatever else has settled since.
          refundSettledMinor: { increment: 500_00 },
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
    // The only write is the transition to the state that says nobody could read this: not a close,
    // not a hand-over, and nobody told.
    const writes = statusWrites(deps);
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toMatchObject({ refundStatus: "unverified" });
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
    expect(deps.processRefund).not.toHaveBeenCalled();
  });

  // A refusal is not a decision. The send refuses a figure it cannot price, and that answer used
  // to fall through to the arm below - "the provider has nothing to refund for this order" - which
  // wrote refundStatus "manual", a note and an admin notice on the first pass. That is a person's
  // job created by a refusal rather than by money. The row is not left to loop either: this pass
  // claimed an attempt, the backoff table runs out after four, and the day-old hand-over above then
  // gives the row to a person with no cap - which the next test pins.
  it("leaves the row untouched when the figure it would move cannot be priced", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [] });
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        refusedAmount: "unreadable",
        message: "Nothing was sent: the amount this refund was asked to move cannot be priced.",
      }),
    });

    const result = await settlePendingRefund({ ...order, refundStatus: "pending" } as any, deps);

    expect(deps.processRefund).toHaveBeenCalledTimes(1);
    // Nothing written, nobody told: the row keeps the status it had, and the next pass asks again.
    // The one entry is the attempt claim, which now names the status it takes rather than writing
    // the attempt counter alone - `pending` on a row that is already pending, so the row this case
    // is about still keeps exactly the status it had. What must not appear is a decision: no
    // `manual`, no `refunded`, nothing that moves the row on the strength of a figure nobody priced.
    expect(result.state).toBe("pending");
    expect(statusWrites(deps).map((write: any) => write.data.refundStatus)).toEqual(["pending"]);
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  // The refusal path and the provider-unreadable path share one escalation. An unverified row skips
  // the attempt claim, so nothing would ever advance its backoff: without this it is re-selected
  // every thirty minutes, refused, and nobody is told. The clock is the transition event's own time.
  it("tells a person about an unverified row the send cannot price", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [] });
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        refusedAmount: "unreadable",
        message: "Nothing was sent: the amount this refund was asked to move cannot be priced.",
      }),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { seq: 1, kind: "refund_unverified", actorType: "system", at: new Date(Date.now() - 30 * HOUR), data: { amountMinor: 500_00 } },
    ]);

    const result = await settlePendingRefund(
      { ...order, refundStatus: "unverified", refundOwedMinor: null } as any,
      deps,
    );

    expect(result.state).toBe("pending");
    // Nothing about the refund's state is decided by a refusal...
    expect(statusWrites(deps)).toEqual([]);
    // ...but a person is told, which is what stops this being a silent loop.
    expect(titles(deps)).toContain("Refund could not be verified - do not settle by hand");
  });

  it("tells a person about a padded unverified row, which is the same row", async () => {
    // `alreadyUnverified` is read through `stateOf` (packages/utils/refund-in-flight.ts). Read raw,
    // "unverified " is not "unverified", the escalation returns before it reads the clock, and a row
    // that skips the attempt claim is re-selected every thirty minutes and never tells anyone.
    stripeRefunds.list.mockResolvedValue({ data: [] });
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        refusedAmount: "unreadable",
        message: "Nothing was sent: the amount this refund was asked to move cannot be priced.",
      }),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { seq: 1, kind: "refund_unverified", actorType: "system", at: new Date(Date.now() - 30 * HOUR), data: { amountMinor: 500_00 } },
    ]);

    const result = await settlePendingRefund(
      { ...order, refundStatus: "unverified ", refundOwedMinor: null } as any,
      deps,
    );

    expect(result.state).toBe("pending");
    expect(titles(deps)).toContain("Refund could not be verified - do not settle by hand");
  });

  // Written against the guard rather than through the path. The escalation is once-only because its
  // where pins the unverified note, so a row already carrying the escalated note matches nothing.
  // The double below models that pin on the row instead of answering every write with count 1 -
  // which is what the shared double does, and why dropping the pin from the code left this file
  // green. With the pin modelled, a second pass on the same row finds the note already escalated,
  // matches nothing, and tells nobody a second time.
  it("tells a person once, because the note the write pins is what stops the second notice", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [] });
    const deps = makeDeps({
      processRefund: jest.fn().mockResolvedValue({
        refunded: false,
        pending: false,
        refusedAmount: "unreadable",
        message: "Nothing was sent: the amount this refund was asked to move cannot be priced.",
      }),
    });
    deps.prisma.order_events.findMany.mockResolvedValue([
      { seq: 1, kind: "refund_unverified", actorType: "system", at: new Date(Date.now() - 30 * HOUR), data: { amountMinor: 500_00 } },
    ]);
    // The row, as the writes leave it.
    const row: { refundNote: string } = { refundNote: UNVERIFIED_REFUND_NOTE };
    deps.prisma.orders.updateMany.mockImplementation(async (arg: any) => {
      // Row 4378: the escalation's match is an EXCLUSION - every unverified row except one already
      // carrying the escalated marker - so the double refuses on the marker rather than on the plain
      // note. A double that keyed on the plain note is what made the old equality look right here and
      // left this file green when the code stopped matching rows with any other sentence.
      const isEscalation = arg?.data?.refundNote === UNVERIFIED_REFUND_ESCALATED_NOTE;
      if (!isEscalation) return { count: 1 };
      if (row.refundNote === UNVERIFIED_REFUND_ESCALATED_NOTE) return { count: 0 };
      row.refundNote = arg.data.refundNote;
      return { count: 1 };
    });

    const unverified = { ...order, refundStatus: "unverified", refundOwedMinor: null } as any;
    await settlePendingRefund(unverified, deps);
    await settlePendingRefund(unverified, deps);

    const notices = titles(deps).filter((t: string) => t === "Refund could not be verified - do not settle by hand");
    expect(notices).toHaveLength(1);
  });

  // The day-old hand-over prices what it can and nothing more. Both cases below drive a total a row
  // can actually hold: a NaN cannot arrive at all, because Prisma refuses to load a row whose Float it
  // cannot convert - so a fixture driving one proves what the mock accepts, and the field it used to
  // skip is the field this arm got wrong. A stored zero and a stored negative are both finite, so
  // "finite" was never the question: the question is whether the total prices a refund.
  it.each([
    ["a stored zero", 0],
    ["a stored negative", -250],
  ])("writes no committed figure for %s, which prices nothing", async (_label, total) => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("requires_action")] });
    const deps = makeDeps();

    const result = await settlePendingRefund(
      {
        ...order,
        refundStatus: "pending",
        total,
        refundOwedMinor: null,
        updatedAt: new Date(Date.now() - 25 * HOUR),
      } as any,
      deps,
    );

    expect(result.state).toBe("manual");
    const write = statusWrites(deps)[0];
    expect(write.data.refundStatus).toBe("manual");
    expect(write.data.refundOwedMinor).toBeNull();
    expect(write.data.refundSettledBaseMinor).toBeNull();
    // Not a reservation priced from a total that prices nothing. A negative total used to be written
    // here as a negative committed figure, which reads as money that went back.
    expect(write.data.refundedMinor).toBeUndefined();
    expect(write.data.refundNote).toContain("priced from the payment record");
  });
});

  // The interleaving nobody had driven: a raise landing between the sweep's load and this
  // settlement. `raiseRefundedMinorToTotal` increments `refundedMinor`
  // (order-refund-record.ts:1495, called from orders.ts:2950 and :8336), and this write sets the
  // column absolutely from the figure it loaded - so without the pin the raise is erased and the
  // order records less than it owes. The double evaluates the pin the way the server would: a where
  // that names a figure the row no longer holds matches nothing.
  it("refuses the settlement when another writer raises refundedMinor in the window", async () => {
    stripeRefunds.list.mockResolvedValue({ data: [refundAt("succeeded")] });
    const deps = makeDeps();
    let store = { refundedMinor: 500_00 };
    // Only the settlement's own write is raced: the earlier claims in the flow answer as they
    // always did, so the case is about this write and not about the ones before it.
    deps.prisma.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.refundStatus !== "refunded") return { count: 1 };
      // The other writer, between this pass's read and its write.
      store = { refundedMinor: 700_00 };
      return matchesStore(args?.where, store) ? { count: 1 } : { count: 0 };
    });

    const result = await settlePendingRefund(order as any, deps);

    // Refused, not written with the stale figure: the row keeps the raised number, no notice goes
    // out, and the next pass reads the figure it finds. Without the pin the write lands, the raise
    // is erased and this run answers "refunded" over money it did not record.
    expect(result.state).not.toBe("refunded");
    expect(store.refundedMinor).toBe(700_00);
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });
