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
const { resetRawCommandDoubles } = require("../helpers/raw-command");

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
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    orders: {
      update: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      // The drain's candidate read, then its "what is still held" read.
      findMany: jest.fn(async ({ select }: any) => (select && select.id ? [{ id: "o9" }] : [])),
    },
    case_events: { create: jest.fn() },
    // The close the drain runs inside this transaction appends its event here.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    withdrawal_requests: { findFirst: jest.fn(async () => null) },
    refund_obligations: { findUnique: jest.fn(), updateMany: jest.fn() },
    // Row 693: the decision counts the order's holding cases before it releases.
    // Zero here, and an order this double returns without a fee, leaves the release
    // refused as an unknown earning, writing nothing.
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []),
      update: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
  };
  const prisma: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null),
      findUnique: jest.fn(),
      findMany: jest.fn(async () => [{ id: "case-1" }]),
      // The decision cap reads every case on the order through the both-types reader, so the
      // plain client answers the raw path too. Its default is the same case the typed read
      // used to answer, because that is the case whose earlier decision the cap subtracts.
      aggregateRaw: jest.fn(async () => [{ id: "case-1", orderId: "order-1" }]),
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
      // The decision reads lines through the both-types raw path now, so this answers the same
      // line through the pipeline double rather than a typed query.
      aggregateRaw: require("./helpers/order-case-rows-double").orderItemRowsAggregateRaw({
        orderId: "order-1",
        rows: [{ id: "line-1", productId: "product-1", quantity: 1, price: 100 }],
      }),
    },
    case_events: { create: jest.fn(), findMany: jest.fn(async () => []) },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(), create: jest.fn(), count: jest.fn(async () => 0) },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => {
  // A store that behaves like the server rather than answering "OK" to everything: `SET key value
  // EX ttl` overwrites, `SET ... NX` answers null when the key is already there, and `DEL` removes
  // it. The previous double answered "OK" to every set, so it could not express a SET NX finding a
  // key a decision had already written - which is exactly the state a decided case is in when an
  // admin reopens it, and why the reopen's missing delete was invisible here.
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      __store: store,
      set: jest.fn(async (key: string, value: string, ...rest: any[]) => {
        const nx = rest.some((arg) => String(arg).toUpperCase() === "NX");
        if (nx && store.has(key)) return null;
        store.set(key, String(value));
        return "OK";
      }),
      del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
      // The reopen's delete is a script, and this runs it the way the server would: the value it
      // compares against is read out of the script itself, so a script comparing against something
      // else compares against that, and a script that only deletes deletes.
      eval: jest.fn(async (script: string, _keys: number, key: string, ...args: any[]) => {
        const src = String(script);
        const literal = /==\s*"([^"]*)"/.exec(src);
        const againstToken = /==\s*ARGV\[1\]/.test(src);
        // Two comparisons exist in the tree: the reopen's, against a literal written into the
        // script, and the lease's, against the token this caller holds. Both are evaluated against
        // the store, so a script that compares wrongly answers wrongly here as it would on the
        // server. A script with neither comparison is one this double does not model and answers
        // "ours", which is what this file has always done.
        if (literal) {
          if (store.get(key) !== literal[1]) return 0;
        } else if (againstToken) {
          if (store.get(key) !== String(args[0])) return 0;
        } else {
          return 1;
        }
        if (/redis\.call\("del"/.test(src)) return store.delete(key) ? 1 : 0;
        // SET_IF_OURS: compare the token, then write the value it was given. The value is the
        // second argument after the key, because the call passes the token first.
        if (/redis\.call\("set"/.test(src)) {
          store.set(key, String(args[1]));
          return 1;
        }
        return 1;
      }),
      get: jest.fn(async (key: string) => store.get(key) ?? null),
    },
  };
});

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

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
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase });
  prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 0 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0, refundStatus: null });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  // The store starts empty for each case: it lives as long as this file's mocked client.
  redis.__store.clear();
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

