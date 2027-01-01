/**
 * Row 3839: the queue's hand settle, against a real client, read from the order's LOG rather than
 * from its columns.
 *
 * The arm wrote `refundStatus`, `refundedMinor`, `refundSettledMinor` and the ledger row and appended
 * nothing, so the money was recorded twice and neither record was the order's history - the one place
 * a buyer reads it. The columns alone cannot show the defect: they were right, which is why the live
 * drive that filed this row saw a settled order and no event. So every case here reads `order_events`
 * and the fold built from it, and the columns are only ever the second question.
 *
 * The provider is stubbed so no request leaves the process: the route's own read answers `none`, and
 * `processRefund` throws if the settle path ever tries to send a refund.
 */
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_dummy";

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
    del: jest.fn(async () => 1),
    incr: jest.fn(async () => 1),
    expire: jest.fn(async () => 1),
    on: jest.fn(),
    quit: jest.fn(async () => "OK"),
    status: "ready",
  },
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/processRefund");
  return {
    ...actual,
    refundAtProvider: jest.fn(async () => ({ state: "none", refundIds: [] })),
    processRefund: jest.fn(async () => {
      throw new Error("the settle route must not call processRefund");
    }),
    refundAlreadyIssued: jest.fn(async () => ({ state: "not-issued" })),
  };
});

const { assertTestDatabase } = require("../support/test-database");
const { readOrderStateProjection } = require("@packages/utils/order-state");

jest.setTimeout(180000);

let prisma: any;
let settleManualOrderRefund: any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const raw = (command: any) => prisma.$runCommandRaw(command);

/** Raw insert, so a row with no `refundedMinor` key at all can exist - the cancellation-sourced shape. */
const seedOrder = async (id: string, doc: Record<string, unknown>) => {
  await raw({
    insert: "orders",
    documents: [
      {
        _id: { $oid: id },
        stateVersion: 0,
        status: "Paid",
        isDeleted: false,
        total: 50,
        userId: "0123456789abcdef0123d001",
        shopId: "0123456789abcdef0123d002",
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_hand_1",
        refundStatus: "manual",
        refundAttempts: 0,
        // The sale. The ledger dates a release from it, so an order with no sale date cannot be
        // dated at all - and the writer's own read refuses a null `createdAt` rather than guessing
        // one. Every real order carries it; these raw inserts have to as well.
        createdAt: { $date: "2026-11-18T10:00:00Z" },
        ...doc,
      },
    ],
  });
};

const orderDoc = async (id: string) =>
  (await raw({ find: "orders", filter: { _id: { $oid: id } }, limit: 1 })).cursor.firstBatch[0] as any;

const logOf = async (id: string) =>
  (await prisma.order_events.findMany({ where: { orderId: id }, orderBy: { seq: "asc" } })) as any[];

const settle = async (orderId: string, body: Record<string, unknown> = { reference: "vodafone-9" }) => {
  const req: any = { params: { orderId }, user: { id: "admin-1" }, body };
  const res = makeRes();
  const next = jest.fn();
  const answered = await Promise.race([
    Promise.resolve(settleManualOrderRefund(req, res, next)).then(() => "answered" as const),
    new Promise((resolve) => setTimeout(() => resolve("no answer in 4s" as const), 4000)),
  ]);
  return { res, next, answered };
};

/** The fold the buyer's page reads, built from the log the write appended. */
const foldOf = (doc: any) => readOrderStateProjection(doc.stateProjection);

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? "";
  if (!url) throw new Error("MONGO_TEST_URL is not set: run npm run test:integration:mongo");
  assertTestDatabase(url, "tests/integration/hand-payout-reaches-the-log.spec.ts");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  ({ settleManualOrderRefund } = require("../../apps/order-service/src/controllers/order/orders"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

it("appends the commitment and the settlement for a cancellation-sourced hand payout, once", async () => {
  const id = "0123456789abcdef0123c001";
  // The shape the cancel door queues: a cap and no committed figure, so this write is the one that
  // records the amount as well as the movement.
  await seedOrder(id, { refundOwedMinor: 5000 });

  const first = await settle(id);

  expect(first.answered).toBe("answered");
  expect(first.next).not.toHaveBeenCalled();
  expect(first.res.status).toHaveBeenCalledWith(200);
  expect(first.res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 5000 });

  const log = await logOf(id);
  expect(log.map((event: any) => [event.kind, event.data?.amountMinor])).toEqual([
    ["refund_committed", 5000],
    ["refund_settled", 5000],
  ]);
  const settled = log.find((event: any) => event.kind === "refund_settled");
  expect(settled).toMatchObject({
    actorType: "admin",
    actorId: "admin-1",
    data: { amountMinor: 5000, full: true, caseId: null, refundKey: null },
  });
  // The ledger row's own key: one hand payout, one identity, so a retry cannot append a second one.
  expect(settled.idempotencyKey).toContain(`order-hand-refund-${id}-settled`);

  const after = await orderDoc(id);
  // The comparison `scripts/order-events-replay.ts` makes every night, which is what the silence broke:
  // the column is the sum of the movements on the log, not a figure with nothing behind it.
  expect(after.refundSettledMinor).toBe(
    log.filter((event: any) => event.kind === "refund_settled").reduce((sum, event) => sum + event.data.amountMinor, 0),
  );
  expect(after.lastEventAt).toBeTruthy();
  // And the fold the buyer's page reads: the money moved, and the order is refunded because this
  // payout took it to its total.
  const fold = foldOf(after);
  expect(fold).toMatchObject({ moneyState: "refunded", refundedMinor: 5000, committedMinor: 5000 });

  // The second click: the row is `refunded`, so the gate refuses it and nothing is appended again.
  const second = await settle(id);
  expect(second.res.status).toHaveBeenCalledWith(409);
  expect((await logOf(id)).length).toBe(2);
  expect(await prisma.ledger_entries.count({ where: { orderId: id } })).toBe(1);
});

it("appends only the settlement where another writer already recorded the amount", async () => {
  const id = "0123456789abcdef0123c002";
  // The ordinary queue row: the committed figure is already on the order, so that fact is already on
  // the log (or belongs to the writer that put it there). A second `refund_committed` here would count
  // the same money twice in the fold.
  await seedOrder(id, { refundOwedMinor: 5000, refundedMinor: 5000 });

  const { res } = await settle(id);

  expect(res.status).toHaveBeenCalledWith(200);
  const log = await logOf(id);
  expect(log.map((event: any) => event.kind)).toEqual(["refund_settled"]);
  expect(log[0].data.amountMinor).toBe(5000);
});

it("leaves the buyer reading a part payout as part of the order, not as a refunded order", async () => {
  const id = "0123456789abcdef0123c003";
  // A 50.00 payout on a 400.00 order: the money moved and the order is not refunded. The flag is read
  // off the marker the write leaves against the total, and it is what the fold turns into the buyer's
  // sentence - so it is asserted on the fold rather than on the event.
  await seedOrder(id, { refundOwedMinor: 5000, refundedMinor: 5000, total: 400 });

  await settle(id);

  const after = await orderDoc(id);
  const fold = foldOf(after);
  expect(fold).toMatchObject({ moneyState: "partly_refunded", refundedMinor: 5000 });
});
