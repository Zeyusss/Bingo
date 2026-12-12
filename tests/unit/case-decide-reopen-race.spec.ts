// Two writers on one case row, modelled as the interleaving rather than as a
// concurrency exercise: each case makes the guarded write match nothing, which is
// exactly what the second writer sees when the first one got there between its read
// and its write.
//
// What the guard buys, stated as the outcome: the loser must not overwrite the case,
// must not write the order's case fields, must not refund, and must say so. On a
// card decision the provider call has already happened, so the money it moved is
// recorded in a fresh transaction under the key it computed - and a duplicate-key
// conflict there is the answer ("the winner recorded it"), not an error.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  // The reversal now commits inside the decision's own transaction, so the module is
  // asked for it by the name that says so. Mocked here for the same reason the quiet
  // one is: this file is about the case row's guards, not the ledger's arithmetic.
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  // Row 1079: a reopen asks the shop's wallet whether re-holding the order would put
  // it into debt. Empty ledger, nothing held, nothing reserved: no shortfall here.
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
}));

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    orders: {
      update: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      // The drain's candidate read, then its "what is still held" read.
      findMany: jest.fn(async ({ select }: any) => (select && select.id ? [{ id: "o9" }] : [])),
    },
    case_events: { create: jest.fn() },
    // The close the drain runs inside this transaction appends its event here.
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    withdrawal_requests: { findFirst: jest.fn(async () => null) },
    refund_obligations: { findUnique: jest.fn(), updateMany: jest.fn() },
    // Row 693: the decision counts the order's holding cases before it releases.
    // Zero here, and an order this double returns without a fee, leaves the release
    // refused as an unknown earning, writing nothing.
    order_cases: {
      update: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
  };
  const prisma: any = {
    order_cases: {
      findUnique: jest.fn(),
      findMany: jest.fn(async () => [{ id: "case-1" }]),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    // The decision touches the order row after its transaction, so a cancel and a decision
    // conflict; the assertions here are about the release inside the transaction, which is
    // the `__tx` client.
    orders: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, // decision-touch
    // Row 804: a refunding decision names the order lines it gives back, and the
    // allocations earlier decisions made are read from their case events.
    order_items: {
      findMany: jest.fn(async () => [{ id: "line-1", productId: "product-1", quantity: 1, price: 100 }]),
    },
    case_events: { create: jest.fn(), findMany: jest.fn(async () => []) },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(), create: jest.fn(), count: jest.fn(async () => 0) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/payment-provider", () => ({
  resolveProvider: jest.fn(),
}));

jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

jest.mock("../../apps/order-service/src/utils/case-decision", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-decision");
  return { ...actual, setFundsFrozen: jest.fn(async () => {}) };
});

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const { resolveProvider } = require("../../apps/order-service/src/utils/payment-provider");
const { decideCase } = require("../../apps/order-service/src/utils/case-decision");
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const openCase = {
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  status: "awaiting_seller",
  decidedAt: null,
  decisionAmountMinor: null,
  refundStatus: null,
  autoDecidedAt: null,
  reopenedAt: null,
};
const order = { id: "order-1", total: 80, paymentMethod: "card", paymentIntentId: "pi_1" };

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

const duplicateKey = () => Object.assign(new Error("E11000 duplicate key"), { code: "P2002" });

beforeEach(() => {
  jest.clearAllMocks();
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
  prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 0 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0, refundStatus: null });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  redis.set.mockResolvedValue("OK");
  redis.del.mockResolvedValue(1);
  redis.eval.mockResolvedValue(1);
  resolveProvider.mockReturnValue({
    ok: true,
    provider: { name: "stripe", refund: async () => ({ provider: "stripe", refunded: true, pending: false, message: "refunded" }) },
  });
});

it("a decision that loses the row does not overwrite it, and records the money it moved", async () => {
  // The other writer got there between the read and the write.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  // The write is pinned to the row this decision read: its status, and a case that
  // is still undecided. Without those the loser matches the row it lost and
  // overwrites it, whatever the fake says the count is.
  const guarded = prisma.__tx.order_cases.updateMany.mock.calls[0][0].where;
  expect(guarded).toMatchObject({ id: "case-1", status: "awaiting_seller" });
  expect(JSON.stringify(guarded)).toContain("decidedAt");
  // Nothing of the case or the order's case fields was written by the loser.
  expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
  expect(prisma.__tx.orders.update).not.toHaveBeenCalled();
  // The provider refund it issued is on the ledger under its own key.
  expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
  expect(prisma.__tx.ledger_entries.create.mock.calls[0][0].data.idempotencyKey).toBe("case-refund-case-1");
  // And the claim went back, so the case is not left locked.
  expect(redis.eval).toHaveBeenCalled();
});

