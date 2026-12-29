// A pending refund whose amount was never recorded is not paid from the order's total.
//
// `refundStillOwedMinor` is arithmetic over a row that has a cap: on a row with none it falls back to
// the total less what settled, so a 500.00 pending order with no cap and nothing settled answers 50000
// - the whole order, as if somebody had decided the buyer was owed it. The same package already answers
// the other question, `refundOwedReading`, which says `{ kind: "unpriced" }` for that row.
//
// The money path used to take the number. This file pins the reading instead, and pins the control
// beside it: a row that *was* priced must still pay exactly what it paid before, or a fix that refuses
// everything would pass a case written only from the failing side.
//
// What is proven here is the invention of a figure, not a demonstrated overpayment: an overpayment
// needs a legacy row whose cap was never written and whose refund was partial, and there is no database
// in this tree to look at.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { settlePendingRefund } = require("../../apps/order-service/src/utils/settle-pending-refund");

const dbWith = (updateCount = 1) => ({
  orders: { updateMany: jest.fn(async () => ({ count: updateCount })) },
  order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null), create: jest.fn(async (a: any) => a?.data ?? {}) },
  notifications: { create: jest.fn(async () => ({})) },
  order_cases: { aggregateRaw: jest.fn(async () => []), count: jest.fn(async () => 0) },
  $runCommandRaw: jest.fn(async (command: any) =>
    command?.findAndModify === "orders" ? { value: { stateVersion: 1 } } : { ok: 1, cursor: { firstBatch: [] } },
  ),
});

/**
 * The sweep's hand-off now writes the row and appends its `refund_committed` event in one
 * transaction, so the double has to be able to open one: the handle it hands the callback is
 * marked the way Prisma marks an interactive transaction, and it reads through to the same
 * fixture so every assertion below still sees the calls it made.
 */
const txPrisma = (db: any) => ({
  ...db,
  $transaction: (fn: any) =>
    fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle({ ...db })),
});

const deps = (db: any, overrides: any = {}) => ({
  prisma: txPrisma(db),
  processRefund: jest.fn(async () => ({ kind: "issued", refundId: "re_1", settled: true })),
  refundAlreadyIssued: jest.fn(async () => "not-issued"),
  providerState: jest.fn(async () => ({ state: "none", refundIds: [] })),
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  now: new Date("2026-12-18T09:00:00Z").getTime(),
  ...overrides,
});

// A row that is queued, past its backoff, and carries no cap.
const pendingRow = (overrides: any = {}) => ({
  id: "order-1",
  orderNumber: "ORD-1",
  total: 500,
  paymentMethod: "card",
  paymentIntentId: "pi_1",
  refundStatus: "pending",
  // Past the first attempt's backoff (0 ms) so the sweep reaches the money, and short of the fourth,
  // where the table runs out and every row answers pending whatever it carries.
  refundAttempts: 0,
  refundLastAttemptAt: new Date("2026-12-18T07:00:00Z"),
  updatedAt: new Date("2026-12-18T07:00:00Z"),
  refundedMinor: null,
  refundOwedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  userId: "user-1",
  ...overrides,
});

it("sends nothing for a row with no recorded amount, and leaves it queued with a reason", async () => {
  const db = dbWith();
  const d = deps(db);

  const result = await settlePendingRefund(pendingRow(), d);

  // Nothing reached the provider: the total is not the figure owed.
  expect(d.processRefund).not.toHaveBeenCalled();
  expect(result).toEqual({ state: "manual" });

  // The row stays queued, and the note says why and names the way out. The sweep's own attempt claim
  // writes first, so the guard's write is picked out by its status rather than by its position.
  const queued = db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((call: any) => call?.data?.refundStatus === "manual");
  expect(queued).toHaveLength(1);
  const write = queued[0];
  // Two origins: the machine's own statuses, and the owed-and-unread row the sweep selects - a cap
  // with no status. In an AND because `unset` answers an OR of its own, and a second top-level OR key
  // is replaced by the marker pin beside it rather than merged.
  expect(write.where).toEqual({
    id: "order-1",
    AND: [
      {
        OR: [
          { refundStatus: { in: ["pending", "unverified"] } },
          { AND: [{ OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] }] },
        ],
      },
      // The figure this pass priced from, pinned: on a row that records none it resolves to
      // `unset('refundedMinor')`, so an unpriced row still matches - which is why the pin is not a
      // bare `{ refundedMinor: null }` and why this arm is not refused by its own guard.
      { OR: [{ refundedMinor: null }, { refundedMinor: { isSet: false } }] },
    ],
  });
  expect(write.data.refundStatus).toBe("manual");
  expect(write.data.refundNote).toContain("no amount was ever recorded");
  expect(write.data.refundNote).toContain("refund queue");
  // And it records no cap of its own: an invented figure here is the defect one level up.
  expect(write.data.refundOwedMinor).toBeUndefined();
});

