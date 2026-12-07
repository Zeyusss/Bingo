// A case that needs a person is handed to one, and the hand-off happens once.
//
// The claim is a lease, not a stamp written after the notice. A give-back is most
// likely to fail exactly when the notice failed, being the same database, and that
// leaves the case stamped, unnoticed and skipped forever. Both directions are
// asserted here: a held lease stops a second notice, and a failed notice leaves the
// lease to expire so the next run tries again.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));

const { unset } = require("@packages/libs/mongo/unset");
const { escalateCaseToAdmin, escalationClaimWhere } = require("../../apps/order-service/src/utils/case-escalation");

const now = new Date("2026-03-05T09:00:00Z");
const orderCase = { id: "case-1", orderId: "order-1", status: "awaiting_seller" };

const makeDb = (over: any = {}) => ({
  // adminRecipient resolves the oldest admin account through this read.
  users: { findFirst: jest.fn(async () => ({ id: "admin-1" })) },
  notifications: { create: jest.fn(async () => ({ id: "note-1" })) },
  case_events: { create: jest.fn(async () => ({ id: "event-1" })) },
  order_cases: { updateMany: jest.fn(async () => ({ count: 1 })) },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

it("takes the lease, tells one admin, then stamps the case", async () => {
  const db = makeDb();
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-1" });

  expect(result).toEqual({ ok: true });

  // The lease is the claim: taken first, conditioned on the case not already being
  // escalated and on nobody else holding it.
  expect(db.order_cases.updateMany.mock.calls[0][0]).toEqual({
    where: escalationClaimWhere("case-1", now),
    data: { escalationLeaseUntil: expect.any(Date) },
  });

  const notice = db.notifications.create.mock.calls[0][0].data;
  expect(notice.receiverId).toBe("admin-1");
  expect(notice.creatorId).toBe("admin-1");
  expect(notice.message).toContain("order-1");
  expect(notice.message).toContain("case-1");
  // It must not read as a refund that happened: nothing was decided.
  expect(notice.message).toContain("Nothing has been refunded");

  const event = db.case_events.create.mock.calls[0][0].data;
  expect(event).toMatchObject({
    caseId: "case-1",
    kind: "escalated",
    actorType: "system",
    fromStatus: "awaiting_seller",
    toStatus: "awaiting_seller",
    reasonCode: "seller_clock_expired",
  });

  // The stamp is written last, and only by the run still holding its lease.
  expect(db.order_cases.updateMany.mock.calls[1][0]).toEqual({
    where: { id: "case-1", escalationLeaseUntil: expect.any(Date) },
    data: { escalatedAt: now, escalatedReason: "seller_clock_expired", escalationLeaseUntil: null },
  });
});

it("does not tell anyone about a case another run holds", async () => {
  const db = makeDb({ order_cases: { updateMany: jest.fn(async () => ({ count: 0 })) } });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-2" });

  expect(result).toMatchObject({ ok: false, reason: "already_escalated" });
  expect(db.notifications.create).not.toHaveBeenCalled();
  expect(db.case_events.create).not.toHaveBeenCalled();
});

it("leaves the lease to expire when the notice cannot be written", async () => {
  const db = makeDb();
  db.notifications.create.mockRejectedValueOnce(new Error("mongo is down"));

  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-3" });

  expect(result).toMatchObject({ ok: false, reason: "escalation_failed" });
  // One write only: the lease. Nothing is stamped as escalated, so nothing is
  // skipped, and the lease runs out on its own for the next run.
  expect(db.order_cases.updateMany).toHaveBeenCalledTimes(1);
  expect(db.case_events.create).not.toHaveBeenCalled();
});

it("refuses when there is no admin account, and leaves the lease to expire", async () => {
  const db = makeDb({ users: { findFirst: jest.fn(async () => null) } });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-4" });

  expect(result).toMatchObject({ ok: false, reason: "no_admin" });
  expect(db.notifications.create).not.toHaveBeenCalled();
  expect(db.order_cases.updateMany).toHaveBeenCalledTimes(1);
});

it("gives an answered case its own sentence, and records the answer as the reason", async () => {
  const db = makeDb();
  const answered = { ...orderCase, status: "open" };
  const result = await escalateCaseToAdmin({
    db,
    orderCase: answered,
    now,
    runId: "seller-answer req-1",
    kind: "seller_answered",
  });

  expect(result).toEqual({ ok: true });
  const notice = db.notifications.create.mock.calls[0][0].data;
  expect(notice.title).toContain("seller answered");
  expect(notice.message).toContain("Nothing is decided");
  expect(db.case_events.create.mock.calls[0][0].data.reasonCode).toBe("seller_answered");
  expect(db.order_cases.updateMany.mock.calls[1][0].data.escalatedReason).toBe("seller_answered");
});

it("treats both an absent and a lapsed lease as free", () => {
  const where = escalationClaimWhere("case-1", now);
  const arms = where.AND[1].OR;
  expect(arms).toEqual(expect.arrayContaining([{ escalationLeaseUntil: null }, { escalationLeaseUntil: { isSet: false } }, { escalationLeaseUntil: { lte: now } }]));
  // And the escalated stamp is still the first condition.
  expect(where.AND[0]).toEqual(unset("escalatedAt"));
});
