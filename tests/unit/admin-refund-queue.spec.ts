// The refund queue: the refunds that need a person have to land on a screen.
//
// Nothing in admin-ui read refundStatus, so a refund the provider could not
// settle existed only as a notification that scrolled away. The list behind the
// screen is what these tests cover: which orders it holds, what it returns, and
// that it is paginated rather than unbounded.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import {
  getRefundsNeedingAttention,
  REFUND_QUEUE_STATUSES,
  REFUND_QUEUE_STUCK_ATTEMPTS,
} from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = (query: any = {}) => {
  const req: any = { query };
  const res = makeRes();
  return getRefundsNeedingAttention(req, res, jest.fn()).then(() => res);
};

const body = (res: any) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("getRefundsNeedingAttention", () => {
  it("holds the refunds a person has to act on, and the ones retrying cannot fix", async () => {
    await call();

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.isDeleted).toBe(false);
    expect(where.OR).toContainEqual({
      refundStatus: { in: [...REFUND_QUEUE_STATUSES] },
    });
    // A "pending" refund that the job has retried this many times is not still
    // in flight; it belongs in the same queue.
    expect(where.OR).toContainEqual({
      refundStatus: "pending",
      refundAttempts: { gte: REFUND_QUEUE_STUCK_ATTEMPTS },
    });
    expect(REFUND_QUEUE_STATUSES).toEqual(["manual", "manual_pending"]);
  });

  it("returns what a person working the queue needs, and not the whole order", async () => {
    db.orders.count.mockResolvedValue(1);
    db.orders.findMany.mockResolvedValue([
      {
        id: "o1",
        status: "Cancelled",
        refundStatus: "manual",
        refundError: "transfer_reversal_failed",
        totalAmount: 400,
        user: { id: "u1", name: "Buyer", email: "b@example.com" },
        shop: { id: "s1", name: "Shop" },
      },
    ]);

    const res = await call();

    const select = db.orders.findMany.mock.calls[0][0].select;
    for (const field of [
      "id",
      "status",
      "refundStatus",
      "refundError",
      "refundAttempts",
      "refundLastAttemptAt",
      "refundedMinor",
      "totalAmount",
    ]) {
      expect(select[field]).toBe(true);
    }
    // The buyer and the shop come as the three fields the queue shows, not as
    // whole rows.
    expect(select.user.select).toEqual({ id: true, name: true, email: true });
    expect(select.shop.select).toEqual({ id: true, name: true });
    // The queue has no use for addresses or line items, and a screen that
    // carries them is a screen that leaks them.
    expect(select.items).toBeUndefined();
    expect(select.shippingAddress).toBeUndefined();
    expect(select.paymentIntentId).toBeUndefined();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).orders).toHaveLength(1);
    expect(body(res).total).toBe(1);
  });

  it("shows the oldest attempt first, so the money waiting longest is at the top", async () => {
    await call();

    expect(db.orders.findMany.mock.calls[0][0].orderBy).toEqual([
      { refundLastAttemptAt: "asc" },
      { createdAt: "asc" },
    ]);
  });

  it("pages, and clamps a page size the client asks for", async () => {
    await call({ page: "-4", limit: "500" });
    const asked = db.orders.findMany.mock.calls[0][0];
    expect(asked.take).toBe(50);
    expect(asked.skip).toBe(0);

    jest.clearAllMocks();
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(120);
    const res = await call({ page: "3", limit: "20" });
    expect(db.orders.findMany.mock.calls[0][0].skip).toBe(40);
    expect(body(res).totalPages).toBe(6);
  });

  it("reads the count with the same filter as the rows", async () => {
    await call();
    expect(db.orders.count.mock.calls[0][0].where).toEqual(
      db.orders.findMany.mock.calls[0][0].where
    );
  });

  it("passes a database failure to the error handler instead of answering 200", async () => {
    db.orders.findMany.mockRejectedValue(new Error("mongo down"));
    const req: any = { query: {} };
    const res = makeRes();
    const next = jest.fn();

    await getRefundsNeedingAttention(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});

// The queue's own judgement: the sentence an operator reads, what is still owed,
// and how long the money has been waiting.
import {
  refundOutstanding,
  refundReason,
  waitedFor,
} from "../../apps/admin-ui/src/utils/refund-queue";

describe("refundReason", () => {
  it("says what has to happen, per state", () => {
    expect(refundReason({ id: "o", refundStatus: "manual" })).toBe(
      "The payment provider could not send this refund, so it has to be sent by hand."
    );
    expect(refundReason({ id: "o", refundStatus: "manual_pending" })).toContain(
      "has not been finished"
    );
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 4 })).toContain(
      "after 4 attempts"
    );
    expect(refundReason({ id: "o", refundStatus: "pending", refundAttempts: 1 })).toContain(
      "after 1 attempt."
    );
    // An unknown state still lands somewhere a person can act on.
    expect(refundReason({ id: "o", refundStatus: "something-new" })).toContain("needs a person");
  });
});

describe("refundOutstanding", () => {
  it("is the order total less what already went back, never negative", () => {
    expect(refundOutstanding({ id: "o", totalAmount: 400, refundedMinor: 0 })).toBe(400);
    expect(refundOutstanding({ id: "o", totalAmount: 400, refundedMinor: 25000 })).toBe(150);
    expect(refundOutstanding({ id: "o", totalAmount: 400, refundedMinor: 50000 })).toBe(0);
    expect(refundOutstanding({ id: "o" })).toBe(0);
  });
});

describe("waitedFor", () => {
  it("reads as time passed, and says when nothing was attempted", () => {
    expect(waitedFor(null)).toBe("not attempted yet");
    expect(waitedFor("not a date")).toBe("not attempted yet");
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    expect(waitedFor(ago(2 * 60 * 1000))).toBe("2 min ago");
    expect(waitedFor(ago(3 * 60 * 60 * 1000))).toBe("3 hours ago");
    expect(waitedFor(ago(25 * 60 * 60 * 1000))).toBe("1 day ago");
  });
});

// What a person actually sees on the queue, rendered without a browser.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RefundsTable from "../../apps/admin-ui/src/app/dashboard/refunds/RefundsTable";

describe("the refund queue table", () => {
  const row = {
    id: "66f1a2b3c4d5e6f708091234",
    status: "Cancelled",
    totalAmount: 400,
    refundStatus: "manual",
    refundError: "transfer_reversal_failed",
    refundAttempts: 2,
    refundLastAttemptAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    refundedMinor: 0,
    user: { id: "u1", name: "Nour", email: "nour@example.com" },
    shop: { id: "s1", name: "Cairo Crafts" },
  };

  it("shows the order, the money still owed, why it is there and the provider's reason", () => {
    const html = renderToStaticMarkup(React.createElement(RefundsTable, { rows: [row] }));

    expect(html).toContain("#08091234");
    expect(html).toContain('href="/order/66f1a2b3c4d5e6f708091234"');
    expect(html).toContain("Nour");
    expect(html).toContain("nour@example.com");
    expect(html).toContain("Cairo Crafts");
    expect(html).toContain("400.00 EGP");
    expect(html).toContain("sent by hand");
    expect(html).toContain("transfer_reversal_failed");
    expect(html).toContain("3 hours ago");
  });

  it("says the queue is empty, and says so differently when it could not be read", () => {
    expect(renderToStaticMarkup(React.createElement(RefundsTable, { rows: [] }))).toContain(
      "No refund needs a person right now."
    );
    expect(
      renderToStaticMarkup(React.createElement(RefundsTable, { rows: [], error: "boom" }))
    ).toContain("could not be read");
  });
});
