// The buyer's one request to look at a decided case again, at the route.
//
// The rules are pinned next door (case-reopen-request-rules.spec.ts); this file is about the route
// carrying them: the row it writes, the event the admin's own case read shows, and the refusals it
// answers with. Nothing here reopens a case - the reopen is the admin's route, and accepting a
// request is that route marking this row accepted.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    order_cases: {
      aggregateRaw: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    case_reopen_requests: {
      findFirst: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    help_requests: { create: jest.fn() },
  };
  prisma.$transaction = jest.fn((fn: any) => fn(prisma));
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn(), warning: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { requestCaseReopen } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ORDER_ID = "6512f3a1b2c3d4e5f6071829";
const CASE_ID = "6512f3a1b2c3d4e5f6071830";
const DAY = 24 * 60 * 60 * 1000;

const decidedAgo = (days: number) => new Date(Date.now() - days * DAY);

const aDecidedCase = (decidedAt: Date, overrides: Record<string, any> = {}) => {
  db.orders.findUnique.mockResolvedValue({ id: ORDER_ID, estimatedDeliveryAt: null });
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockResolvedValue({
    id: CASE_ID,
    orderId: ORDER_ID,
    userId: "buyer-1",
    shopId: "shop-1",
    status: "decided",
    decidedAt,
    openedAt: new Date(decidedAt.getTime() - 5 * DAY),
    ...overrides,
  });
};

const post = async (body: Record<string, any>, userId = "buyer-1") => {
  const res = makeRes();
  const next = jest.fn();
  await requestCaseReopen({ params: { orderId: ORDER_ID }, body, user: { id: userId } } as any, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.case_events.create.mockResolvedValue({ id: "event-1" });
  db.case_reopen_requests.findFirst.mockResolvedValue(null);
  db.case_reopen_requests.create.mockImplementation(async ({ data }: any) => ({ id: "req-1", ...data }));
});

describe("the buyer asks for a decided case to be looked at again", () => {
  it("writes the request and puts it on the case's own log, and reopens nothing", async () => {
    aDecidedCase(decidedAgo(2));

    const { res } = await post({ note: "The box arrived crushed on 3 January." });

    expect(res.status).toHaveBeenCalledWith(201);
    const written = db.case_reopen_requests.create.mock.calls[0][0].data;
    expect(written.caseId).toBe(CASE_ID);
    expect(written.userId).toBe("buyer-1");
    expect(written.status).toBe("requested");
    expect(written.note).toContain("crushed");
    // The window is snapshotted when the ask is written, so a later change to the case cannot move
    // a deadline the buyer was already told.
    expect(written.windowEndsAt).toBeInstanceOf(Date);
    // The admin's case read is what a person works from, so the ask is an event on the case.
    const event = db.case_events.create.mock.calls[0][0].data;
    expect(event.kind).toBe("reopen_requested");
    expect(event.actorType).toBe("buyer");
    // And nothing touches the case: the reopen is the admin's route, not this one.
    expect(db.order_cases.update).not.toHaveBeenCalled();
    expect(db.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a second ask on the same case, whatever the first one's answer was", async () => {
    aDecidedCase(decidedAgo(2));
    db.case_reopen_requests.findFirst.mockResolvedValue({ id: "req-1", status: "refused" });

    const { res } = await post({ note: "Something else turned up." });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("one request");
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });

  it("refuses once the window has passed", async () => {
    aDecidedCase(decidedAgo(9));

    const { res } = await post({ note: "The box arrived crushed." });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("7 days");
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });

  it("refuses a request with nothing in it", async () => {
    aDecidedCase(decidedAgo(1));

    const { res } = await post({ note: "   " });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("Tell us what is new");
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });

  it("refuses a case with no decision", async () => {
    aDecidedCase(decidedAgo(1), { status: "open", decidedAt: null });

    const { res } = await post({ note: "The box arrived crushed." });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });

  it("refuses somebody else's case before any rule runs", async () => {
    aDecidedCase(decidedAgo(1));

    const { res } = await post({ note: "The box arrived crushed." }, "buyer-2");

    expect(res.status).toHaveBeenCalledWith(403);
    expect(db.case_reopen_requests.findFirst).not.toHaveBeenCalled();
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });

  it("waits for a delivery that is still ahead, and says so", async () => {
    // The window this cut decided: a case decided while the parcel was on its way opens at the
    // delivery date, so the ask is refused until then rather than spent before the parcel arrives.
    const decidedAt = decidedAgo(1);
    aDecidedCase(decidedAt);
    db.orders.findUnique.mockResolvedValue({ id: ORDER_ID, estimatedDeliveryAt: new Date(Date.now() + 3 * DAY) });

    const { res } = await post({ note: "It has not arrived." });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("has not opened yet");
    expect(db.case_reopen_requests.create).not.toHaveBeenCalled();
  });
});
