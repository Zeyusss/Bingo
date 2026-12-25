// A late payment on a session the buyer already replaced: the whole intent is
// refunded, so every order in the session is cancelled, not only the abandoned.
import { transactionView } from "../helpers/interactive-transaction-fixture";

const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), hget: jest.fn(), hset: jest.fn() },
}));

import { unset } from "@packages/libs/mongo/unset";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
// A row carrying the version the write lands on. An empty `{ value: {} }` is a row with no
// version - the state the write exists to remove - and the writer now refuses it.
    $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn() },
    productAnalytics: { upsert: jest.fn() },
    userAnalytics: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));

// The append is stubbed the way the sibling spec for this family stubs it: the note is an
// `order_events` row, and the interactive-transaction view this file builds is not a client the
// writer accepts. Everything else in the module stays real, so the claim's own append still behaves.
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-events"),
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." }),
  refundAlreadyIssued: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

// The line an operator reads, kept where a case can see it: a failure path that is asserted only by
// "the request still answered" cannot tell a logged refusal from a swallowed one.
const mockLogLines: any[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn((line: any) => mockLogLines.push(String(line))),
    debug: jest.fn(),
  }),
}));

import { providerCloseNeedsNoRefundRecord } from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";
import { processRefund } from "../../apps/order-service/src/utils/processRefund";
import { recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";

/** The obligation's guard: any status the record after the send would still price. */
const NOTHING_SETTLED_ELSEWHERE = {
  OR: [
    { refundStatus: null },
    { refundStatus: { isSet: false } },
    { refundStatus: { notIn: ["refunded", "disputed", "manual_pending"] } },
  ],
};
/**
 * The close's guard, through the shared function rather than a copy of its document: no record at
 * all, or the pending record this run's own obligation wrote on a row carrying no figure. The
 * guard's own shape is pinned in provider-refund-yields-to-a-case-owned-row.spec.ts; here it is
 * the claim's document that matters.
 */
const claimGuard = (writtenBy: string) =>
  providerCloseNeedsNoRefundRecord(writtenBy as unknown as RefundWriterIdentity);
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";
import redis from "@packages/libs/redis";
import { RECONCILIATION_QUEUE_KEY } from "../../apps/order-service/src/utils/reconciliation-queue";
import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import { createOrder } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const cache = redis as any;

const order = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  status: "pending_payment",
  userId: "user-1",
  total: 200,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: null,
  items: [{ productId: "product-1", quantity: 2, price: 100, selectedOptions: {} }],
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: "{}" } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: {
      object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } },
    },
  });
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([order]);
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.$transaction.mockImplementation((work: any) => work(transactionView(db)));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({ id: "redemption-1" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.findMany.mockResolvedValue([{ id: "product-1", title: "Mug" }]);
  db.productAnalytics.upsert.mockResolvedValue({});
  db.userAnalytics.findUnique.mockResolvedValue(null);
  db.userAnalytics.create.mockResolvedValue({});
  db.shops.findMany.mockResolvedValue([]);
  db.users.findFirst.mockResolvedValue(null);
  db.notifications.create.mockResolvedValue({});
});


const pending = { ...order, id: "order-p", status: "pending_payment", total: 200 };
const abandoned = { ...order, id: "order-a", status: "abandoned", total: 50, shopId: "shop-2" };

const activeSession = (value: string | null) =>
  cache.get.mockImplementation(async (key: string) =>
    key === "payment-session-user:user-1" ? value : null,
  );