it("a decision that loses to the same decision treats the duplicate as already recorded", async () => {
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
  prisma.__tx.ledger_entries.create.mockRejectedValueOnce(duplicateKey());

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  expect(result.message).toContain("already on the ledger");
  // The winner's row is the record, so the loser does not add to the order's total.
  expect(prisma.__tx.orders.update).not.toHaveBeenCalled();
});

it("a reopened case that moves again under a decision is recorded under its own generation", async () => {
  // The case was reopened before this decision read it, so its key carries the
  // generation; a second reopen in the window moves the row again.
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    reopenedAt: new Date("2026-03-04T09:00:00Z"),
  });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  expect(prisma.__tx.ledger_entries.create.mock.calls[0][0].data.idempotencyKey).toBe(
    "case-refund-case-1-1772614800000",
  );
});

it("a decision that lands while a case is being reopened does not reopen the decided case", async () => {
  // The decision gets there between the reopen's read and its write.
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    status: "decided",
    decidedAt: new Date("2026-03-04T09:00:00Z"),
    refundStatus: "manual_pending",
    decisionAmountMinor: 30_00,
  });
  // The reservation is there to take back, so the reopen reaches its write and the
  // write is what loses - which is the case under test.
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "manual_pending" });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

  expect(r.status).toHaveBeenCalledWith(409);
  expect(r.json.mock.calls[0][0].message).toContain("changed while it was being reopened");
  // Pinned to the row the admin read: its status and the decidedAt it carried.
  const reopenWhere = prisma.__tx.order_cases.updateMany.mock.calls[0][0].where;
  expect(reopenWhere).toMatchObject({ id: "case-1", status: "decided" });
  expect(reopenWhere.decidedAt).toBeInstanceOf(Date);
  // The reopen wrote nothing that stands: no reopened event, and no change to the
  // case row. A skipped-release event written earlier in the transaction rolls back
  // with it, which the fake cannot show - it records the call either way - so what
  // is asserted here is the event that would mean the reopen happened.
  expect(
    prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
  ).toHaveLength(0);
});

it("refuses to reopen a case whose money has already gone back", async () => {
  // A card refund decided this case. Reopening would clear decidedAt and move the
  // generation, so the next decision would compute a fresh refund key and the
  // provider would pay again - two payments, both recorded, nothing looking wrong.
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    status: "decided",
    decidedAt: new Date("2026-03-04T09:00:00Z"),
    refundStatus: "refunded",
    decisionAmountMinor: 80_00,
  });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 80_00, refundStatus: "refunded" });

  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

  expect(r.status).toHaveBeenCalledWith(409);
  expect(r.json.mock.calls[0][0].message).toContain("A reversal has to happen first");
  expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  expect(prisma.__tx.case_events.create).not.toHaveBeenCalled();
});

it("still reopens a cash case, whose amount is a reservation and not money that went out", async () => {
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    status: "decided",
    decidedAt: new Date("2026-03-04T09:00:00Z"),
    refundStatus: "manual_pending",
    decisionAmountMinor: 30_00,
  });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "manual_pending" });

  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

  expect(r.status).toHaveBeenCalledWith(200);
  // The case row was written, whichever shape the write takes.
  const writes =
    prisma.__tx.order_cases.updateMany.mock.calls.length +
    prisma.__tx.order_cases.update.mock.calls.length;
  expect(writes).toBeGreaterThan(0);
});

// The obligation a refused completion leaves behind is drained by the decision
// that clears the order's mark - and only by that one. An order that moved to
// another case is that case's to release: draining it here would return money a
// different case is holding, which is the harm the held branch exists to avoid.
it("a decision that clears its own mark drains the session's obligation", async () => {
  prisma.__tx.orders.findUnique.mockResolvedValue({
    refundedMinor: 0,
    refundStatus: null,
    sessionId: "session-1",
  });
  prisma.__tx.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });
  prisma.__tx.refund_obligations.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });

  await decideCase({
    caseId: "case-1",
    actorId: "admin-1",
    outcome: "no_refund",
    reasonCode: "out_of_stock",
  });

  // The session's remaining orders close with their refund queued, which is the
  // record the refund reconcile selects.
  const closeCall = prisma.__tx.orders.updateMany.mock.calls.find(
    (call: any) => call[0]?.where?.sessionId === "session-1",
  );
  expect(closeCall).toBeDefined();
  expect(closeCall[0].data).toMatchObject({ status: "Cancelled", refundStatus: "pending" });
  // And the obligation is claimed on the status it was read with, so a second
  // decision on the same session cannot drain it again.
  expect(prisma.__tx.refund_obligations.updateMany).toHaveBeenCalledWith({
    where: { id: "ob1", status: "held" },
    data: expect.objectContaining({ status: "drained", drainedByCaseId: "case-1" }),
  });
});

