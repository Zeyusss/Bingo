// The confirmation email and the seller/admin alerts used to be sent inside the
// Stripe webhook: a slow SMTP server held the delivery open and a crash between
// marking the order paid and sending lost the mail for good. These checks pin
// what the sweep sends, what it marks, what it retries, and the two things that
// must not happen: a second email for the same payment, and a paid order whose
// confirmation quietly disappears after the last retry.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  // The sweep's own dependencies are injected in every case below, but the scheduled tick
  // closes over this module's client, so the run-record cases need a client they can
  // program. Every method is a jest.fn() and nothing runs until a case wires it.
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn() },
    products: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("node-cron", () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import cron from "node-cron";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { sendEmail } from "@packages/mail";
import prisma from "@packages/libs/prisma";
import { guardSharedDouble } from "../helpers/shared-double-guard";
import { runOrderNotifications } from "../../apps/order-service/src/jobs/order-notifications.job";
import { giveUpWhere } from "../../apps/order-service/src/utils/order-notify-filters";

// Read before any beforeEach clears the mocks: the module registers its tick
// once, at import.
const registeredTick = (cron.schedule as unknown as jest.Mock).mock.calls[0]?.[1];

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
  lastNotifyError: null,
  items: [{ productId: "p1", quantity: 1, price: 100, selectedOptions: {} }],
};
const orderB = {
  ...orderA,
  id: "o2",
  shopId: "shop-2",
  total: 50,
  items: [{ productId: "p2", quantity: 1, price: 50, selectedOptions: {} }],
};
const orderC = {
  ...orderA,
  id: "o3",
  sessionId: "sess-3",
  shopId: "shop-3",
  total: 30,
  items: [{ productId: "p3", quantity: 1, price: 30, selectedOptions: {} }],
};

const makeDeps = (candidates: any[], rows: any[]) => {
  const db = {
    orders: {
      // The sweep reads twice: candidate rows to choose the sessions, then all
      // the orders of those sessions.
      findMany: jest
        .fn()
        .mockImplementation((args: any) => Promise.resolve(args?.take ? candidates : rows)),
      // A claim only succeeds when it moves every order of the group.
      updateMany: jest
        .fn()
        .mockImplementation((args: any) =>
          Promise.resolve({ count: args?.where?.id?.in?.length ?? 1 }),
        ),
    },
    users: {
      findUnique: jest.fn().mockResolvedValue({ name: "Zeyad", email: "z@example.com" }),
      findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }),
    },
    shops: {
      // Honours the where, the way the database does: the confirmation names the
      // shops of this session, and a mock that returned every shop would name
      // shops the buyer never bought from.
      findMany: jest.fn().mockImplementation(async ({ where }: any) => {
        const all = [
          { id: "shop-1", sellerId: "seller-1", name: "Cairo Bazaar" },
          { id: "shop-2", sellerId: "seller-2", name: "Nile Goods" },
          { id: "shop-3", sellerId: "seller-3", name: "Delta Supply" },
        ];
        const wanted = where?.id?.in;
        return Array.isArray(wanted) ? all.filter((shop) => wanted.includes(shop.id)) : all;
      }),
    },
    products: {
      findMany: jest.fn().mockResolvedValue([
        { id: "p1", title: "Mug" },
        { id: "p2", title: "Plate" },
        { id: "p3", title: "Bowl" },
      ]),
    },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  const sendEmail = jest.fn().mockResolvedValue(true);
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  return { db, deps: { prisma: db, sendEmail, logger } as any };
};

const loggedText = (deps: any) =>
  (deps.logger.error as jest.Mock).mock.calls.map((c: any) => String(c[0])).join(" ");