it("writes the refund into the order's log on the recovery path, with the fields the main path writes", async () => {
  // The loser's provider call sent the whole order back and the recovery recorded it - the ledger
  // row, the figure and the status. It appended no order event, so every reader that folds the log
  // read the order as not refunded while the ledger said the money was gone. This is that event.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  const appended = prisma.__tx.order_events.create.mock.calls.map(([arg]: any[]) => arg.data);
  const settled = appended.find((row: any) => row.kind === "refund_settled");
  expect(settled).toBeTruthy();
  // The main path's shape, value for value: the same kind, the same discriminator the winning
  // decision would have used, and the same four fields in the data. A fold reading a differently
  // shaped event would be a new disagreement rather than a fix.
  expect(settled.orderId).toBe("order-1");
  expect(settled.idempotencyKey).toBe("refund_settled:order-1:case-decision:case-1");
  expect(settled.data).toMatchObject({
    amountMinor: 80_00,
    full: true,
    caseId: "case-1",
    refundKey: "case-refund-case-1",
  });
  // And the log's own fold is the one that says the money came back, not a column on the order.
  expect(appended.some((row: any) => row.kind === "refund_committed")).toBe(false);
});

it("reads `full` off the order's running total, not off this decision's own amount", async () => {
  // The case the settled one cannot see: a 100.00 order with 30.00 already refunded, and this
  // decision covering the 70.00 remainder. The two expressions disagree here and only here -
  // `recorded.refundedTotal` is 100.00 after this write, so the order is fully refunded and `full`
  // is true, while this decision's own 70.00 is less than the total. A `full` read off
  // `check.amountMinor` would write false, and the buyer's page would print "partly refunded" over
  // an order that has had every penny back - which is the sentence this arm exists to stop.
  prisma.orders.findUnique.mockResolvedValue({ ...order, total: 100, refundedMinor: 30_00 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: null });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  const appended = prisma.__tx.order_events.create.mock.calls.map(([arg]: any[]) => arg.data);
  const settled = appended.find((row: any) => row.kind === "refund_settled");
  expect(settled).toBeTruthy();
  expect(settled.data).toMatchObject({ amountMinor: 70_00, full: true });
});