describe("payment succeeded on a replaced session", () => {
  it("cancels a pending_payment order next to an abandoned one and refunds once", async () => {
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    const { res } = await run();

    expect(processRefund).toHaveBeenCalledTimes(1);
    // The refund carries a real order id so the reconcile job can find it.
    expect((processRefund as jest.Mock).mock.calls[0][0].id).toBe("order-p");
    const writes = db.orders.updateMany.mock.calls.map((c: any) => c[0]);
    // The obligation first, one write per order, before the send: pending and the figure owed, on a
    // row that carries no refund record yet. Without it a cancel inside the send's window reads the
    // row as an unpaid order and closes it with the refund lost.
    expect(writes.slice(0, 2).map((c: any) => c.where)).toEqual([
      { id: "order-p", status: "pending_payment", AND: [NOTHING_SETTLED_ELSEWHERE] },
      { id: "order-a", status: "abandoned", AND: [NOTHING_SETTLED_ELSEWHERE] },
    ]);
    writes.slice(0, 2).forEach((c: any) => expect(c.data.refundStatus).toBe("pending"));
    // One identity per obligation call, written with the record and handed to the close that
    // follows it. That is what lets the claim accept its own writer without accepting anyone
    // else's pending record, so it is asserted here rather than left implicit.
    const writer = writes[0].data.refundWriterId;
    expect(typeof writer).toBe("string");
    expect(writes[1].data.refundWriterId).toBe(writer);
    // Then the claim that closes each order and records the outcome.
    // The close carries the refund guard now: a row that already holds a refund record is not
    // the row this close pays. The order targeting is still pinned by `id` and `status`, and the
    // guard is asserted as its own clause rather than absorbed into a loosened matcher.
    // The settled marker is pinned to the figure this request read, so a refund landing between
    // that read and this write cannot have moved it. The fixture's orders carry no marker, which
    // is why the pin reads as the absent-column arm - and that is the arm a fresh row takes.
    expect(writes.slice(2, 4).map((c: any) => c.where)).toEqual([
      { id: "order-p", status: "pending_payment", AND: [claimGuard(writer), unset("refundSettledMinor")] },
      { id: "order-a", status: "abandoned", AND: [claimGuard(writer), unset("refundSettledMinor")] },
    ]);
    // And no sweep: the claim closed both orders, so there is nothing left for the reclaim to do
    // with them. It used to ask anyway - its where can only match an `abandoned` row and the claim
    // has just written `Cancelled` - so it lost by construction, re-read the row, and read the
    // record this same run had written back as someone else's, noting the refund a second time on
    // the log. The sweep still runs for an order the cron moves between the read and the claim;
    // that order is not in `claimedIds`, and the case below drives it.
    expect(writes.slice(4)).toEqual([]);
    writes.slice(2).forEach((c: any) => expect(c.data.status).toBe("Cancelled"));
    expect(res.status).toHaveBeenCalledWith(200);
    // Only the order still holding stock releases it.
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    expect((releaseReservation as jest.Mock).mock.calls[0][0].items).toEqual([
      { productId: "product-1", quantity: 2 },
    ]);
  });

  // Row 583. A refunding case decision leaves an order in pending_payment or abandoned with
  // the refund written on it, so the status filter does not keep it out of this path. The
  // refund below is of the whole intent: it must not be asked for. The assertion is that the
  // provider is never called, not that some response came back, because a refusal after the
  // provider call is worse than none.
  it.each([
    ["a hand payout waiting", { refundStatus: "manual_pending", refundOwedMinor: 20000 }],
    ["a hand payout not started", { refundStatus: "manual", refundOwedMinor: 20000 }],
    ["a refund the provider is retrying", { refundStatus: "pending", refundedMinor: 20000 }],
    ["a refund already settled", { refundStatus: "refunded", refundedMinor: 20000 }],
    ["a bank dispute", { refundStatus: "disputed" }],
    ["an amount refunded with no status", { refundedMinor: 5000 }],
  ])("refunds nothing and closes nothing over %s", async (_name, record) => {
    db.orders.findMany.mockResolvedValue([{ ...pending, ...record }, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    const { res } = await run();

    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(releaseReservation).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "A payment would refund money already dealt with",
        message: expect.stringContaining("order-p"),
        receiverId: "admin-1",
      }),
    });
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("tells the buyer what the intent actually refunded", async () => {
    constructEvent.mockReturnValue({
      id: "evt_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_1",
          amount_received: 27500,
          metadata: { sessionId: "session-1", userId: "user-1" },
        },
      },
    });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    expect(JSON.stringify((sendEmail as jest.Mock).mock.calls)).toContain("275");
  });

  it("refunds when only pending_payment orders remain and a newer live session exists", async () => {
    db.orders.findMany.mockResolvedValue([pending]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    expect(processRefund).toHaveBeenCalledTimes(1);
    // The obligation before the send, then the claim that closes the order.
    expect(db.orders.updateMany.mock.calls[0][0].where).toEqual({
      id: "order-p",
      status: "pending_payment",
      AND: [NOTHING_SETTLED_ELSEWHERE],
    });
    const writer = db.orders.updateMany.mock.calls[0][0].data.refundWriterId;
    expect(typeof writer).toBe("string");
    expect(db.orders.updateMany.mock.calls[1][0].where).toEqual({
      id: "order-p",
      status: "pending_payment",
      // The close's own guard: it pays nobody when the row holds a record this run did not write,
      // and it accepts the pending record the obligation above wrote by that identity - plus the
      // settled marker pinned to the figure this request read, which for this row is absent.
      AND: [claimGuard(writer), unset("refundSettledMinor")],
    });
  });

  it("completes a pending order normally when the pointer is this session", async () => {
    db.orders.findMany.mockResolvedValue([pending]);
    activeSession("session-1");

    await run();

    expect(processRefund).not.toHaveBeenCalled();
  });

  it("checks the newer session really holds a live order", async () => {
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    await run();
    expect(db.orders.findFirst).toHaveBeenCalledWith({
      where: { sessionId: "session-2", status: { notIn: ["abandoned", "Cancelled"] } },
      select: { id: true },
    });
  });

  it("does not email a pending refund as one we could not confirm", async () => {
    // The replaced-session arm is the third caller of this email, and the one a fix
    // written from the audit's two call sites would miss.
    (processRefund as jest.Mock).mockResolvedValue({
      refunded: false,
      pending: true,
      message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
    });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    const call = (sendEmail as jest.Mock).mock.calls.find(
      (c: any[]) => c[2] === "order-out-of-stock-refund",
    );
    expect(call[3]).toEqual(
      expect.objectContaining({ refunded: false, refundPending: true, refundLine: "Being processed" }),
    );
  });

  it("does not email a hand refund as one that is being retried", async () => {
    (processRefund as jest.Mock).mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      message: "No paymentIntentId on record — process refund manually in Stripe dashboard.",
    });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    const call = (sendEmail as jest.Mock).mock.calls.find(
      (c: any[]) => c[2] === "order-out-of-stock-refund",
    );
    expect(call[1]).toBe("Your Bingo order was cancelled, refund to be paid by hand");
    expect(call[3]).toEqual(
      expect.objectContaining({ refunded: false, refundManual: true, refundLine: "Still owed" }),
    );
  });

  it("does not treat the payment as replaced when the newer session has no live order", async () => {
    db.orders.findMany.mockResolvedValue([abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue(null);

    await run();

    expect(processRefund).not.toHaveBeenCalled();
  });
});