// The imported client is created once at module load and never re-created, and its members are bare
// jest.fn() with no implementations - the mock's own comment says nothing runs until a case wires it.
// Six cases read answers they never installed, so this is a leak, not a factory with implementations
// to preserve: the implementations the sweep depends on live on makeDeps, the per-case double the
// injected cases build. Every member is reset here, so the reset is the instrument and the call below
// records that the file was judged rather than forgotten.
beforeEach(() => {
  jest.clearAllMocks();
  (prisma as any).orders.findMany.mockReset();
  (prisma as any).orders.updateMany.mockReset();
  (prisma as any).users.findUnique.mockReset();
  (prisma as any).users.findFirst.mockReset();
  (prisma as any).shops.findMany.mockReset();
  (prisma as any).products.findMany.mockReset();
  (prisma as any).notifications.create.mockReset();
});
// Nothing to watch: every member is reset in the hook above, which is the stronger instrument.
guardSharedDouble("order-notifications-job client", prisma as any, [], { expectNone: true });


describe("order notifications sweep", () => {
  it("sends one email for a two-shop session and marks both orders", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA, orderB]);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 1, failed: 0, exhausted: 0, skipped: 0 });
    expect(deps.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, template, data] = (deps.sendEmail as jest.Mock).mock.calls[0];
    expect(to).toBe("z@example.com");
    expect(subject).toBe("Your Bingo Order Confirmation");
    expect(template).toBe("order-confirmation");
    // Both shops' lines are in the one message, and both order ids are named.
    expect(data.orderItems).toHaveLength(2);
    expect(data.orderIds).toEqual(["o1", "o2"]);
    expect(data.total).toBe(150);
    expect(data).not.toHaveProperty("shippingFee");

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1", "o2"] } },
      data: { notifiedAt: expect.any(Date), lastNotifyError: null, notifyLeaseUntil: null      },
    });
  });

  it("dates the confirmation in the marketplace's format, not the runtime's", async () => {
    // An email is formatted once and frozen for every recipient, so the locale it is
    // formatted in is the locale they all read. `toLocaleDateString()` with no argument
    // answers the runtime's locale and its numeric form - "12/14/2026" on this stack - which
    // half the world reads as 12 April. A month word cannot be read the other way round.
    //
    // The instant is what makes this a check on the day and not only on the shape: 22:30 UTC
    // on 14 December is still 14 December in UTC and already 15 December in Cairo, so a
    // formatter reading the UTC day prints "14 Dec 2026". The exact string below pins the
    // format and the day at once, and a hardcoded literal cannot pass it.
    const orderDateAt = async (instant: string) => {
      const { deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
      jest.useFakeTimers({ now: new Date(instant) });
      try {
        await runOrderNotifications(deps);
      } finally {
        jest.useRealTimers();
      }
      const [, , , data] = (deps.sendEmail as jest.Mock).mock.calls[0];
      return data.orderDate as string;
    };

    // 22:30 UTC on 14 December is still 14 December in UTC and already 15 December in Cairo.
    const first = await orderDateAt("2026-12-14T22:30:00Z");
    expect(first).toBe("15 Dec 2026");
    expect(first).not.toMatch(/\d+\/\d+\/\d+/);
    // A day later the same relation holds one day on: 16 December in Cairo, 15 December in
    // UTC. Two instants with two different expected days, so no constant satisfies both.
    expect(await orderDateAt("2026-12-15T22:30:00Z")).toBe("16 Dec 2026");
  });

  it("claims the group before sending, so a second sweep cannot send it again", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);

    await runOrderNotifications(deps);

    const [claim] = db.orders.updateMany.mock.calls;
    expect(claim[0].where.id).toEqual({ in: ["o1"] });
    // Same conditions as the read: a cancel or refund between the two loses the claim.
    expect(claim[0].where.status).toEqual({ notIn: ["Cancelled", "abandoned", "pending_payment"] });
    expect(JSON.stringify(claim[0].where.AND)).toContain('"refundStatus":{"isSet":false}');
    expect(claim[0].data).toEqual({ notifyLeaseUntil: expect.any(Date) });
    // The claim happens before the send, not after it.
    expect(db.orders.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      (deps.sendEmail as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it("sends nothing when another run already holds the lease", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    db.orders.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await runOrderNotifications(deps);

    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(result).toEqual({ groups: 1, sent: 0, failed: 0, exhausted: 0, skipped: 1 });
  });

  it("reads every order of a session, so a session cannot be split across two batches", async () => {
    // The candidate page ends between o1 and o2, which share a session.
    const { db, deps } = makeDeps(
      [{ id: "o1", sessionId: "sess-1" }, { id: "o3", sessionId: "sess-3" }],
      [orderA, orderB, orderC],
    );

    const result = await runOrderNotifications(deps);

    expect(result.groups).toBe(2);
    expect(deps.sendEmail).toHaveBeenCalledTimes(2);
    const emails = (deps.sendEmail as jest.Mock).mock.calls.map((c: any) => c[3].orderIds);
    expect(emails).toContainEqual(["o1", "o2"]);
    expect(emails).toContainEqual(["o3"]);
    // The second read asks for the sessions, not for the ids of the first page.
    const secondRead = db.orders.findMany.mock.calls[1][0];
    expect(JSON.stringify(secondRead.where)).toContain('"sessionId":{"in":["sess-1","sess-3"]}');
  });

  it("alerts each seller and an admin once", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA, orderB]);

    await runOrderNotifications(deps);

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toEqual(expect.arrayContaining(["seller-1", "seller-2", "admin-1"]));
    expect(receivers.filter((r: string) => r === "admin-1")).toHaveLength(1);
  });

  it("leaves the order queued when the mail does not send", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    (deps.sendEmail as jest.Mock).mockResolvedValue(false);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 0, failed: 1, exhausted: 0, skipped: 0 });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: {
        notifyAttempts: { increment: 1 },
        lastNotifyError: "confirmation email did not send",
        notifyLeaseUntil: null,
           },
    });
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ notifiedAt: expect.any(Date) }) }),
    );
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("only reads orders that carry the marker, are still live, and hold no lease", async () => {
    const { db, deps } = makeDeps([], []);

    await runOrderNotifications(deps);

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.notifyPendingAt).toEqual({ not: null });
    // Absent, not null: Prisma on Mongo matches a plain null against none of
    // these, which is how the first version read zero orders in the e2e.
    const clauses = JSON.stringify(where.AND);
    for (const field of ["notifiedAt", "notifyAbandonedAt", "refundStatus"]) {
      expect(clauses).toContain(`{"OR":[{"${field}":null},{"${field}":{"isSet":false}}]}`);
    }
    expect(where.notifiedAt).toBeUndefined();
    // A never-claimed row has no lease field at all. Without the absent arm it
    // matches neither null nor "before now", and the sweep reads nothing.
    expect(clauses).toContain('{"notifyLeaseUntil":{"isSet":false}}');
    // A dashboard refund leaves status Paid and sets refundStatus, so the
    // buyer is not told their order was placed after the money came back.
    // A buyer who cancelled or was refunded before the sweep must not be told
    // their order was placed.
    expect(where.status).toEqual({ notIn: ["Cancelled", "abandoned", "pending_payment"] });
  });

  it("does nothing when nothing is owed", async () => {
    const { db, deps } = makeDeps([], []);

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 0, sent: 0, failed: 0, exhausted: 0, skipped: 0 });
    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("gives up loudly on the attempt that exhausts the retries", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [{ ...orderA, notifyAttempts: 4 }]);
    (deps.sendEmail as jest.Mock).mockResolvedValue(false);

    const result = await runOrderNotifications(deps);

    expect(result.exhausted).toBe(1);
    // A terminal field, so the row leaves every later sweep...
    // The write carries the attempts clause, so a resend that zeroed them
    // disarms this give-up instead of re-abandoning the order it re-queued.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: giveUpWhere(["o1"], 5),
      data: { notifyAbandonedAt: expect.any(Date), notifyLeaseUntil: null      },
    });
    // ...and an admin notification, because the buyer is owed a mail that will
    // never be sent automatically.
    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data);
    const giveUp = notices.find((n: any) => n.title === "Order confirmation could not be sent");
    expect(giveUp).toBeTruthy();
    expect(giveUp.receiverId).toBe("admin-1");
    expect(giveUp.message).toContain("o1");
    expect(loggedText(deps)).toContain("no longer retried");
  });

  it("gives up on a row that reached the cap without being marked", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [{ ...orderA, notifyAttempts: 5 }]);

    const result = await runOrderNotifications(deps);

    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(result.exhausted).toBe(1);
    // The write carries the attempts clause, so a resend that zeroed them
    // disarms this give-up instead of re-abandoning the order it re-queued.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: giveUpWhere(["o1"], 5),
      data: { notifyAbandonedAt: expect.any(Date), notifyLeaseUntil: null      },
    });
  });

  it("keeps the confirmation marked sent when only a seller alert fails", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    db.notifications.create.mockRejectedValue(new Error("mongo down"));

    const result = await runOrderNotifications(deps);

    // Resending the email to retry a notification would mail the buyer twice.
    expect(result.sent).toBe(1);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["o1"] } },
      data: { notifiedAt: expect.any(Date), lastNotifyError: null, notifyLeaseUntil: null      },
    });
    expect(loggedText(deps)).toContain("notification failed");
  });

  it("takes a lock that expires before the next tick", async () => {
    (acquireCronLock as jest.Mock).mockResolvedValue(false);

    await registeredTick();

    // The job runs every two minutes; a longer lock would turn that into four.
    expect(acquireCronLock).toHaveBeenCalledWith("order-notifications", 110_000);
  });
});