it("writes a commitment rather than a settlement when the recovery's refund is still with the provider", async () => {
  // The same recovery arm, on the window the main path calls `refund_committed`: the provider took
  // the refund and has not paid it out. Calling that settled would print a whole-order sentence over
  // money that has not left.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
  resolveProvider.mockReturnValue({
    ok: true,
    provider: { name: "stripe", refund: async () => ({ provider: "stripe", refunded: false, pending: true, message: "pending" }) },
  });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  const appended = prisma.__tx.order_events.create.mock.calls.map(([arg]: any[]) => arg.data);
  const committed = appended.find((row: any) => row.kind === "refund_committed");
  expect(committed).toBeTruthy();
  expect(committed.idempotencyKey).toBe("refund_committed:order-1:case-decision:case-1:committed");
  expect(committed.data).toMatchObject({ amountMinor: 80_00, caseId: "case-1", window: "pending" });
  expect(appended.some((row: any) => row.kind === "refund_settled")).toBe(false);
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

it("writes the seller's reversal on the recovery path, under this decision's event", async () => {
  // The recovery returns before the success path's sync, so without this the wallet kept the
  // refunded share until the repair sweep - a window a withdrawal passes its balance check
  // inside. The event id is the decision's own, so a replay of the same decision answers
  // already-settled rather than writing a second reversal.
  const { syncSellerLedgerQuietly } = require("../../apps/order-service/src/utils/seller-ledger-write");
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  expect(syncSellerLedgerQuietly).toHaveBeenCalledTimes(1);
  expect(syncSellerLedgerQuietly).toHaveBeenCalledWith("order-1", expect.anything(), {
    refundEventId: "case-decision:case-1",
  });
});

it("leaves the ledger alone on the recovery path when the decision refunded nothing", async () => {
  // The success path's own condition: only a settled refund has a row to write. A decision the
  // buyer keeps the money on moves no refund, so there is nothing to reverse and nothing to say.
  const { syncSellerLedgerQuietly } = require("../../apps/order-service/src/utils/seller-ledger-write");
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
});

it("records the status the money's arrival names when the figure reaches the order's total", async () => {
  // The loser's provider call sent the whole order back, so the recovery records it and
  // the row now says what happened. Before this the order carried the committed figure
  // and no status, and every reader had to infer the refund from the figure.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  const promotion = prisma.__tx.orders.updateMany.mock.calls
    .map(([arg]: any[]) => arg)
    .find((arg: any) => arg?.data && "refundStatus" in arg.data);
  expect(promotion).toBeTruthy();
  expect(promotion.data.refundStatus).toBe("refunded");
  // Pinned to the figure this transaction just wrote, so a row that moved underneath is
  // left alone, and guarded by the same list the admin clear's promotion uses: a status a
  // case, a dispute or the refund path already owns is the winner's, not this decision's.
  expect(promotion.where.id).toBe("order-1");
  expect(promotion.where.refundedMinor).toBe(80_00);
  expect(JSON.stringify(promotion.where)).toContain("notIn");
  expect(JSON.stringify(promotion.where)).toContain("manual_pending");
  expect(JSON.stringify(promotion.where)).toContain("isSet");
});

it("never calls a refund that is still settling refunded", async () => {
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
  resolveProvider.mockReturnValue({
    ok: true,
    provider: { name: "stripe", refund: async () => ({ provider: "stripe", refunded: false, pending: true, message: "pending" }) },
  });

  await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  const promotion = prisma.__tx.orders.updateMany.mock.calls
    .map(([arg]: any[]) => arg)
    .find((arg: any) => arg?.data && "refundStatus" in arg.data);
  expect(promotion.data.refundStatus).toBe("pending");
});

it("leaves the status alone when the money it records does not reach the total", async () => {
  // A partial payout is not the order's refund: the figure is recorded and no status is
  // invented for it, because "refunded" here would say the whole order came back.
  //
  // This case has to enter the recovery to say that: it drives a money-moved outcome (the
  // provider refunded 30.00 of an 80.00 order) whose committed figure lands below the total,
  // and asserts no promotion. A case that never reaches the recovery passes for the wrong
  // reason - it asserts an absence the code never had the chance to write - which is how the
  // `>= total` half of the rule went unpinned the first time.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0, refundStatus: null });

  const result = await decideCase({
    caseId: "case-1",
    actorId: "admin-1",
    outcome: "partial_refund",
    amountMinor: 30_00,
    lineIds: ["line-1"],
  } as any);

  // The recovery ran: the money this decision moved is on the ledger under its own key.
  expect(result).toMatchObject({ ok: false, reason: "decided_elsewhere" });
  expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
  const promotions = prisma.__tx.orders.updateMany.mock.calls
    .map(([arg]: any[]) => arg)
    .filter((arg: any) => arg?.data && "refundStatus" in arg.data);
  expect(promotions).toEqual([]);
});

it("a status the winner already named survives the promotion", async () => {
  // The reachable miss: both writes are in one transaction, so the row cannot move under
  // this one - what can be true is that the winner already named a status, and that status
  // is the one to keep. The fake answers the where it is given for a row carrying
  // manual_pending, so this case pins the tolerated outcome, not the guard: with the OR gone
  // there is no arm to match and the fake answers count 0, which is what it asserts. The case
  // above pins the guard's shape; this one pins what a miss means for the money.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 0 });
  const row: { refundStatus: string | null } = { refundStatus: "manual_pending" };
  prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) => {
    const data = arg?.data ?? {};
    if (!("refundStatus" in data)) return { count: 1 };
    const arms: any[] = arg?.where?.OR ?? [];
    const matches = arms.some((arm: any) => {
      if (arm?.refundStatus?.notIn) {
        return row.refundStatus !== null && !arm.refundStatus.notIn.includes(row.refundStatus);
      }
      if (arm?.refundStatus?.isSet === false) return row.refundStatus === null;
      return false;
    });
    if (!matches) return { count: 0 };
    row.refundStatus = data.refundStatus;
    return { count: 1 };
  });

  await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  // The winner's word stands: the recovery recorded the money and left the status alone.
  expect(row.refundStatus).toBe("manual_pending");
  // And the miss is the tolerated one, not an error out of the decision.
  expect(prisma.__tx.ledger_entries.create).toHaveBeenCalledTimes(1);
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

  // The case reopens through the route, which is where the decided marker is cleared. Without that
  // delete the second decision is refused as "a decision is already in progress" - a sentence about
  // a decision that is not happening, on a case an admin has just reopened on new facts. The
  // double answers SET NX the way the server does, so this is the state a decided case is really in.
  const reopenedAt = new Date("2026-12-08T09:00:00.000Z");
  prisma.order_cases.findUnique.mockResolvedValue({
    ...openCase,
    status: "decided",
    decidedAt: new Date("2026-12-07T09:00:00.000Z"),
    reopenedAt: null,
  });
  const reopenRes = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, reopenRes);
  expect(reopenRes.status).toHaveBeenCalledWith(200);
  // Nothing clears the key any more: the round the reopen ended keeps its marker until its TTL, and
  // the decision after it is admitted because that marker names a round the case has left.
  expect(redis.__store.get("case-decision:case-1")).toBe("decided");
  prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, reopenedAt });
  prisma.orders.findUnique.mockResolvedValue({ ...order, refundedMinor: 1000 });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 1000, refundStatus: null });
  // The second decision is a second transaction, and the row it reads has no version in this
  // fixture: the double's store is put back where that read says the row is, rather than carrying
  // the number the first decision left - which no read here models.
  resetRawCommandDoubles();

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