it("a decision whose order moved to another case leaves the obligation alone", async () => {
  prisma.__tx.orders.findUnique.mockResolvedValue({
    refundedMinor: 0,
    refundStatus: null,
    sessionId: "session-1",
  });
  prisma.__tx.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });
  prisma.__tx.refund_obligations.updateMany.mockResolvedValue({ count: 1 });
  // The mark clear matches nothing: another case took the order first.
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 0 });

  await decideCase({
    caseId: "case-1",
    actorId: "admin-1",
    outcome: "no_refund",
    reasonCode: "out_of_stock",
  });

  expect(prisma.__tx.refund_obligations.findUnique).not.toHaveBeenCalled();
  expect(prisma.__tx.refund_obligations.updateMany).not.toHaveBeenCalled();
});

it("writes the seller's reversal in the same request the refund settles in", async () => {
  const { syncSellerLedgerQuietly } = require("../../apps/order-service/src/utils/seller-ledger-write");
  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: true, refundStatus: "refunded" });
  // The row that closes the seller's earning is written now, not by the sweep half an hour
  // later: inside that window the wallet still counts the money as the seller's.
  expect(syncSellerLedgerQuietly).toHaveBeenCalledTimes(1);
  expect(syncSellerLedgerQuietly).toHaveBeenCalledWith("order-1", expect.anything(), {
    refundEventId: "case-decision:case-1",
  });
});

it("gives a reopened case's second reversal its own event id, so it is not dropped as a retry", async () => {
  const { syncSellerLedgerQuietly } = require("../../apps/order-service/src/utils/seller-ledger-write");
  const first = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
  expect(first).toMatchObject({ ok: true, refundStatus: "refunded" });

  // The case reopens and is decided again, with part of the order already refunded so the
  // second refund is a different amount. A reopened case is a new decision: the provider key
  // carries the generation so it may refund again, and the ledger event has to carry it too.
  const reopenedAt = new Date("2026-12-08T09:00:00.000Z");
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, reopenedAt });
  prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 1000 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 1000, refundStatus: null });

  const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
  expect(second).toMatchObject({ ok: true, refundStatus: "refunded" });

  expect(syncSellerLedgerQuietly).toHaveBeenCalledTimes(2);
  const eventIds = syncSellerLedgerQuietly.mock.calls.map((call: any[]) => call[2].refundEventId);
  expect(eventIds[0]).toBe("case-decision:case-1");
  expect(eventIds[1]).toBe(`case-decision:case-1:${reopenedAt.getTime()}`);
  expect(new Set(eventIds).size).toBe(2);

  // And it agrees with the provider key, which is the rule both ids follow: two decisions,
  // two keys, so neither reversal can be mistaken for a retry of the other.
  const keys = prisma.__tx.ledger_entries.create.mock.calls.map((call: any[]) => call[0].data.idempotencyKey);
  expect(keys[0]).toBe("case-refund-case-1");
  expect(keys[1]).toBe(`case-refund-case-1-${reopenedAt.getTime()}`);
  expect(new Set(keys).size).toBe(2);
});

it("leaves the seller's ledger alone for a hand refund, which is a reservation", async () => {
  resolveProvider.mockReturnValue({
    ok: true,
    provider: {
      name: "stripe",
      refund: async () => ({ provider: "stripe", refunded: false, pending: false, manual: true, message: "hand" }),
    },
  });
  const { syncSellerLedgerQuietly } = require("../../apps/order-service/src/utils/seller-ledger-write");
  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result.refundStatus).toBe("manual_pending");
  // No money has moved, so no debit may be written: the writer would refuse it, and asking
  // it to is how a reservation becomes a debit.
  expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
});

it("does not release a lost chargeback's reservation below money that already moved", async () => {
  // The third release site, in the lost-chargeback arm of decideCase. A marker-only row: a
  // provider settlement raised refundSettledMinor without raising refundedMinor, a later case
  // decision reserved 40.00 on it, and the bank then took the payment back. The release is
  // priced from the case's own decision, so without a floor it takes the committed figure to
  // zero while 100.00 has moved.
  const row = {
    ...order,
    status: "Paid",
    refundStatus: "manual_pending",
    refundedMinor: 4000,
    refundOwedMinor: 4000,
    refundSettledMinor: 10000,
    refundSettledBaseMinor: 10000,
    chargebackLostAt: new Date("2026-12-02T00:00:00Z"),
    chargebackLostMinor: 8000,
  };
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    decisionAmountMinor: 4000,
    refundStatus: "manual_pending",
  });
  prisma.orders.findUnique.mockResolvedValue(row);
  prisma.__tx.orders.findUnique.mockResolvedValue(row);
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: true });
  const release = prisma.__tx.orders.updateMany.mock.calls
    .map((c: any[]) => c[0])
    .find((args: any) => args?.data && "refundedMinor" in args.data && "refundOwedMinor" in args.data);
  expect(release).toBeDefined();
  // The marker, not the marker minus the case's decision and not zero.
  expect(release.data.refundedMinor).toBe(10000);
  // And the write is priced from the marker it read, so a settle landing in between refuses it.
  expect(JSON.stringify(release.where)).toContain("refundSettledMinor");
});