it("records nothing when the provider says the refund was paid out and the total cannot be priced", async () => {
  // The arm that writes the record of a refund the provider has already paid: both figures in it are
  // priced from the order's total, so an unpriceable total puts NaN in `refundedMinor` and in
  // `movedMinor` - the two columns a later decision reads as money. It writes nothing and says why;
  // the row keeps its status and the day-old hand-over is what puts a person on it, which is why the
  // guard falls through instead of returning early.
  const db = dbWith();
  const d = deps(db, {
    refundAlreadyIssued: jest.fn(async () => "issued"),
    refundStateAtProvider: jest.fn(async () => ({ state: "succeeded", refundIds: ["re_1"] })),
  });

  const result = await settlePendingRefund(pendingRow({ total: Number.POSITIVE_INFINITY }), d);

  expect(result).toEqual({ state: "pending" });
  const settledWrites = db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((call: any) => call?.data?.refundStatus === "refunded");
  expect(settledWrites).toEqual([]);
  const said = d.logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(said).toContain("cannot be priced");
  // And the arm that follows still ran. This is what makes the fall-through a fact rather than a
  // sentence in a comment: an early `return { state: "pending" }` in the unpriceable branch satisfies
  // every assertion above - the return value, the absence of a refunded write - and silently keeps
  // the row's real state from ever being said. The reviewer made exactly that edit and the case
  // stayed green, which is why this line exists.
  expect(said).toContain("has a refund live at the provider");
});

it("still sends exactly what a priced row owes, which is the control", async () => {
  // The same row with a cap of 200.00: the send is the cap less what settled, unchanged.
  const db = dbWith();
  const d = deps(db);

  await settlePendingRefund(pendingRow({ refundOwedMinor: 20000, refundedMinor: 20000 }), d);

  expect(d.processRefund).toHaveBeenCalledTimes(1);
  expect(d.processRefund.mock.calls[0][1].amountMinor).toBe(20000);
});

it("does not claim to have queued a row it could not move", async () => {
  // The guard's write is a compare-and-set on a queued status. A row another writer already moved to
  // "manual" matches nothing, and this run reports the skip rather than saying it queued anything -
  // the same rule every other writer in this file follows.
  const db = dbWith(0);
  const d = deps(db);

  const result = await settlePendingRefund(pendingRow({ refundStatus: "manual" }), d);

  expect(d.processRefund).not.toHaveBeenCalled();
  expect(result).toEqual({ state: "skipped" });
});

it("does not invent a cap or commitment when the day-old sweep hands over an unpriced row", async () => {
  // The sweep's own hand-over wrote `refundOwedMinor: owedMinor` whenever the number could be sent,
  // which on a row with nothing recorded is the total less what settled - an invented figure that every
  // later reader then prices as measured. It writes no cap on that row, and still queues it with a
  // reason, which is the half a person acts on.
  const db = dbWith();
  const d = deps(db);

  const outcome = await settlePendingRefund(
    pendingRow({
      updatedAt: new Date("2026-12-16T09:00:00Z"),
      refundLastAttemptAt: new Date("2026-12-16T09:00:00Z"),
    }),
    d,
  );

  expect(d.processRefund).not.toHaveBeenCalled();
  expect(outcome).toEqual({ state: "manual" });
  const write = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]).filter((c: any) => c?.data?.refundStatus === "manual")[0];
  expect(write.data.refundOwedMinor).toBeNull();
  expect(write.data).not.toHaveProperty("refundedMinor");
  expect(write.data.refundOwedSource).toBeUndefined();
  expect(write.data.refundSettledBaseMinor).toBeNull();
  expect(write.data.refundNote).toContain("no figure");
});

it("pays a row that records its commitment, with no cap at all", async () => {
  // The ordinary cancelled order: `refundedMinor` holds the commitment and the cap is 0, because the
  // cancellation recorded what was promised rather than a queue amount. Paying it is arithmetic over
  // money that was promised, not an invention - and this is the case that reds if the predicate is
  // narrowed to the cap alone, which would refuse every cancelled order in the tree.
  const db = dbWith();
  const d = deps(db);

  // The real shape: the cancellation wrote the order's own total into the commitment, so the figure
  // paid and the figure recorded are the same number - which is what makes this arithmetic rather
  // than a guess.
  await settlePendingRefund(pendingRow({ total: 300, refundedMinor: 30000, refundOwedMinor: 0 }), d);

  expect(d.processRefund).toHaveBeenCalledTimes(1);
  expect(d.processRefund.mock.calls[0][1].amountMinor).toBe(30000);
});

