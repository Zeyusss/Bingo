// Withdrawing the figure an order still owes.
//
// The figure is written by the unattributed clear, in the same write that takes the mark
// off the order, and the mark is what that route needs. So a figure recorded against the
// wrong order could not be taken off by anyone. This route is the way back, and the cases
// below are about the two things that make it safe rather than a way to blank a column:
// it refuses while the figure is what the queue prices from, and what it writes is a
// withdrawal - absent - and never a zero.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const tx = { orders: { updateMany: jest.fn() }, case_events: { create: jest.fn() } };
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
import { clearRefundOwed } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const tx = db.__tx;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async () => {
  const res = makeRes();
  // Two arguments: the handler answers through res and never calls next.
  await clearRefundOwed({ params: { id: "case-1" }, body: {}, user: { id: "admin-1" } } as any, res);
  return res;
};

// A row that carries a figure and a live refund: the shape the route refuses.
const live = {
  id: "order-1",
  total: 200,
  refundStatus: "manual_pending",
  refundedMinor: 50_00,
  refundOwedMinor: 30_00,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findUnique.mockResolvedValue({ id: "case-1", orderId: "order-1" });
  db.orders.findUnique.mockResolvedValue({ ...live });
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.case_events.create.mockResolvedValue({ id: "evt-1" });
});

describe("while the figure is load-bearing", () => {
  it("refuses, and names both the recorded figure and what the row would claim without it", async () => {
    const res = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    const message = res.json.mock.calls[0][0].message;
    // The recorded figure and the figure the row would claim, both in EGP: the refusal is
    // about two numbers, so a sentence that names one of them is not the refusal.
    expect(message).toContain("30.00");
    expect(message).toContain("200.00");
    expect(message).toContain("Nothing was changed");
  });

  it("writes nothing at all, not even an event", async () => {
    await run();

    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });

  it("still refuses when only the status is live and nothing has settled", async () => {
    // 0.00 recorded is not the case here; the case is that the fallback is the whole
    // remaining total, which is the largest claim the row can make.
    db.orders.findUnique.mockResolvedValue({ ...live, refundOwedMinor: 1 });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

describe("when nothing depends on the figure", () => {
  it("clears it on a row with no refund status", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ cleared: true, clearedMinor: 30_00 });
  });

  it("writes the cap and the base together, and pins the figure it read", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    await run();

    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundOwedMinor: 30_00 },
      // refundNote rides in the same statement: the queue prints the note wherever it is set, and
      // a sentence about a queued refund outliving the figure it explained is the shape this cut
      // is about. It is pinned here rather than in a case of its own because it is the same write.
      data: {
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundNote: null,
        updatedAt: expect.any(Date),
      },
    });
  });

  it("leaves the status and the money that moved alone", async () => {
    // The tempting shortcut is to clear the status too. That would make
    // hasRefundOnRecord false on an order money went back on, and every path that refuses
    // a second refund would stop refusing, so the write must not carry either field.
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    await run();

    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("refundStatus");
    expect(data).not.toHaveProperty("refundedMinor");
  });

  it("clears on an order whose refund is done, where the status alone prices it at nothing", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: "refunded", refundedMinor: 200_00 });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("clears a live row whose remaining total is already nothing", async () => {
    // The boundary the predicate actually draws: it is not "is the refund live" but "would
    // the row claim a figure", and a row with nothing left claims nothing.
    db.orders.findUnique.mockResolvedValue({
      ...live,
      refundedMinor: 200_00,
      refundSettledMinor: 200_00,
      refundOwedMinor: 30_00,
    });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe("the audit line", () => {
  it("carries the same action name as the sets, with the direction in the payload", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    await run();

    expect(tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "refund_attributed",
        // Absent, not zero: a clear that wrote 0 into the amount field would be the same false
        // figure the column is being cleared of, in the one field a reader is most likely to read.
        amountMinor: null,
        metadata: { refundOwedMinor: { from: 30_00, to: null } },
      }),
    });
  });

  it("says in words that absent is not zero, because a timeline is read by a person", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    await run();

    const note = tx.case_events.create.mock.calls[0][0].data.note;
    expect(note).toContain("30.00");
    expect(note).toContain("Nothing was set to zero");
  });

  it("records the admin who cleared it", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });

    await run();

    expect(tx.case_events.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ actorType: "admin", actorId: "admin-1" }),
    );
  });
});

describe("the states that are not a clear", () => {
  it("refuses when the order records no figure at all", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null, refundOwedMinor: null });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("nothing to clear");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the case does not exist", async () => {
    db.order_cases.findUnique.mockResolvedValue(null);

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(404);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the order does not exist", async () => {
    db.orders.findUnique.mockResolvedValue(null);

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(404);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

describe("a row that moves under the write", () => {
  it("refuses and records nothing, rather than clearing a figure nobody read", async () => {
    db.orders.findUnique.mockResolvedValue({ ...live, refundStatus: null });
    tx.orders.updateMany.mockResolvedValue({ count: 0 });

    const res = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("Nothing was changed");
    expect(tx.case_events.create).not.toHaveBeenCalled();
  });
});