// The marker, at both closes this path writes. refundRecord(true, total) records the
// outcome and the committed figure and no settled marker, and caseHandRefundPrice
// refuses that shape as unprovable - so a hand payout on one of these orders was
// refused rather than priced, and the buyer's page had no settled figure to read.
describe("a refund record that lands between the gate read and the claim", () => {
  // This describe installs implementations rather than queued values, and the reset this file uses
  // is `jest.clearAllMocks()` - jest's, which clears CALLS and keeps IMPLEMENTATIONS. The property
  // belongs to that call, not to this file: change the shared hook to `resetAllMocks` and this trap
  // goes away, which is why the sentence names the jest behaviour rather than the file. Without this afterEach the
  // doubles leak into every case below and refuse the claims they expect to succeed, which is what
  // made three of them fail while passing alone. `resetAllMocks` on the file's own hook would work
  // too, and it re-opens every case in the file; this scopes the reset to the describe that needs it.
  afterEach(() => {
    db.orders.updateMany.mockReset();
    db.orders.findUnique.mockReset();
  });

  // The window the claims exist for. The gate at `refuseRefundOverMoneyOnRecord` reads the session's
  // orders before the provider is asked, so a record written after that read and before the claim
  // makes the claim match nothing while the row in hand still reads clean. The refusal used to ask
  // the stale row and skip the note, which left the provider's money moved and nothing said about
  // it - the one window where the note could fire was the one window that stayed silent.
  //
  // The doubles answer by what they are GIVEN, not by which call they are on: the obligation write
  // carries the pending record, the close carries `status: "Cancelled"`, and the re-read asks by id.
  const claimRefusesAndTheRowCarries = (carrying: any) => {
    db.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.status === "Cancelled" ? { count: 0 } : { count: 1 },
    );
    db.orders.findUnique.mockImplementation(async (args: any) => ({
      id: args?.where?.id,
      status: "pending_payment",
      total: 200,
      refundStatus: args?.where?.id === "order-p" ? carrying : null,
      stateVersion: 1,
      stateProjection: null,
      lastEventAt: null,
    }));
  };

  const append = recordOrderEventOnly as unknown as jest.Mock;
  // The note is identified by what it carries rather than by how many appends happened: the claim's
  // own event is appended too, and a count would pass on the wrong one.
  const notedRows = () =>
    append.mock.calls
      .map((call: any) => call[1])
      .filter((event: any) => event?.data?.refundStatusAsRead === "manual_pending");

  it("notes the refund the claim refused, on the row the claim met", async () => {
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    claimRefusesAndTheRowCarries("manual_pending");

    await run();

    // The provider moved the money, the row kept the case's figure, and the run that lost the claim
    // left the sentence a person needs. Without the re-read this is zero, which is the defect.
    const noted = notedRows();
    expect(noted).toHaveLength(1);
    expect(noted[0].orderId).toBe("order-p");
    // The kind follows what the provider did, and this fixture's provider answer is unknown, so the
    // note is `refund_committed` rather than `refund_settled`. The expectation was wrong, not the
    // product.
    expect(noted[0].kind).toBe("refund_committed");
    // The ARM, named. The note carries no `arm` field - the arm lives in the discriminator - so this
    // is the assertion that says which of the two sites noted. Without it this case stays green when
    // EITHER site's guard is reverted alone, because the pair masks each other: the claim notes and
    // the reclaim's note is skipped, or the claim is silent and the reclaim speaks. A case that stays
    // green when half of a duplicated pair is broken is aimed one level off the thing it names.
    expect(noted[0].discriminator).toContain(":replaced-session-owned-elsewhere");
    expect(noted[0].discriminator).not.toContain("reclaim");
    expect(noted[0].data.note).toContain("manual_pending");
  });

  it("answers the request and logs when the re-read throws", async () => {
    // "A failed re-read costs the note, not the request" is a claim about a catch block, and nothing
    // drove it. This makes the re-read throw and asserts both halves: the handler still answers, and
    // the line an operator reads is written.
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    db.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.status === "Cancelled" ? { count: 0 } : { count: 1 },
    );
    mockLogLines.length = 0;
    // Thrown only for the re-read's own select - the seven fields `rowTheClaimMet` reads, figures
    // included, because the detector reads them - because
    // `findUnique` is also how the event writer reads the row it is about to append to, and a double
    // that throws for everything would be testing a broken transaction rather than this catch.
    db.orders.findUnique.mockImplementation(async (args: any) => {
      const keys = Object.keys(args?.select ?? {}).sort().join(",");
      if (keys === "id,refundOwedMinor,refundSettledMinor,refundStatus,refundWriterId,refundedMinor,status,total") {
        throw new Error("connection reset");
      }
      return {
        id: args?.where?.id,
        status: "pending_payment",
        total: 200,
        refundStatus: null,
        stateVersion: 1,
        stateProjection: null,
        lastEventAt: null,
      };
    });

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(notedRows()).toEqual([]);
    expect(mockLogLines.join(" | ")).toContain("could not be re-read");
  });

  it("says nothing when the row the claim met carries no refund record either", async () => {
    // The claim also loses when the status or the settled marker moved, and a line on every one of
    // those turns a silent window into a noisy one. Only a record the run could not see is worth a
    // sentence, so a clean re-read is silent.
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    claimRefusesAndTheRowCarries(null);

    await run();

    expect(notedRows()).toEqual([]);
  });
});

