// The give-up notification tells an admin to resend an order's confirmation.
// That control had to exist, and its one hard rule is that it can never mail a
// buyer who already has the mail.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  stripe: {},
  completeOrders: jest.fn(),
  handlePaidOrderOutOfStock: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { resendOrderConfirmation } from "../../apps/order-service/src/controllers/order/order-confirmation";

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

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({ id: "o1", status: "Paid", notifiedAt: null, isDeleted: false });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("resending an order's confirmation", () => {
  it("queues an abandoned order for the sweep and clears the give-up mark", async () => {
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "6b13f28e8447711147fe1907", notifiedAt: null },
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
    db.orders.findUnique.mockResolvedValue({ id: "o1", status: "Paid", notifiedAt: new Date(), isDeleted: false });
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when a sweep queued or sent it between the read and the write", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
  });

  it("refuses an order there is no confirmation for", async () => {
    db.orders.findUnique.mockResolvedValue({ id: "o1", status: "Cancelled", notifiedAt: null, isDeleted: false });
    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0].message)).toContain("Cancelled");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 404 for an order that is not there, or not an id", async () => {
    db.orders.findUnique.mockResolvedValue(null);
    expect((await run()).res.status).toHaveBeenCalledWith(404);
    expect((await run("not-an-id")).res.status).toHaveBeenCalledWith(404);
  });
});