// Row 228: both admin alerts in this job resolved their recipient with a bare
// findFirst, so a run with no admin account dropped them with no trace. These
// pin the trace and pin that the run still finishes.
describe("the admin alerts when there is no admin account", () => {
  it("says the platform order alert was not written, and still sends the buyer's mail", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    db.users.findFirst.mockResolvedValue(null);

    const result = await runOrderNotifications(deps);

    expect(result.sent).toBe(1);
    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data.title);
    expect(notices).not.toContain("Platform Order Alert");
    expect(deps.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("the platform order alert was not written"),
    );
    // The recipient query still asks for the oldest admin rather than any one.
    expect(db.users.findFirst).toHaveBeenCalledWith({
      where: { role: "admin" },
      // The flags are selected now, so an admin who was deleted or blocked can be
      // skipped instead of winning the pick forever.
      select: { id: true, isDeleted: true, isBlocked: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("says the give-up notice was not written, and gives up anyway", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [{ ...orderA, notifyAttempts: 4 }]);
    (deps.sendEmail as jest.Mock).mockResolvedValue(false);
    db.users.findFirst.mockResolvedValue(null);

    const result = await runOrderNotifications(deps);

    expect(result.exhausted).toBe(1);
    const notices = db.notifications.create.mock.calls.map((c: any) => c[0].data.title);
    expect(notices).not.toContain("Order confirmation could not be sent");
    expect(deps.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("the notice that its confirmation could not be sent was not written"),
    );
  });
});

// Row 220: the confirmation used to promise a shipping email that is never sent
// and quote "3-5 business days" that no shop committed to. What the job puts in
// the mail is what these pin: a date only when the order carries one, and
// otherwise the shop that ships it.
describe("the confirmation's delivery line", () => {
  it("names the shop that ships the order when no date was set", async () => {
    const { deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);

    await runOrderNotifications(deps);

    const data = (deps.sendEmail as jest.Mock).mock.calls[0][3];
    expect(data.estimatedDeliveryAt).toBeNull();
    expect(data.shipsFromNote).toBe("This order ships from Cairo Bazaar.");
  });

  it("renders the date the order carries, and not the shop line", async () => {
    const { deps } = makeDeps(
      [{ id: "o1", sessionId: "sess-1" }],
      [{ ...orderA, estimatedDeliveryAt: new Date("2026-12-12T00:00:00Z") }],
    );

    await runOrderNotifications(deps);

    const data = (deps.sendEmail as jest.Mock).mock.calls[0][3];
    expect(data.estimatedDeliveryAt).toBe("12 Dec 2026");
  });

  it("names every shop when a session spans more than one", async () => {
    const { deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA, orderB]);

    await runOrderNotifications(deps);

    const data = (deps.sendEmail as jest.Mock).mock.calls[0][3];
    expect(data.shipsFromNote).toBe("Each shop sends its own delivery: Cairo Bazaar, Nile Goods.");
  });

  // A value no calendar can read must not become "Invalid Date" in the promise
  // line: the mail says who ships instead.
  it("treats a date it cannot read as no date at all", async () => {
    const { deps } = makeDeps(
      [{ id: "o1", sessionId: "sess-1" }],
      [{ ...orderA, estimatedDeliveryAt: new Date("not a date") }],
    );

    await runOrderNotifications(deps);

    const data = (deps.sendEmail as jest.Mock).mock.calls[0][3];
    expect(data.estimatedDeliveryAt).toBeNull();
    expect(data.shipsFromNote).toBe("This order ships from Cairo Bazaar.");
  });

  // A group that spans shops must not quote the earlier commitment as if it
  // applied to both, so a partly-dated group falls back to the shop line.
  it("falls back to the shop line when only some of the orders carry a date", async () => {
    const { deps } = makeDeps(
      [{ id: "o1", sessionId: "sess-1" }],
      [{ ...orderA, estimatedDeliveryAt: new Date("2026-12-12T00:00:00Z") }, orderB],
    );

    await runOrderNotifications(deps);

    const data = (deps.sendEmail as jest.Mock).mock.calls[0][3];
    expect(data.estimatedDeliveryAt).toBeNull();
    expect(data.shipsFromNote).toContain("Each shop sends its own delivery");
  });
});