describe("what the replaced-session close writes about the money", () => {
  const closedWrites = () =>
    db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((call: any) => call?.data?.status === "Cancelled");

  it.each([
    ["lost reply", new Error("connection reset"), "unverified"],
    ["failed answer", Object.assign(new Error("provider failed"), { providerRefusal: "failed" }), "pending"],
    ["cancelled answer", Object.assign(new Error("provider cancelled"), { providerRefusal: "cancelled" }), "pending"],
  ])("closes a replaced session after a %s on the right refund rail", async (_, error, status) => {
    (processRefund as jest.Mock).mockRejectedValueOnce(error);
    db.orders.findMany.mockResolvedValue([pending]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    expect(processRefund).toHaveBeenCalledTimes(1);
    const writes = db.orders.updateMany.mock.calls.map(([write]: any) => write);
    const obligations = writes.filter((write: any) => write.data.refundWriterId);
    expect(obligations).toHaveLength(1);
    expect(obligations[0].data).toMatchObject({ refundStatus: "pending", refundedMinor: 200_00 });
    expect(closedWrites()).toHaveLength(1);
    expect(closedWrites()[0].data.refundStatus).toBe(status);
    const refundFacts = (recordOrderEventOnly as unknown as jest.Mock).mock.calls.map(([, event]) => event);
    if (status === "unverified") {
      expect(closedWrites()[0].data).not.toHaveProperty("refundedMinor");
      expect(closedWrites()[0].data.refundNote).toContain("Ask the provider again before settling anything by hand");
      expect(refundFacts).toEqual([expect.objectContaining({
        kind: "refund_unverified",
        orderId: pending.id,
        discriminator: "replaced-session-close-unverified",
        position: "rowVersion",
        at: expect.any(Date),
      })]);
      const notice = (sendEmail as jest.Mock).mock.calls.find((call) => call[2] === "order-out-of-stock-refund");
      expect(notice?.[1]).toBe("Your Bingo order was cancelled, refund being confirmed");
      expect(notice?.[3]).toMatchObject({ refunded: false, refundManual: false, refundLine: "Not confirmed yet" });
    } else {
      expect(refundFacts).toEqual([]);
      expect(closedWrites()[0].data.refundedMinor).toBe(200_00);
    }
  });

  it("does not acknowledge a close if its unverified refund fact was not appended", async () => {
    (processRefund as jest.Mock).mockRejectedValueOnce(new Error("connection reset"));
    (recordOrderEventOnly as unknown as jest.Mock).mockResolvedValueOnce({ count: 0, seq: null });
    db.orders.findMany.mockResolvedValue([pending]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    const { res, next } = await run();

    expect(recordOrderEventOnly).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "refund_unverified" }));
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("could not record unverified refund") }));
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("writes the settled figure with the status, once per order the claim closed", async () => {
    // Stated here rather than inherited: a case above leaves the provider answering
    // "pending", and this one is about the arm where it answered that the money moved.
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    // Two orders, two closes each: the claim and the sweep for an order the cron
    // abandoned between the read and that claim.
    expect(
      closedWrites().map((w: any) => [
        w.where.id,
        w.data.refundStatus,
        w.data.refundedMinor,
        w.data.refundSettledMinor,
        w.data.refundSettledBaseMinor,
      ]),
    ).toEqual([
      ["order-p", "refunded", 200_00, 200_00, 0],
      ["order-a", "refunded", 50_00, 50_00, 0],
    ]);
    closedWrites().forEach((w: any) => expect(w.data.refundSettledAt).toBeInstanceOf(Date));
  });

  // The column moved and the log did not hear about it: the close said the refund settled and the
  // order's own history carried no `refund_settled`, so a person reading the log saw a figure with
  // no movement behind it. The append is the event, and its amount is the marker's increment rather
  // than the figure the row now holds.
  //
  // What this case would see without the append: nothing at all - `settled` is empty, which is the
  // state every one of these closes was in before it - so the assertion is on the movement, not on
  // the close having happened.
  const settledAppends = () =>
    (recordOrderEventOnly as unknown as jest.Mock).mock.calls
      .map((call: any) => call[1])
      .filter((event: any) => event?.kind === "refund_settled");

  it("appends the settled movement once per order, and leaves no owned-elsewhere note", async () => {
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    const settled = settledAppends();
    // Two orders, so no refund id is this order's own share and the discriminator falls back to the
    // figures the write moved - which is why the two are told apart by their amounts.
    expect(settled.map((e: any) => [e.data.amountMinor, e.data.full, e.data.refundKey])).toEqual([
      [200_00, true, null],
      [50_00, true, null],
    ]);
    // One movement, one event: the reclaim used to append the same money again through the
    // owned-elsewhere note, and the fold sums `refund_settled` amounts, so the delivery's refund
    // landed on the log twice. The note is asserted absent rather than the count alone, because a
    // count of two would also pass if both events were the note.
    expect(settled.filter((e: any) => String(e.discriminator ?? "").endsWith("-owned-elsewhere"))).toEqual([]);
    // One fact, one event: a second run writes the same discriminator, which is what makes the log's
    // own unique key refuse it rather than the caller's care.
    expect(new Set(settled.map((e: any) => e.discriminator))).toEqual(
      new Set(["provider-refund:raise:20000:20000", "provider-refund:raise:5000:5000"]),
    );
  });

  // The other direction, and the one no arm case covered: a row that already carries a marker is
  // refused by the claim rather than closed. `providerCloseNeedsNoRefundRecord` drops the
  // own-obligation arm on any of the three figures, leaving only `noRefundRecordClause()`, so a row
  // holding `refundSettledMinor` matches neither the claim nor the sweep. The movement still reaches
  // the log - the note is what says the provider sent the money back - and the close's own append
  // must not, because nothing was written.
  //
  // The double answers by the write's data rather than by the constant `{ count: 1 }` this file's
  // hook installs - and for the close writes that means it answers 0. The old case answered 1 where
  // the truth was 0; this one answers 0 where the truth is 0. What it proves: given the close loses,
  // no append lands and exactly one note does. What it cannot prove: that the close loses in
  // production - that comes from reading `providerCloseNeedsNoRefundRecord` and
  // `noRefundRecordClause()` against this fixture, which the comment above does and no test does.
  //
  // And "no append landed" is not "no close landed": a double records the write it was asked for, so
  // the row not being closed is not assertable at this level at all. The trade is deliberate - the
  // fold sums `refund_settled` amounts, and the append is what the log reads.
  it("notes a row that already carries a marker instead of closing it, and appends nothing", async () => {
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([{ ...pending, refundSettledMinor: 120_00 }]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    db.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.status === "Cancelled" ? { count: 0 } : { count: 1 },
    );

    await run();

    // The append is the assertion, not the write count: the claim and the sweep both *ask*, and a
    // double records the question even when it matched nothing. What landed is what the appends say,
    // which is why the close's own event is what this case looks for.
    //
    // The note is looked for among ALL appends rather than among the settlements, and that is the
    // correction this cut forced: while the note was written as `refund_settled`, the only way to
    // find it here was through `settledAppends()` - a spec locating the note by the very
    // mislabelling being fixed. It is a refusal now, so it is found by its discriminator, and the
    // second assertion says what changed: the note is not in the settlement set at all.
    const settled = settledAppends();
    expect(settled.filter((e: any) => String(e.discriminator ?? "").startsWith("provider-refund:"))).toEqual([]);
    const appended = (recordOrderEventOnly as unknown as jest.Mock).mock.calls.map((call: any) => call[1]);
    const notes = appended.filter((e: any) => String(e.discriminator ?? "").endsWith("-owned-elsewhere"));
    expect(notes).toHaveLength(1);
    expect(notes[0].kind).toBe("refund_record_refused");
    expect(notes[0].data.amountMinor).toBe(200_00);
  });

  // The predicate driven through an arm, because the predicate's own case cannot show that the arm
  // asks it: a close that lost its claim re-reads the row, and if that row carries the identity this
  // run minted then this run wrote the record - the close that wrote it put the movement on the log,
  // and a note here would be the second copy. Measured: replacing the predicate's body with
  // `orderCarriesARefundRecord(order)` leaves every arm case green unless the arm asks it, which is
  // why this one exists.
  it("says nothing when the row it lost carries the record this run wrote", async () => {
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });
    let minted: string | null = null;
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.refundWriterId) minted = String(args.data.refundWriterId);
      // Every close loses, which is the window the note exists for.
      return { count: args?.data?.status === "Cancelled" ? 0 : 1 };
    });
    // The re-read answers a row carrying this run's own identity, and a record to go with it.
    db.orders.findUnique.mockImplementation(async (args: any) => ({
      id: args?.where?.id,
      status: "pending_payment",
      total: 200,
      refundStatus: "refunded",
      refundedMinor: 200_00,
      refundSettledMinor: 200_00,
      refundWriterId: minted,
      stateVersion: 1,
      stateProjection: null,
      lastEventAt: null,
    }));

    await run();

    expect(minted).not.toBeNull();
    expect(
      settledAppends().filter((e: any) => String(e.discriminator ?? "").endsWith("-owned-elsewhere")),
    ).toEqual([]);
    // This file's hook clears calls and keeps implementations, so the two doubles set here would
    // answer every case after this one. Put them back the way the file found them.
    db.orders.updateMany.mockReset().mockResolvedValue({ count: 1 });
    db.orders.findUnique.mockReset();
  });

  it("appends nothing when the claim was refused, because nothing moved", async () => {
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    // Every close loses: the row moved between the read and the claim, which is the arm that writes
    // no figure at all. An append here would record a movement the row never took.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run();

    expect(settledAppends()).toEqual([]);
  });

  // The window the reclaim exists for, and the reason the skip above is a skip and not a deletion:
  // the cron moves the order between the handler's read and the claim, so the claim's `status` term
  // no longer matches and the reclaim's does. That order is not in `claimedIds`, so the sweep runs,
  // closes it, and appends its movement - once.
  it("closes the order the cron moved between the read and the claim, and appends its movement once", async () => {
    (processRefund as jest.Mock).mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    // The claim loses its close for every order and the sweep wins it: one Cancelled write per
    // order answered 0, the next answered 1.
    const seen = new Map<string, number>();
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.status !== "Cancelled") return { count: 1 };
      const id = String(args?.where?.id);
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      return { count: n === 1 ? 0 : 1 };
    });

    await run();

    // Four close attempts and two closes: the claim asks first and loses both, then the sweep asks
    // with the abandoned status and wins both.
    const closes = closedWrites();
    expect(closes.map((c: any) => [c.where.id, c.where.status])).toEqual([
      ["order-p", "pending_payment"],
      ["order-a", "abandoned"],
      ["order-p", "abandoned"],
      ["order-a", "abandoned"],
    ]);
    const settled = settledAppends();
    expect(settled.map((e: any) => e.data.amountMinor)).toEqual([200_00, 50_00]);
    expect(settled.filter((e: any) => String(e.discriminator ?? "").endsWith("-owned-elsewhere"))).toEqual([]);
  });

  it("writes no settled figure when the provider has not settled the refund", async () => {
    // Pending is money the provider accepted and has not paid out. A marker here would
    // claim money moved, which is the sentence this whole column exists to keep true.
    (processRefund as jest.Mock).mockResolvedValue({ refunded: false, pending: true, message: "pending" });
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    await run();

    const writes = closedWrites();
    expect(writes.length).toBeGreaterThan(0);
    writes.forEach((w: any) => {
      expect(w.data.refundStatus).toBe("pending");
      expect(w.data).not.toHaveProperty("refundSettledMinor");
      expect(w.data).not.toHaveProperty("refundSettledAt");
    });
  });
});

