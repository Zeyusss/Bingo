// The job module schedules itself and builds a Prisma client at import, so both are stubbed before
// it is required. Everything under test is the real job code.
jest.mock("node-cron", () => ({
  schedule: () => ({ start: () => undefined, stop: () => undefined }),
  validate: () => true,
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

// The quoted delivery promise printed different days in different places.
//
// The row that asked for this said three sites. When it was cut, two of them had already moved:
// both order-service sites read through formatDay, and the two that still pinned UTC were the
// buyer's order page and the seller's. That is recorded here rather than silently cut down,
// because the next reader of the row will otherwise plan for a third site that no longer exists.
//
// orders.ts pinned UTC and said in a comment that the promise is a calendar date rather than an
// instant; formatDay reads Africa/Cairo; and order-notifications.job.ts passed day/month/year with
// no timeZone at all, so it read whatever zone the runtime happened to be in. An estimatedDeliveryAt
// of 2026-12-14T22:30:00Z is still 14 Dec in UTC and already 15 Dec in Cairo, so one product could
// print two days for one promise, and the email copy was the one nobody could reproduce.
//
// The decision is Cairo everywhere, through formatDay: the promise derives from a real instant, both
// sides of this marketplace read the day in Cairo, and a day early is the worst direction - the buyer
// waits on the wrong day.
import { readFileSync } from "fs";
import { join } from "path";
import { formatDay } from "../../packages/utils/date";

// The separating instant: 14 Dec 22:30 UTC is 15 Dec 00:30 in Cairo.
const SEPARATING = "2026-12-14T22:30:00.000Z";
// And one that is the same day in both, so the case cannot pass by shifting every day forward.
const SAME_DAY = "2026-12-14T09:00:00.000Z";

const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");

describe("the quoted delivery promise", () => {
  it("prints the reader's day for an instant that crosses midnight in Cairo", () => {
    expect(formatDay(SEPARATING)).toBe("15 Dec 2026");
    // The same helper, the same instant read in UTC, would say 14 Dec - which is the day the page
    // used to print for a promise that arrives on the 15th.
    expect(new Date(SEPARATING).toISOString().slice(0, 10)).toBe("2026-12-14");
  });

  it("does not shift a day that is the same in both zones", () => {
    expect(formatDay(SAME_DAY)).toBe("14 Dec 2026");
  });

  it("sends every promise site through the one reader", () => {
    const orders = read("apps/order-service/src/controllers/order/orders.ts");
    const job = read("apps/order-service/src/jobs/order-notifications.job.ts");

    // The page's promise line and the email's date both go through formatDay, and neither
    // hand-rolls the shape any more.
    expect(orders).toContain("Estimated delivery: ${formatDay(promisedAt)}");
    expect(job).toContain("quotedEstimate ? formatDay(quotedEstimate) : null");

    // The UTC pin is gone with its comment: one instant must not print as two days.
    expect(orders).not.toContain('timeZone: "UTC"');
    expect(orders).not.toContain("One date for everyone");
    expect(job).not.toContain('toLocaleDateString("en-GB"');

    // The two pages were the remaining sites, and the row that asked for this cut said three:
    // both order-service sites had already moved to formatDay before the pages did, which is why
    // the premise is corrected here rather than assumed. Each page read the promise as a calendar
    // date in UTC, which prints 14 Dec for an instant that is 15 Dec in Cairo.
    const buyer = read("apps/user-ui/src/app/(routes)/order/[orderId]/page.tsx");
    const seller = read("apps/seller-ui/src/app/(routes)/order/[id]/page.tsx");
    expect(buyer).toContain("{formatDay(order.estimatedDeliveryAt)}");
    expect(seller).toContain("{formatDay(order.estimatedDeliveryAt)}");
    expect(buyer).not.toContain('timeZone: "UTC"');
    expect(seller).not.toContain('timeZone: "UTC"');
  });
});

// The email site, driven through the real job rather than asserted on its source: the date the
// buyer's email carries for the same instant the page prints.
describe("the delivery email's promise", () => {
  const order = {
    id: "order-1",
    sessionId: "session-1",
    userId: "user-1",
    estimatedDeliveryAt: new Date(SEPARATING),
    deliveryStatus: "Shipped",
    paymentMethod: "Card",
    shippingAddress: { line1: "1 Nile St", city: "Cairo" },
    couponCode: null,
    subtotal: 1000,
    discountAmount: 0,
    total: 1000,
    items: [{ productId: "p1", quantity: 1 }],
  };

  const deps = () => {
    const sendEmail = jest.fn().mockResolvedValue(true);
    const prisma = {
      orders: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([{ id: order.id, sessionId: order.sessionId }])
          .mockResolvedValue([order]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      users: { findUnique: jest.fn().mockResolvedValue({ email: "buyer@example.test", name: "Buyer" }) },
      products: { findMany: jest.fn().mockResolvedValue([{ id: "p1", title: "Rug" }]) },
      shops: { findMany: jest.fn().mockResolvedValue([]) },
      notifications: { create: jest.fn().mockResolvedValue({}) },
    };
    const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
    return { prisma, sendEmail, logger };
  };

  it("names the method in words for a row stored as the channel the writers write", async () => {
    // The template prints this value verbatim. The writers store `cod` now, and without the shared
    // mapping a buyer would read "Payment Method: cod" in their confirmation.
    const { runOrderNotifications } = require("../../apps/order-service/src/jobs/order-notifications.job");
    const d = deps();
    d.prisma.orders.findMany = jest
      .fn()
      .mockResolvedValueOnce([{ id: order.id, sessionId: order.sessionId }])
      .mockResolvedValue([{ ...order, paymentMethod: "cod" }]);
    await runOrderNotifications(d as any);

    const data = d.sendEmail.mock.calls[0][3];
    expect(data.paymentMethod).toBe("Cash on Delivery");
  });

  it("carries the Cairo day for an instant that crosses midnight there", async () => {
    const { runOrderNotifications } = require("../../apps/order-service/src/jobs/order-notifications.job");
    const d = deps();
    await runOrderNotifications(d as any);

    expect(d.sendEmail).toHaveBeenCalled();
    const data = d.sendEmail.mock.calls[0][3];
    expect(data.estimatedDeliveryAt).toBe("15 Dec 2026");
  });
});
