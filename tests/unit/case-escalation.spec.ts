// A case that needs a person is handed to one, once per round of the seller's
// clock.
//
// The claim is a lease, not a stamp written after the notice. A give-back is most
// likely to fail exactly when the notice failed, being the same database, and that
// leaves the case stamped, unnoticed and skipped forever. Both directions are
// asserted here: a held lease stops a second notice, and a failed notice leaves the
// lease to expire so the next run tries again.
//
// The claim also pins what the run read - the status, an undecided case, and the
// clock - because the notice says "nothing is decided" and a case decided between
// the page read and its turn would make that sentence false. Those are the
// assertions that carry the behaviour: they are query shapes, and a mocked
// updateMany cannot prove what a filter means, so the shapes are asserted directly
// and shown to fail when the clause is removed.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));

const { unset } = require("@packages/libs/mongo/unset");
const {
  escalateCaseToAdmin,
  escalationClaimWhere,
  refusalFollowUp,
} = require("../../apps/order-service/src/utils/case-escalation");

const now = new Date("2026-03-05T09:00:00Z");
// The seller's deadline that ran out: the round this hand-off is about.
const due = new Date("2026-03-03T09:00:00Z");
const orderCase = { id: "case-1", orderId: "order-1", status: "awaiting_seller", adminRequestDueAt: due };
const answeredAt = new Date("2026-03-05T08:00:00Z");
const answeredCase = { id: "case-2", orderId: "order-2", status: "open", sellerAnsweredAt: answeredAt };

const makeDb = (over: any = {}) => ({
  // adminRecipient resolves the oldest admin account through this read.
  users: { findFirst: jest.fn(async () => ({ id: "admin-1" })) },
  notifications: { create: jest.fn(async () => ({ id: "note-1" })) },
  case_events: { create: jest.fn(async () => ({ id: "event-1" })) },
  order_cases: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    // Read only when the claim loses, to say why.
    findUnique: jest.fn(async () => ({ ...orderCase })),
  },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

it("takes the lease, tells one admin, then stamps the case", async () => {
  const db = makeDb();
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-1" });

  expect(result).toEqual({ ok: true });

  // The lease is the claim: taken first, for the round the run read.
  expect(db.order_cases.updateMany.mock.calls[0][0]).toEqual({
    where: escalationClaimWhere(orderCase, now),
    data: { escalationLeaseUntil: expect.any(Date) },
  });

  const notice = db.notifications.create.mock.calls[0][0].data;
  expect(notice.receiverId).toBe("admin-1");
  expect(notice.creatorId).toBe("admin-1");
  expect(notice.message).toContain("order-1");
  expect(notice.message).toContain("case-1");
  // It must not read as a refund that happened: nothing was decided.
  expect(notice.message).toContain("Nothing has been refunded");
  // And it must reach a surface that can decide the case. The orders list cannot:
  // it carries no case, so a person told to decide one arrived somewhere with
  // nothing to decide. The order page draws the case, whatever the order's own
  // refund state says.
  expect(notice.redirect_link).toBe("/order/order-1");

  const event = db.case_events.create.mock.calls[0][0].data;
  expect(event).toMatchObject({
    caseId: "case-1",
    kind: "escalated",
    actorType: "system",
    fromStatus: "awaiting_seller",
    toStatus: "awaiting_seller",
    reasonCode: "seller_clock_expired",
  });

  // The stamp is written last, and only by the run still holding its lease and the
  // round it described: a re-chase or an answer in that window moves the clock, and
  // a stamp that landed anyway would mark the new round as handed over with no
  // notice written for it.
  expect(db.order_cases.updateMany.mock.calls[1][0]).toEqual({
    where: {
      id: "case-1",
      escalationLeaseUntil: expect.any(Date),
      adminRequestDueAt: orderCase.adminRequestDueAt,
    },
    data: { escalatedAt: now, escalatedReason: "seller_clock_expired", escalationLeaseUntil: null },
  });
});

it("claims the status, the clock and an undecided case, so the notice cannot be false", () => {
  const where = escalationClaimWhere(orderCase, now);

  // The case as this run read it. Without these three, a case decided - or one
  // whose seller was given a fresh 48 hours - between the page read and its turn
  // is still claimed, and the admin is told "nothing is decided" about a case that
  // was decided seconds earlier, or about a clock that has not run out.
  expect(where.status).toBe("awaiting_seller");
  expect(where.adminRequestDueAt).toBe(due);
  expect(where.AND[0]).toEqual(unset("decidedAt"));
  // And the round it was already handed over for is the only one it excludes.
  expect(where.AND[1]).toEqual(unset("escalatedAt"));
});

it("claims an answered case against the answer it read, not against the clock", () => {
  const where = escalationClaimWhere(answeredCase, now, "seller_answered");
  expect(where.status).toBe("open");
  expect(where.sellerAnsweredAt).toBe(answeredAt);
  expect(where.adminRequestDueAt).toBeUndefined();
});

it("does not hand over a case whose clock was reset while it was reading", async () => {
  // An admin chased the seller again: the case is still awaiting_seller, but it is
  // a new 48 hours, and this run's sentences are about the old one.
  const db = makeDb({
    order_cases: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findUnique: jest.fn(async () => ({ ...orderCase, adminRequestDueAt: new Date("2026-03-07T09:00:00Z") })),
    },
  });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-reset" });

  expect(result).toMatchObject({ ok: false, reason: "clock_changed" });
  expect(db.notifications.create).not.toHaveBeenCalled();
  expect(db.case_events.create).not.toHaveBeenCalled();
});