// Row 669. The sweep catches a failure per group so the rest of the batch still runs, and
// the scheduled wrapper used to record Success whenever that catch meant the body did not
// throw. A notification store down for a day therefore read as a healthy job, on the one
// surface an operator opens to decide whether the system is healthy.
//
// These drive the scheduled tick rather than runOrderNotifications, because the record is
// written by the tick: a case at the sweep's level would pass on a wrapper that threw the
// counts away. The third state the dashboard shows - did not run - is the absence of a
// record, which is why the lock case asserts the call never happens rather than what it
// says.
describe("what the scheduled run records (row 669)", () => {
  const client = prisma as any;

  const wireSweep = (candidates: any[], rows: any[]) => {
    client.orders.findMany.mockImplementation((args: any) =>
      Promise.resolve(args?.take ? candidates : rows),
    );
    client.orders.updateMany.mockImplementation((args: any) =>
      Promise.resolve({ count: args?.where?.id?.in?.length ?? 1 }),
    );
    client.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "z@example.com" });
    client.users.findFirst.mockResolvedValue({ id: "admin-1" });
    client.shops.findMany.mockResolvedValue([
      { id: "shop-1", sellerId: "seller-1", name: "Cairo Bazaar" },
      { id: "shop-3", sellerId: "seller-3", name: "Delta Supply" },
    ]);
    client.products.findMany.mockResolvedValue([
      { id: "p1", title: "Mug" },
      { id: "p3", title: "Bowl" },
    ]);
    client.notifications.create.mockResolvedValue({});
    (acquireCronLock as jest.Mock).mockResolvedValue(true);
  };

  const recordedRun = () => {
    const calls = (recordJobRun as jest.Mock).mock.calls;
    return calls[calls.length - 1]?.[1];
  };

  it("records Success when every group sends", async () => {
    wireSweep([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    (sendEmail as unknown as jest.Mock).mockResolvedValue(true);

    await registeredTick();

    expect(recordedRun()).toMatchObject({
      status: "Success",
      details: { groups: 1, sent: 1, failed: 0, exhausted: 0 },
    });
    expect(recordedRun().error).toBeUndefined();
  });

  it("records Failed when every group fails, so an outage is not a green run", async () => {
    wireSweep(
      [
        { id: "o1", sessionId: "sess-1" },
        { id: "o3", sessionId: "sess-3" },
      ],
      [orderA, orderC],
    );
    (sendEmail as unknown as jest.Mock).mockResolvedValue(false);

    await registeredTick();

    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.details).toMatchObject({ groups: 2, sent: 0, failed: 2 });
    // The line a person reads in the detail view, not a bare word.
    expect(run.error).toContain("2 of 2 groups failed");
  });

  // The case a two-state fix written as "failed only when nothing sent" would pass by
  // collapsing the partial run back into a green one. The job's work is delivering what is
  // owed, so a run that delivered some and failed the rest did not do its work.
  it("records Failed when only some groups fail", async () => {
    wireSweep(
      [
        { id: "o1", sessionId: "sess-1" },
        { id: "o3", sessionId: "sess-3" },
      ],
      [orderA, orderC],
    );
    (sendEmail as unknown as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await registeredTick();

    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.details).toMatchObject({ groups: 2, sent: 1, failed: 1 });
  });

  it("records nothing when another run holds the lock, so did-not-run stays separable", async () => {
    (acquireCronLock as jest.Mock).mockResolvedValue(false);

    await registeredTick();

    expect(recordJobRun).not.toHaveBeenCalled();
  });
});

