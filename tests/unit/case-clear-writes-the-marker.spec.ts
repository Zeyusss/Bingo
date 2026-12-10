// B: the clear is the only writer that records money without the settled marker.
//
// The route adds the attributed amount to refundedMinor and clears the mark, and
// until now it left refundSettledMinor alone and the status alone. Two consequences,
// both driven here: a later hand payout is priced off a marker that never counted
// the money that just went back (caseHandRefundPrice), and an order whose committed
// figure reaches its total still reads as nothing having happened.
//
// These cases are proofs rather than pins: on unpatched code no marker write and no
// promotion happens, so the first two fail on the calls they assert.

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { clearUnattributedRefund } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const tx = db.__tx;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (body: Record<string, any>) => {
  const res = makeRes();
  await clearUnattributedRefund(
    { params: { id: "case-1" }, body, user: { id: "admin-1" } } as any,
    res,
    jest.fn()
  );
  return res;
};

// The transaction's read, projected the way Prisma projects it: a select that does not
// name a column returns a row without it, so a guard or a marker write that reads a
// column the select dropped reads undefined instead of silently working.
const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const row = (over: Record<string, any> = {}) => ({
  id: "order-1",
  total: 500,
  refundUnattributedAt: new Date("2026-12-10T06:00:00.000Z"),
  refundedMinor: 300_00,
  refundSettledMinor: 0,
  refundStatus: "manual_pending",
  ...over,
});

const readAs = (r: Record<string, any>) => {
  tx.orders.findUnique.mockImplementation(async (args: any) => project(r, args?.select));
  db.orders.findUnique.mockResolvedValue({ ...r });
};

const markerWrites = () =>
  tx.orders.updateMany.mock.calls
    .map(([args]: any[]) => args)
    .filter((args: any) => args?.data && ("refundSettledMinor" in args.data || "refundSettledAt" in args.data));

const promotions = () =>
  tx.orders.updateMany.mock.calls
    .map(([args]: any[]) => args)
    .filter((args: any) => args?.data?.refundStatus === "refunded");

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  readAs(row());
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.case_events.create.mockResolvedValue({});
});

describe("a clear raises the settled marker", () => {
  it("adds the attributed amount to the marker in its own guarded update", async () => {
    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const writes = markerWrites();
    expect(writes).toHaveLength(1);
    // guarded on the figure this transaction just wrote: 300.00 + 200.00
    expect(writes[0].where).toEqual({ id: "order-1", refundedMinor: 500_00 });
    // the marker started at 0, so this write is the increment and never an assignment
    // to the total: a part refund followed by the rest has to add, not overwrite
    expect(writes[0].data).toMatchObject({
      refundSettledMinor: { increment: 200_00 },
      refundSettledAt: expect.any(Date),
    });
  });

  it("reads the marker and the status inside the transaction, not from the route's read", async () => {
    // The route's read says the marker is already 150.00; the transaction's own read
    // says 0.00. The write must follow the transaction's read, or a marker that moved
    // between the two is counted twice or lost.
    db.orders.findUnique.mockResolvedValue({ ...row({ refundSettledMinor: 150_00 }) });
    readAs(row({ refundSettledMinor: 0 }));

    await run({ amountMinor: 200_00 });

    const selects = tx.orders.findUnique.mock.calls
      .map(([args]: any[]) => args?.select)
      .filter((select: any) => select && "refundSettledMinor" in select);
    expect(selects.length).toBeGreaterThan(0);
    expect(markerWrites()[0].data.refundSettledMinor).toEqual({ increment: 200_00 });
  });

  it("starts the marker at the amount moved on a row that has no marker at all", async () => {
    // A row written before the column existed: the only money this write can vouch for
    // is its own, so the marker starts there rather than at the committed total.
    readAs(row({ refundSettledMinor: null }));

    await run({ amountMinor: 200_00 });

    expect(markerWrites()[0].data.refundSettledMinor).toBe(200_00);
  });
});

describe("a clear that reaches the order's total", () => {
  it("promotes the row to refunded under the same guard the webhook uses", async () => {
    // 300.00 already on the books, a 200.00 clear, on a 500.00 order: the order has
    // been refunded in full, and a row left saying nothing is the shape a buyer reads
    // as Paid with all their money back.
    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const promoted = promotions();
    expect(promoted).toHaveLength(1);
    expect(promoted[0].where).toEqual({
      id: "order-1",
      refundedMinor: 500_00,
      OR: [
        { refundStatus: { notIn: ["refunded", "disputed", "manual_pending"] } },
        { refundStatus: { isSet: false } },
      ],
    });
    // the status and the reservation fields only: this route never reassigns the figure
    // it has just guarded on
    expect(promoted[0].data.refundedMinor).toBeUndefined();
    expect(promoted[0].data.refundStatus).toBe("refunded");
  });

  it("leaves a row short of the total alone", async () => {
    const res = await run({ amountMinor: 100_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(promotions()).toHaveLength(0);
    expect(markerWrites()).toHaveLength(1);
  });
});

describe("a clear that adds nothing", () => {
  it("writes no marker and promotes nothing", async () => {
    // The admin is only saying none of this refund belonged to the order. No money moved
    // here, so there is nothing for the marker to count and nothing to promote.
    readAs(row({ refundedMinor: 500_00 }));

    const res = await run({ amountMinor: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(markerWrites()).toHaveLength(0);
    expect(promotions()).toHaveLength(0);
  });
});
