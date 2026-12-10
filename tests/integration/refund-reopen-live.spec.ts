/**
 * The reinstatement re-open, against a real database.
 *
 * The unit cases hold the decision; this holds the writes: a conditional updateMany on
 * refund_obligations with the new re-open fields, a transaction, and the drain's own close
 * and queuing writes on the order. A mock cannot tell whether Prisma accepts that where, and
 * row 1636 is about money a person cannot see, so the end state is read back document by
 * document.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
process.env.DATABASE_URL = process.env.MONGO_TEST_URL;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

let prisma: any;
let reopenRefundsDrainedByLoss: any;

const insert = async (collection: string, document: Record<string, unknown>) => {
  const result: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (result.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(result)}`);
};

const orderRow = async (over: Record<string, unknown> = {}) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id },
    sessionId: hexId(),
    paymentIntentId: `pi_${id}`,
    status: "pending_payment",
    refundStatus: "disputed",
    total: 250,
    isDeleted: false,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
    ...over,
  });
  return id;
};

const obligationRow = async (sessionId: string, over: Record<string, unknown> = {}) => {
  const id = hexId();
  await insert("refund_obligations", {
    _id: { $oid: id },
    sessionId,
    orderIds: [],
    paymentReference: `pi_${sessionId}`,
    refundKey: `refund_${sessionId}`,
    amountMinor: 25000,
    reason: "out-of-stock",
    status: "drained",
    drainOutcome: "nothing_owed",
    createdAt: { $date: new Date().toISOString() },
    ...over,
  });
  return id;
};

const readOrder = async (id: string) =>
  (await prisma.orders.findUnique({ where: { id }, select: { status: true, refundStatus: true, refundNote: true } })) ?? {};
const readObligation = async (sessionId: string) =>
  (await prisma.refund_obligations.findUnique({ where: { sessionId } })) ?? {};

beforeAll(async () => {
  const { PrismaClient } = require("@prisma/client");
  prisma = new PrismaClient();
  ({ reopenRefundsDrainedByLoss } = require("../../apps/order-service/src/utils/refund-reopen-on-reinstatement"));
}, 60000);

afterAll(async () => {
  await prisma?.$disconnect();
});

it("re-opens the obligation and lets the drain queue the refund the loss blocked", async () => {
  const sessionId = hexId();
  // The state the handler leaves when it calls this: the win arm has already taken "disputed"
  // off the row (that is the clear this file runs after), so the order carries no refund
  // decision and the drain's own filter may queue one.
  const orderId = await orderRow({ sessionId, refundStatus: null });
  const obligationId = await obligationRow(sessionId);

  const result = await reopenRefundsDrainedByLoss({
    db: prisma,
    paymentIntentId: `pi_${orderId}`,
    disputeId: "dp_live",
    eventId: "evt_live_reinstated",
    orders: [{ id: orderId, sessionId }],
    log: { warning: () => {}, error: () => {} },
  });

  expect(result.reopened).toHaveLength(1);
  expect(result.reopened[0].outcome).toBe("drained");

  // The order the bank's loss had blocked now carries the refund queue, which is the state
  // the settle path selects (Cancelled + refundStatus "pending" + no stamp).
  const order = await readOrder(orderId);
  expect(order.status).toBe("Cancelled");
  expect(order.refundStatus).toBe("pending");
  expect(order.refundNote).toBeTruthy();

  // And the row says a webhook put it back, with the event that did it.
  const obligation = await readObligation(sessionId);
  expect(obligation.id).toBe(obligationId);
  expect(obligation.status).toBe("drained");
  expect(obligation.drainOutcome).toBe("drained");
  expect(obligation.reopenedByEventId).toBe("evt_live_reinstated");
  expect(obligation.reopenReason).toBe("dispute-loss-reversed");
  expect(obligation.reopenedAt).toBeTruthy();
}, 60000);

it("moves the money once when the same reinstatement arrives twice", async () => {
  const sessionId = hexId();
  const orderId = await orderRow({ sessionId, refundStatus: null });
  await obligationRow(sessionId);
  const input = {
    db: prisma,
    paymentIntentId: `pi_${orderId}`,
    disputeId: "dp_live_twice",
    eventId: "evt_live_twice",
    orders: [{ id: orderId, sessionId }],
    log: { warning: () => {}, error: () => {} },
  };

  const first = await reopenRefundsDrainedByLoss(input);
  const afterFirst = await readOrder(orderId);
  const second = await reopenRefundsDrainedByLoss(input);
  const afterSecond = await readOrder(orderId);

  expect(first.reopened).toHaveLength(1);
  expect(second.reopened).toEqual([]);
  expect(second.skipped).toHaveLength(1);
  // One refund queued, and the second delivery did not touch the row: the same figure, the
  // same state, nothing queued a second time.
  expect(afterSecond).toEqual(afterFirst);
  expect(afterFirst.refundStatus).toBe("pending");
}, 60000);

it("leaves an obligation that was never drained exactly as it is", async () => {
  const sessionId = hexId();
  const orderId = await orderRow({ sessionId });
  await obligationRow(sessionId, { status: "held", drainOutcome: null });

  const result = await reopenRefundsDrainedByLoss({
    db: prisma,
    paymentIntentId: `pi_${orderId}`,
    disputeId: "dp_live_held",
    eventId: "evt_live_held",
    orders: [{ id: orderId, sessionId }],
    log: { warning: () => {}, error: () => {} },
  });

  expect(result.reopened).toEqual([]);
  const obligation = await readObligation(sessionId);
  expect(obligation.status).toBe("held");
  expect(obligation.reopenedByEventId ?? null).toBeNull();
  const order = await readOrder(orderId);
  expect(order.refundStatus).toBe("disputed");
  expect(order.status).toBe("pending_payment");
}, 60000);