// Row 669's sibling. The mail has gone by the time the stamp is written, so a stamp that
// fails is not a failed group: it used to fall into the group's catch, which incremented
// the attempts and cleared the lease, and the next run mailed the same buyer the same
// confirmation. The comment above the send accepts that a crash between the send and the
// mark duplicates once; this is the same duplicate reached without a crash.
describe("a stamp that does not land after the mail went", () => {
  const stampArgs = (args: any) => Boolean(args?.data?.notifiedAt);

  it("retries the stamp once instead of counting the group as failed", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    const updateMany = db.orders.updateMany as jest.Mock;
    const writes = updateMany.getMockImplementation()!;
    let stampAttempts = 0;
    updateMany.mockImplementation((args: any) => {
      if (stampArgs(args) && stampAttempts++ === 0) {
        return Promise.reject(new Error("write conflict"));
      }
      return writes(args);
    });

    const result = await runOrderNotifications(deps);

    // The group is sent, not failed: the buyer has their confirmation.
    expect(result).toEqual({ groups: 1, sent: 1, failed: 0, exhausted: 0, skipped: 0 });
    expect(stampAttempts).toBe(2);
    // And nothing wrote a failed attempt on the row, which is what cleared the lease.
    expect(db.orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ notifyAttempts: { increment: 1 } }) }),
    );
    expect(loggedText(deps)).toContain("retrying once");
  });

  // A pin, not a regression guard. The old implementation also counted this group as
  // sent and its log line also carried the order id, so this case is green under either
  // one: it holds the behaviour in place and proves nothing about the fix. The case above
  // is the one that reds when the bare stamp is restored. Counted as coverage it would be
  // a case that cannot fail for the reason it claims.
  it("still counts the group sent when the stamp lands short, and names the orders", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    const updateMany = db.orders.updateMany as jest.Mock;
    const writes = updateMany.getMockImplementation()!;
    updateMany.mockImplementation((args: any) =>
      stampArgs(args) ? Promise.resolve({ count: 0 }) : writes(args),
    );

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 1, failed: 0, exhausted: 0, skipped: 0 });
    expect(loggedText(deps)).toContain("were not marked notified");
    expect(loggedText(deps)).toContain("o1");
  });

  // The case the retry exists for. Both stamp writes throw, so nothing on the row records
  // that this buyer was already sent the mail: the group must still count as sent, not
  // failed, and the line that says the orders stay queued must name them. Under a bare
  // stamp this reds, because the throw lands in the group's catch and counts it failed.
  it("counts the group sent when the stamp throws twice, and names the orders that stay queued", async () => {
    const { db, deps } = makeDeps([{ id: "o1", sessionId: "sess-1" }], [orderA]);
    const updateMany = db.orders.updateMany as jest.Mock;
    const writes = updateMany.getMockImplementation()!;
    let stampAttempts = 0;
    updateMany.mockImplementation((args: any) => {
      if (stampArgs(args)) {
        stampAttempts += 1;
        return Promise.reject(new Error("write conflict"));
      }
      return writes(args);
    });

    const result = await runOrderNotifications(deps);

    expect(result).toEqual({ groups: 1, sent: 1, failed: 0, exhausted: 0, skipped: 0 });
    expect(stampAttempts).toBe(2);
    expect(loggedText(deps)).toContain("could not be marked notified after a retry");
    expect(loggedText(deps)).toContain("o1");
  });
});
