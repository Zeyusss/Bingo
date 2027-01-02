// The give-up notification tells an admin to resend an order's confirmation.
// That control had to exist, and its one hard rule is that it can never mail a
// buyer who already has the mail.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The two guards read the order's disputes as well as its refund column now.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  stripe: {},
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { resendOrderConfirmation } from "../../apps/order-service/src/controllers/order/order-confirmation";
import { resendableWhere } from "../../apps/order-service/src/utils/order-notify-filters";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (id = "6b13f28e8447711147fe1907") => {
  const res = makeRes();
  const next = jest.fn();
  await resendOrderConfirmation({ params: { orderId: id } } as any, res, next);
  return { res, next };
};

// The order the route reads: paid, never notified (so notifiedAt is absent, which
// the mock shows as null), no refund, no lease.
const resendableOrder = (over: Record<string, any> = {}) => ({
  id: "o1",
  status: "Paid",
  notifiedAt: null,
  refundStatus: null,
  notifyLeaseUntil: null,
  isDeleted: false,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue(resendableOrder());
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // No dispute unless a case installs one: `clearAllMocks` clears calls, not implementations.
  db.chargeback_disputes.findFirst.mockResolvedValue(null);
});

describe("resending an order's confirmation", () => {
  it("queues an abandoned order for the sweep and clears the give-up mark", async () => {
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    // The where is the sweep's own conditions for this order, and its clause
    // shape is asserted in optional-column-filters.spec.ts: a plain
    // `notifiedAt: null` here matched no order that was never notified, so the
    // route answered "already sent" to the one case it exists for.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: resendableWhere("6b13f28e8447711147fe1907", expect.any(Date)),
      data: {
        notifyPendingAt: expect.any(Date),
        notifyAbandonedAt: null,
        notifyAttempts: 0,
        lastNotifyError: null,
        notifyLeaseUntil: null,
           },
    });
  });

  it("refuses an order that already has the confirmation", async () => {
    db.orders.findUnique.mockResolvedValue(resendableOrder({ notifiedAt: new Date() }));
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    // The 409 is this read's answer: one read, and the row it returned is what refuses. Without a
    // positive count anywhere in the file, a case that answers 409 would stay green if the handler
    // read through another method, so the refusal would be proven by nothing.
    expect(db.orders.findUnique).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order whose dispute is undecided, with nothing on the refund column", async () => {
    // The window the shipping guard closes, on the mail door: the dispute decision has committed to
    // `chargeback_disputes` and the order's column has not been written, so the column alone would
    // answer "queued" for a mail the sweep will never send.
    db.chargeback_disputes.findFirst.mockResolvedValue({ id: "dispute-1" });
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/payment dispute/);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.findFirst.mock.calls[0][0].where).toEqual({
      orderId: "6b13f28e8447711147fe1907",
      state: { not: "won" },
    });
  });

  it("refuses an order with a refund on it, which the sweep will never mail", async () => {
    for (const refundStatus of ["refunded", "pending", "disputed"]) {
      db.orders.findUnique.mockResolvedValue(resendableOrder({ refundStatus }));
      const { res } = await run();

      expect(res.status).toHaveBeenCalledWith(409);
      expect(String(res.json.mock.calls[0][0].message)).toMatch(/refund/i);
      expect(db.orders.updateMany).not.toHaveBeenCalled();
      jest.clearAllMocks();
      db.orders.updateMany.mockResolvedValue({ count: 1 });
    }
  });

  it("refuses while a sweep holds the lease, instead of clearing it mid-send", async () => {
    db.orders.findUnique.mockResolvedValue(
      resendableOrder({ notifyLeaseUntil: new Date(Date.now() + 60_000) }),
    );
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/sweep is sending/i);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("says a sweep took it when the write loses the lease race", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    // The pre-check read saw a free lease; the claim lost to a sweep that
    // claimed in between, and the re-read is what tells the admin why.
    db.orders.findUnique
      .mockResolvedValueOnce(resendableOrder())
      .mockResolvedValueOnce(resendableOrder({ notifyLeaseUntil: new Date(Date.now() + 60_000) }));
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toMatch(/sweep is sending/i);
  });

  it("refuses when a sweep queued or sent it between the read and the write", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
  });

  it("refuses an order there is no confirmation for", async () => {
    db.orders.findUnique.mockResolvedValue(resendableOrder({ status: "Cancelled" }));
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toContain("Cancelled");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 404 for an order that is not there, or not an id", async () => {
    db.orders.findUnique.mockResolvedValue(null);
    expect((await run()).res.status).toHaveBeenCalledWith(404);

    // The malformed id is the half that has to be pinned harder. The same 404 and the same sentence
    // are what a missing order answers, so a status-only assertion passes with the guard moved below
    // the read - the handler would query the store for an id that cannot exist and answer 404 for a
    // different reason. The read count is the assertion that tells the two apart, and the count the
    // first run made is cleared so this is about the malformed run alone.
    db.orders.findUnique.mockClear();
    const { res } = await run("not-an-id");
    expect(res.status).toHaveBeenCalledWith(404);
    expect(String(res.json.mock.calls[0][0].message)).toBe("Order not found.");
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });
});