it("does not write the decided marker over a lease another decision took", async () => {
  // The other half of the same hole. The marker and the claim lease are one key, so an
  // unconditional write lands "decided" on whatever is there. This models a decision whose tail
  // runs after its lease was replaced: the case row is written, and by the time the marker is
  // written the key holds another decision's token. Overwriting it ends that decision's lease by
  // overwrite rather than release, and a third caller's SET NX then succeeds while it is running.
  prisma.__tx.order_cases.updateMany.mockImplementation(async () => {
    redis.__store.set("case-decision:case-1", "another-decisions-token");
    return { count: 1 };
  });

  const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

  expect(result).toMatchObject({ ok: true, refundStatus: "refunded" });
  expect(redis.__store.get("case-decision:case-1")).toBe("another-decisions-token");
});

it("leaves a decision's live claim alone when the case is reopened while it is being decided", async () => {
  // The marker and the claim lease are one key. `decideCase` holds a random token there while a
  // decision runs (:1937), and only a finished decision leaves the literal "decided". A reopen is
  // reachable from `awaiting_seller` - the status this fixture is in - and a decision can be
  // running from there, so a delete that does not look at the value would take a live lease with
  // it and let a second decision start on a case that is already being decided.
  redis.__store.set("case-decision:case-1", "live-claim-token");

  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

  expect(r.status).toHaveBeenCalledWith(200);
  expect(redis.__store.get("case-decision:case-1")).toBe("live-claim-token");
});