// The belt row: the provider's captured figure and the session's order totals were both in hand
// and never compared. The refund keeps using the provider's number - that is the money that moved
// - so a disagreement is not corrected here; it is logged and queued for a person, which is the
// only thing that was missing.
describe("what the provider captured against what the session's orders total", () => {
  const withCaptured = (amountReceived: number) =>
    constructEvent.mockReturnValue({
      id: "evt_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_1",
          amount_received: amountReceived,
          metadata: { sessionId: "session-1", userId: "user-1" },
        },
      },
    });

  it("queues a person when the capture and the orders disagree, and still refunds the provider's figure", async () => {
    // pending 200 + abandoned 50 = 250.00 EGP, against a capture of 275.00.
    withCaptured(27500);
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    const { res } = await run();

    expect(cache.hset).toHaveBeenCalledTimes(1);
    const [key, field, raw] = (cache.hset as jest.Mock).mock.calls[0];
    expect(key).toBe(RECONCILIATION_QUEUE_KEY);
    expect(field).toBe("evt_1");
    const record = JSON.parse(raw);
    expect(record.kind).toContain("do not total");
    expect(record.reason).toBe("captured_amount_mismatch");
    expect(record.amountMinor).toBe(27500);
    expect(record.orderIds).toEqual(["order-p", "order-a"]);
    // The money still moves on the provider's figure: the belt records, it does not correct.
    expect(processRefund).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("stays quiet when the capture and the orders agree", async () => {
    withCaptured(25000);
    db.orders.findMany.mockResolvedValue([pending, abandoned]);
    activeSession("session-2");
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });

    const { res } = await run();

    expect(cache.hset).not.toHaveBeenCalled();
    expect(processRefund).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