it("refuses a row with neither a cap nor a commitment, whatever has settled", async () => {
  // A settlement says what moved, not what is owed, so 100.00 back does not make the row record a
  // figure: this row still owes an amount nobody chose, and total minus settled would be the same
  // invention one settlement later. This is the case that reds if a settlement is counted as a
  // recorded figure.
  const db = dbWith();
  const d = deps(db);

  const result = await settlePendingRefund(
    pendingRow({ refundedMinor: null, refundOwedMinor: null, refundSettledMinor: 10000 }),
    d,
  );

  expect(d.processRefund).not.toHaveBeenCalled();
  expect(result).toEqual({ state: "manual" });
  const queued = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]).filter((c: any) => c?.data?.refundStatus === "manual");
  expect(queued).toHaveLength(1);
});

it("prices the payout from a commitment below the total, minus money already settled", async () => {
  const db = dbWith();
  const d = deps(db);
  await settlePendingRefund(pendingRow({ total: 500, refundedMinor: 30000, refundSettledMinor: 10000 }), d);

  expect(d.processRefund).toHaveBeenCalledTimes(1);
  expect(d.processRefund.mock.calls[0][1].amountMinor).toBe(20000);
});

it("does not raise a smaller commitment to the total on hand-off", async () => {
  const db = dbWith();
  const d = deps(db);
  const outcome = await settlePendingRefund(
    pendingRow({
      total: 500,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      updatedAt: new Date("2026-12-16T09:00:00Z"),
      refundLastAttemptAt: new Date("2026-12-16T09:00:00Z"),
    }),
    d,
  );
  expect(outcome).toEqual({ state: "manual" });
  expect(d.processRefund).not.toHaveBeenCalled();
  const [write] = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
  expect(write.data).not.toHaveProperty("refundedMinor");
  expect(write.data.refundOwedMinor).toBe(20000);
  expect(write.data.refundSettledBaseMinor).toBe(10000);
});

it.each([0, -5])("does not mint a cap on day-old hand-off with total %i and an existing commitment", async (total) => {
  const db = dbWith();
  const d = deps(db);
  const result = await settlePendingRefund(
    pendingRow({
      total,
      refundedMinor: 30000,
      refundOwedMinor: null,
      updatedAt: new Date("2026-12-16T09:00:00Z"),
      refundLastAttemptAt: new Date("2026-12-16T09:00:00Z"),
    }),
    d,
  );

  expect(result).toEqual({ state: "manual" });
  expect(d.processRefund).not.toHaveBeenCalled();
  expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  const [write] = db.orders.updateMany.mock.calls.map((c: any[]) => c[0]);
  expect(write.data).toEqual({
    refundStatus: "manual",
    // The hand-off writes a manual obligation of its own and no provider refused it, so the stamp
    // is decided here rather than left to pair with this state: see RS3 in
    // scripts/check-refund-status-one-writer.js.
    refundProviderRefusedAt: null,
    // And the kind, which this arm carries rather than decides: the hand-off refused nothing, so a
    // row that arrived with no refusal leaves with none. A row that arrived carrying one keeps it.
    refundRefusalKind: null,
    // The provider's last reading, recorded with the status it explains. This pass asked and was
    // answered "not issued", so nothing is live at the provider and the row reads as money a person
    // owes rather than money somebody is still waiting for. The date is this pass's clock: a reading
    // with no age is a claim nobody can date.
    refundProviderState: "none",
    refundProviderReadAt: new Date("2026-12-18T09:00:00Z"),
    refundOwedMinor: null,
    refundSettledBaseMinor: null,
    refundNote: expect.stringContaining("priced from the payment record"),
  });
});

// The control for the two writers that now record their own figure: a row that arrives with none -
// a legacy row, or one written by a path that could not price it - must still land in the queue
// unpriced rather than acquire a cap from the order total on the way through. This case does not go
// through either writer, so it pins the arm rather than the writers.
it("still refuses a row that arrives with no figure, now that the writers price their own", async () => {
  const db = dbWith();
  const d = deps(db);

  const result = await settlePendingRefund(pendingRow(), d);

  expect(result).toEqual({ state: "manual" });
  const queued = db.orders.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .find((args: any) => args?.data?.refundStatus === "manual");
  expect(queued.data.refundOwedMinor).toBeUndefined();
  expect(queued.data.refundOwedSource).toBeUndefined();
});