// The marker names the round it recorded, and the claim's refusal compares that round against the
// case's current one. These cases drive that comparison from the store side, because the orderings it
// exists for - a marker written before the round moved, a marker written after it - are both states
// of the key rather than sequences a spec can schedule.
describe("the decided marker names its round", () => {
  const REOPENED_AT = new Date("2026-12-08T09:00:00.000Z");
  const ROUND = REOPENED_AT.getTime();

  const onAReopenedRound = () => {
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, reopenedAt: REOPENED_AT });
  };

  it("proceeds when the marker is the bare word a pre-round build wrote, on a case that has been reopened", async () => {
    // The deploy window: a marker written by code that did not track rounds, on a case whose round is
    // now above 0. A bare marker means generation 0, so it names a round this case has left.
    onAReopenedRound();
    redis.__store.set("case-decision:case-1", "decided");

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${ROUND}`);
  });

  it("proceeds when the marker names an earlier round", async () => {
    onAReopenedRound();
    redis.__store.set("case-decision:case-1", "decided:1");

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${ROUND}`);
  });

  it("refuses when the marker names this round", async () => {
    onAReopenedRound();
    redis.__store.set("case-decision:case-1", `decided:${ROUND}`);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_in_progress" });
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${ROUND}`);
  });

  it("refuses on a live lease token, and on any value it cannot read as a marker", async () => {
    onAReopenedRound();
    for (const held of ["6f1c2b7a-0d1e-4a3b-9c8d-2e5f7a9b1c3d", "decided:not-a-number", "tok:en", ""]) {
      redis.__store.set("case-decision:case-1", held);
      const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
      expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_in_progress" });
      expect(redis.__store.get("case-decision:case-1")).toBe(held);
    }
  });

  it("the reopen leaves the marker for the round it ended, because nothing clears it any more", async () => {
    // The state the row is about, asserted rather than a clean state a delete was manufacturing. The
    // reopen no longer touches the key: the marker it ends stays until its TTL, or until a decision on
    // a later round clears it as spent.
    redis.__store.set("case-decision:case-1", `decided:${ROUND}`);
    prisma.order_cases.findUnique.mockResolvedValue({
      ...openCase,
      status: "decided",
      decidedAt: new Date("2026-12-07T09:00:00.000Z"),
      reopenedAt: REOPENED_AT,
    });

    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(200);
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${ROUND}`);
  });

  it("the next decision on the new round proceeds, and the key ends holding the new round's marker", async () => {
    // The ordinary path this row exists for: the reopen left the ended round's marker behind, and the
    // decision after it is admitted because the marker names a round the case has left.
    const nextRound = new Date("2026-12-09T11:00:00.000Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, reopenedAt: nextRound });
    redis.__store.set("case-decision:case-1", `decided:${ROUND}`);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: true });
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${nextRound.getTime()}`);
  });

  it("a marker naming the new round still refuses, which is what proves the compare reads rounds", async () => {
    const nextRound = new Date("2026-12-09T11:00:00.000Z");
    prisma.order_cases.findUnique.mockResolvedValue({ ...openCase, reopenedAt: nextRound });
    redis.__store.set("case-decision:case-1", `decided:${nextRound.getTime()}`);

    const result = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });

    expect(result).toMatchObject({ ok: false, code: 409, reason: "decision_in_progress" });
    expect(redis.__store.get("case-decision:case-1")).toBe(`decided:${nextRound.getTime()}`);
  });
});

it("leaves the seller's ledger alone for a hand refund, which is a reservation", async () => {
  resolveProvider.mockReturnValue({
    ok: true,
    provider: {
      name: "stripe",
      // A hand refund, in the shape the hand-refund provider really answers: cod, with `no-provider`
      // saying there is nothing to read. Stripe cannot produce this answer on this path - its manual
      // return is `provider-unreadable` (processRefund.ts:397), which the reader refused before this
      // cut too - so a stripe stub with no reason was modelling a state the case path cannot reach.
      refund: async () => ({
        provider: "cod",
        refunded: false,
        pending: false,
        manual: true,
        manualReason: "no-provider" as const,
        message: "hand",
      }),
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