it("does not hand over a case decided while it was reading", async () => {
  const db = makeDb({
    order_cases: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findUnique: jest.fn(async () => ({ ...orderCase, status: "decided", decidedAt: now })),
    },
  });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-decided" });

  expect(result).toMatchObject({ ok: false, reason: "already_decided" });
  expect(db.notifications.create).not.toHaveBeenCalled();
});

it("does not tell anyone about a case another run already handed over", async () => {
  const db = makeDb({
    order_cases: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findUnique: jest.fn(async () => ({ ...orderCase, escalatedAt: now, escalatedReason: "seller_clock_expired" })),
    },
  });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-2" });

  expect(result).toMatchObject({ ok: false, reason: "already_escalated" });
  expect(db.notifications.create).not.toHaveBeenCalled();
  expect(db.case_events.create).not.toHaveBeenCalled();
});

it("does not tell anyone about a case that no longer exists", async () => {
  const db = makeDb({
    order_cases: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findUnique: jest.fn(async () => null),
    },
  });
  const result = await escalateCaseToAdmin({ db, orderCase, now, runId: "run-gone" });
  expect(result).toMatchObject({ ok: false, reason: "case_missing" });
});

it("refuses a case that carries no clock at all, without taking a lease", async () => {
  // A hand-off written for a case with no clock would be a notice about nothing.
  const db = makeDb();
  const result = await escalateCaseToAdmin({
    db,
    orderCase: { id: "case-9", orderId: "order-9", status: "awaiting_seller" },
    now,
    runId: "run-no-clock",
  });

  expect(result).toMatchObject({ ok: false, reason: "no_clock" });
  expect(db.order_cases.updateMany).not.toHaveBeenCalled();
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
  const db = makeDb({ order_cases: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ ...answeredCase })),
  } });
  const result = await escalateCaseToAdmin({
    db,
    orderCase: answeredCase,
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
  const where = escalationClaimWhere(orderCase, now);
  const leaseClause = where.AND[2];
  const arms = leaseClause.OR;
  expect(arms).toEqual(expect.arrayContaining([{ escalationLeaseUntil: null }, { escalationLeaseUntil: { isSet: false } }, { escalationLeaseUntil: { lte: now } }]));
});

it("tells the log what a refusal means, so it does not promise a retry that will not come", () => {
  // The sweep logs refusalFollowUp after every refusal. A case that moved on is
  // not retried, and saying "the next run tries again" about it sends someone
  // looking for a stuck case that is not stuck.
  for (const reason of ["already_decided", "status_changed", "clock_changed", "case_missing"]) {
    expect(refusalFollowUp(reason)).toContain("nothing to retry");
  }
  expect(refusalFollowUp("already_escalated")).toContain("already reached an admin");
  for (const reason of ["lease_held", "no_admin", "escalation_failed", "claim_lost"]) {
    expect(refusalFollowUp(reason)).toContain("the next run tries again");
  }
});
