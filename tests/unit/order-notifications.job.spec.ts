// The confirmation email and the seller/admin alerts used to be sent inside the
// Stripe webhook: a slow SMTP server held the delivery open and a crash between
// marking the order paid and sending lost the mail for good. These checks pin
// what the sweep sends, what it marks, and what it retries.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("node-cron", () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { runOrderNotifications } from "../../apps/order-service/src/jobs/order-notifications.job";

const orderA = {
  id: "o1",
  sessionId: "sess-1",
  shopId: "shop-1",
  userId: "u1",
  total: 100,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: { name: "Zeyad", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
  paymentMethod: "Credit Card",
  notifyAttempts: 0,
  items: [{ productId: "p1", quantity: 1, price: 100, selectedOptions: {} }],
};
const orderB = {
  ...orderA,
  id: "o2",
  shopId: "shop-2",
  total: 50,
  items: [{ productId: "p2", quantity: 1, price: 50, selectedOptions: {} }],
};

const makeDeps = (due: any[]) => {
  const db = {
    orders: {
      findMany: jest.fn().mockResolvedValue(due),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: {
      findUnique: jest.fn().mockResolvedValue({ name: "Zeyad", email: "z@example.com" }),
      findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }),
    },
    shops: {
      findMany: jest.fn().mockResolvedValue([
        { id: "shop-1", sellerId: "seller-1" },
        { id: "shop-2", sellerId: "seller-2" },
      ]),
    },
    products: {
      findMany: jest.fn().mockResolvedValue([
        { id: "p1", title: "Mug" },
        { id: "p2", title: "Plate" },
      ]),
    },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  const sendEmail = jest.fn().mockResolvedValue(true);
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  return { db, deps: { prisma: db, sendEmail, logger } as any };
};

beforeEach(() => jest.clearAllMocks());

describe("order notifications sweep", () => {
  it("sends one email for a two-shop session and marks both orders", async () => {
    const { db, deps } = makeDeps([orderA, orderB]);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 1, failed: 0, exhausted: 0 });
    expect(deps.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, template, data] = (deps.sendEmail as jest.Mock).mock.calls[0];
    expect(to).toBe("z@example.com");
    expect(subject).toBe("Your Bingo Order Confirmation");
    expect(template).toBe("order-confirmation");
    // Both shops' lines are in the one message, and both order ids are named.
    expect(data.orderItems).toHaveLength(2);
    expect(data.orderIds).toEqual(["o1", "o2"]);
    expect(data.total).toBe(150);

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1", "o2"] } },
      data: { notifiedAt: expect.any(Date), lastNotifyError: null },
    });
  });

  it("alerts each seller and an admin once", async () => {
    const { db, deps } = makeDeps([orderA, orderB]);

    await runOrderNotifications(deps);

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toEqual(expect.arrayContaining(["seller-1", "seller-2", "admin-1"]));
    expect(receivers.filter((r: string) => r === "admin-1")).toHaveLength(1);
  });

  it("leaves the order queued when the mail does not send", async () => {
    const { db, deps } = makeDeps([orderA]);
    (deps.sendEmail as jest.Mock).mockResolvedValue(false);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 0, failed: 1, exhausted: 0 });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { notifyAttempts: { increment: 1 }, lastNotifyError: "confirmation email did not send" },
    });
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ notifiedAt: expect.any(Date) }) }),
    );
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("only reads orders that carry the marker and have retries left", async () => {
    const { db, deps } = makeDeps([]);

    await runOrderNotifications(deps);

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      notifyPendingAt: { not: null },
      notifiedAt: null,
      notifyAttempts: { lt: 5 },
    });
  });

  it("does nothing when nothing is owed", async () => {
    const { db, deps } = makeDeps([]);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 0, sent: 0, failed: 0, exhausted: 0 });
    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("counts the attempt that exhausts the retries and says so once", async () => {
    const { db, deps } = makeDeps([{ ...orderA, notifyAttempts: 4 }]);
    (deps.sendEmail as jest.Mock).mockResolvedValue(false);

    await runOrderNotifications(deps);

    const logged = (deps.logger.error as jest.Mock).mock.calls.map((c: any) => String(c[0])).join(" ");
    expect(logged).toContain("no longer retried");
  });

  it("keeps the confirmation marked sent when only a seller alert fails", async () => {
    const { db, deps } = makeDeps([orderA]);
    db.notifications.create.mockRejectedValue(new Error("mongo down"));

    const result = await runOrderNotifications(deps);

    // Resending the email to retry a notification would mail the buyer twice.
    expect(result.sent).toBe(1);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { notifiedAt: expect.any(Date), lastNotifyError: null },
    });
    const logged = (deps.logger.error as jest.Mock).mock.calls.map((c: any) => String(c[0])).join(" ");
    expect(logged).toContain("notification failed");
  });
});
