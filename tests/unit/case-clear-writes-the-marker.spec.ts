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
    // The order's own log: the attribution appends its settlement in this same transaction.
    order_events: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // The write on these fixtures lands on 1: the row they carry has no stateVersion, so the
    // writer reads it as a row with no version and computes 1 - and the pipeline's own answer for
    // such a row is 1. Answering 2 told it the row had moved past the number it computed, which is
    // the shape the guard refuses.
    $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 } })),
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import { clearUnattributedRefund } from "../../apps/order-service/src/controllers/order";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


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
  // Two arguments: the handler is (req, res) and never calls next, and a third
  // argument is a type error the jest transform cannot see.
  await clearUnattributedRefund(
    { params: { id: "case-1" }, body, user: { id: "admin-1" } } as any,
    res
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

// Answers the marker write from the row the collection holds, and lets every other write in the
// transaction land: the mark clear runs before the marker write, so a double that evaluates it too
// refuses the request one write early and the case then asserts a write that is never attempted.
const answerMarkerWrites = (current: Record<string, any>) =>
  tx.orders.updateMany.mockImplementation(async (args: any) => {
    const data = args?.data ?? {};
    if (!("refundSettledMinor" in data || "refundSettledAt" in data)) return { count: 1 };
    return { count: whereMatches(args?.where, current) ? 1 : 0 };
  });

const markerWrites = () =>
  tx.orders.updateMany.mock.calls
    .map(([args]: any[]) => args)
    .filter((args: any) => args?.data && ("refundSettledMinor" in args.data || "refundSettledAt" in args.data));

const promotions = () =>
  tx.orders.updateMany.mock.calls
    .map(([args]: any[]) => args)
    .filter((args: any) => args?.data?.refundStatus === "refunded");

// The guard the promotion relies on lives in the where clause, so a mock that answers a
// fixed count makes every status look promotable. This reads the clause the way the
// database does, including the part that is easy to get wrong: `notIn` never matches a
// null column, which is why the guard carries the second `isSet: false` arm.
const promotionLands = (where: any, status: string | null | undefined) =>
  (where?.OR ?? []).some((arm: any) => {
    if (arm?.refundStatus?.notIn) return status !== null && status !== undefined && !arm.refundStatus.notIn.includes(status);
    if (arm?.refundStatus?.isSet === false) return status === null || status === undefined;
    return false;
  });

// The write's where, evaluated against the row the collection holds, because a double that answers a
// fixed count makes every row look writable - including one that moved between the read and the
// write, which is the whole question these two cases ask.
const whereMatches = (where: any, current: Record<string, any>): boolean => {
  if (!where) return true;
  if (Array.isArray(where.AND) && !where.AND.every((arm: any) => whereMatches(arm, current))) return false;
  if (Array.isArray(where.OR) && !where.OR.some((arm: any) => whereMatches(arm, current))) return false;
  return Object.entries(where).every(([field, want]: [string, any]) => {
    if (field === "AND" || field === "OR") return true;
    const have = current[field];
    if (want && typeof want === "object") {
      if ("isSet" in want) return want.isSet === false ? have === undefined : have !== undefined;
      return false;
    }
    return have === want;
  });
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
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
    // guarded on the figure this transaction just wrote: 300.00 + 200.00, and on the marker that
    // transaction read - the fixture's row carries 0, so the pin names 0 rather than the absent arm.
    expect(writes[0].where).toEqual({
      id: "order-1",
      refundedMinor: 500_00,
      AND: [{ refundSettledMinor: 0 }, { refundStatus: "manual_pending" }],
    });
    // the marker started at 0, so this write is the increment and never an assignment
    // to the total: a part refund followed by the rest has to add, not overwrite
    expect(writes[0].data).toMatchObject({
      refundSettledMinor: { increment: 200_00 },
      refundSettledAt: expect.any(Date),
    });
  });

  it("pins the marker the transaction read, not the one the route's read carried", async () => {
    // The figure this write raises the marker by was computed from the transaction's own read. The pin
    // has to name that same figure: a pin taken from the route's earlier read would match a row that
    // had already moved and let the write replace a marker above what it counted.
    // `readAs` writes both mocks, so the route's read is set AFTER it: the transaction's read says
    // 0.00 and the route's says 150.00, and the two genuinely disagree. A pin taken from the route's
    // read would name 150 and match a row that had already moved.
    readAs(row({ refundSettledMinor: 0 }));
    db.orders.findUnique.mockResolvedValue({ ...row({ refundSettledMinor: 150_00 }) });

    await run({ amountMinor: 200_00 });

    expect(markerWrites()[0].where.AND).toEqual([
      { refundSettledMinor: 0 },
      { refundStatus: "manual_pending" },
    ]);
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

  it("refuses the write when the row's status moved to refunded between the read and the write", async () => {
    // On a row with no marker the builder starts the column at the committed total when the status
    // says "refunded" and at this write's own amount otherwise - so the status is one of the three
    // inputs the figure was computed from, and it is read with the marker. A clear that lands in
    // between changes which of the two the figure should have been, and the undercounted direction
    // is the one that pays: a marker below what moved reads as "still owed" and a person pays a
    // decision that already settled. The write is refused instead.
    readAs(row({ refundSettledMinor: null, refundStatus: "manual_pending" }));
    // The row as the collection holds it after the add: 300.00 committed plus this 200.00 clear, and
    // the status moved. Only the marker write is evaluated against it - the mark clear above it is a
    // different write, and a double that refuses that one never reaches the write under test.
    const movedRow = row({ refundSettledMinor: null, refundStatus: "refunded", refundedMinor: 500_00 });
    answerMarkerWrites(movedRow);

    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(409);
    // The pin names the status the transaction read, not the one the row carries now.
    expect(markerWrites()[0].where.AND).toContainEqual({ refundStatus: "manual_pending" });
    expect(whereMatches(markerWrites()[0].where, movedRow)).toBe(false);
  });

  it("still clears a row whose status column was never written", async () => {
    // The other direction, and the reason the pin is not a bare equality: a row written before the
    // column existed carries no status at all, and that is exactly the markerless shape the arm
    // exists for. A `refundStatus: null` filter matches nothing on Mongo for such a row, so the
    // clear would refuse money it is supposed to record.
    const absent = row({ refundSettledMinor: null });
    delete (absent as any).refundStatus;
    readAs(absent);
    answerMarkerWrites({ ...absent, refundedMinor: 500_00 });

    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(markerWrites()[0].data.refundSettledMinor).toBe(200_00);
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
  it("promotes a row that nothing else owns", async () => {
    // 300.00 already on the books, a 200.00 clear, on a 500.00 order: the order has
    // been refunded in full, and a row left saying nothing is the shape a buyer reads
    // as Paid with all their money back.
    readAs(row({ refundStatus: null }));
    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    const promoted = promotions();
    expect(promoted).toHaveLength(1);
    expect(promoted[0].where).toEqual({
      id: "order-1",
      refundedMinor: 500_00,
      OR: [
        { refundStatus: { notIn: REFUND_DECIDED_STATES } },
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

  it("refuses a row with no total before it can call the order refunded", async () => {
    // A total of zero is an unknown price, not a free order: `refundedTotal >= 0` is true for
    // every figure, and the cap that prices this route cannot add money against a total nobody
    // knows. So the refusal happens at the cap, before the promotion is reached - which is why
    // the promotion's own zero-total conjunct is unreachable here and is kept for the shape of
    // the two gates rather than for this route. This case holds the refusal, because the
    // refusal is what stands between a zero-total row and a status claiming a finished refund.
    readAs(row({ total: 0, refundedMinor: 300_00 }));
    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(promotions()).toHaveLength(0);
    expect(markerWrites()).toHaveLength(0);
  });

  it("leaves a row whose own refund is still queued queued", async () => {
    // The money that arrived here is not the refund this row is waiting for: it came back
    // outside the row's own refund, so the queued one is still live money. Flipping the
    // status to "refunded" would take the row out of the expiry sweep and nobody would be
    // told, and a queued refund that stops being swept is money that stops moving.
    //
    // The mock applies the guard's own where clause, so this case fails on the narrower
    // list the promotion used to carry instead of passing on a count it never read.
    const state: any = row({ refundStatus: "pending" });
    readAs(state);
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.refundStatus === "refunded") {
        const lands = promotionLands(args.where, state.refundStatus);
        if (lands) Object.assign(state, args.data);
        return { count: lands ? 1 : 0 };
      }
      return { count: 1 };
    });

    const res = await run({ amountMinor: 200_00 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(state.refundStatus).toBe("pending");
    // the money still has to be recorded as moved: refusing the status write is not
    // permission to lose the figure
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
