// The cart reminder sweeps read the abandoned carts, checked the opt-out and the
// 24-hour dedupe in memory, then sent and stamped. Nothing was claimed, so two
// copies of the same sweep both passed the read and both mailed the buyer - and
// two copies are normal here, because the cron lock fails open (a Redis command
// timeout makes acquireCronLock return true) and scheduleJob's noOverlap only
// skips a tick inside one process, so a second replica runs its own copy.
//
// The fix is the shape order-notifications and mark-abandoned already use: a
// claim per row, taken before the send and released or stamped after it.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    abandoned_carts: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    cart_items: { groupBy: jest.fn(), findMany: jest.fn() },
    orders: { findMany: jest.fn() },
    users: { findMany: jest.fn(), findUnique: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/validation/escape-regex", () => ({ escapeRegex: (s: string) => s }));
jest.mock("@packages/utils/unsubscribe-token", () => ({ unsubscribeUrlFor: (id: string) => `u/${id}` }));

import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import {
  processAbandonedCarts,
  claimAbandonedCartEmail,
  releaseAbandonedCartClaim,
} from "../../apps/product-service/src/services/abandoned-cart.service";
import { CART_EMAIL_LEASE_MS, claimableCartWhere } from "../../apps/product-service/src/utils/cart-claim-filters";

const db = prisma as any;
const mail = sendEmail as jest.Mock;

const cart = {
  userId: "u1",
  userEmail: "buyer@example.test",
  userName: "Buyer",
  cartItems: [{ id: "p1", name: "Mug", price: 50, quantity: 1 }],
  totalAmount: 50,
  lastUpdated: new Date("2026-12-06T10:00:00Z"),
};

const run = () => processAbandonedCarts({ fetchCarts: async () => [cart] });

beforeEach(() => {
  jest.clearAllMocks();
  db.abandoned_carts.findUnique.mockResolvedValue({ emailOptOut: false, emailSentAt: null });
  db.abandoned_carts.upsert.mockResolvedValue({});
  db.abandoned_carts.updateMany.mockResolvedValue({ count: 1 });
  mail.mockResolvedValue(true);
});

describe("the claim a cart reminder sweep takes", () => {
  it("is taken before the send and stamped after it", async () => {
    const order: string[] = [];
    db.abandoned_carts.updateMany.mockImplementation(async (args: any) => {
      order.push(args.data.emailLeaseUntil instanceof Date ? "claim" : "release");
      return { count: 1 };
    });
    db.abandoned_carts.upsert.mockImplementation(async (args: any) => {
      if (args.update?.emailSentAt) order.push("stamp");
      return {};
    });
    mail.mockImplementation(async () => {
      order.push("send");
      return true;
    });

    const result = await run();

    expect(result.sent).toBe(1);
    expect(order).toEqual(["claim", "send", "stamp"]);
    // The stamp is what frees the row again.
    const stampArgs = db.abandoned_carts.upsert.mock.calls.find((c: any) => c[0].update?.emailSentAt)[0];
    expect(stampArgs.update.emailLeaseUntil).toBeNull();
  });

  it("loses to a run that already holds the cart, so the buyer is told once", async () => {
    // The second copy's claim matches nothing: the first copy owns the row.
    db.abandoned_carts.updateMany.mockResolvedValue({ count: 0 });

    const result = await run();

    expect(mail).not.toHaveBeenCalled();
    expect(result.sent).toBe(0);
    expect(result.errors).toBe(0);
  });

  it("releases the claim when the send fails, so the next sweep can try", async () => {
    mail.mockRejectedValue(new Error("smtp is down"));

    const result = await run();

    expect(result.errors).toBe(1);
    const released = db.abandoned_carts.updateMany.mock.calls
      .map((c: any) => c[0].data)
      .filter((data: any) => data.emailLeaseUntil === null);
    expect(released).toHaveLength(1);
    expect(db.abandoned_carts.upsert.mock.calls.some((c: any) => c[0].update?.emailSentAt)).toBe(false);
  });

  it("releases the claim when the mailer reports the email was not sent", async () => {
    mail.mockResolvedValue(false);

    const result = await run();

    expect(result.errors).toBe(1);
    expect(
      db.abandoned_carts.updateMany.mock.calls.some((c: any) => c[0].data.emailLeaseUntil === null)
    ).toBe(true);
  });

  it("does not claim a buyer who opted out", async () => {
    db.abandoned_carts.updateMany.mockResolvedValue({ count: 0 });
    const claimed = await claimAbandonedCartEmail("u1");
    expect(claimed).toBeNull();
    expect(db.abandoned_carts.updateMany.mock.calls[0][0].where.emailOptOut).toBe(false);
  });

  it("has a release that clears only the lease it set", async () => {
    const lease = new Date("2026-12-06T18:10:00Z");
    await releaseAbandonedCartClaim("u1", lease);
    const args = db.abandoned_carts.updateMany.mock.calls[0][0];
    expect(args.data).toEqual({ emailLeaseUntil: null });
    // Named, not just the user: a release that outlived its own lease must not
    // clear the claim of the run that took the row after it.
    expect(args.where).toEqual({ userId: "u1", emailLeaseUntil: lease });
  });

  it("releases with the lease the claim returned, not a fresh one", async () => {
    let claimedLease: Date | undefined;
    db.abandoned_carts.updateMany.mockImplementation(async (args: any) => {
      if (args.data.emailLeaseUntil instanceof Date) claimedLease = args.data.emailLeaseUntil;
      return { count: 1 };
    });
    mail.mockRejectedValue(new Error("smtp is down"));

    await run();

    const release = db.abandoned_carts.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((args: any) => args.data.emailLeaseUntil === null);
    expect(release.where.emailLeaseUntil).toBe(claimedLease);
  });
});

describe("the where that carries the claim", () => {
  it("carries the opt-out, the lease and the 24-hour dedupe in the same write", () => {
    const now = new Date("2026-12-06T14:00:00Z");
    const where = claimableCartWhere("u1", now);
    const json = JSON.stringify(where);

    expect(where.emailOptOut).toBe(false);
    expect(where.userId).toBe("u1");
    // The dedupe is inside the claim, not a read before it.
    expect(json).toContain("emailSentAt");
    expect(json).toContain("2026-12-05T14:00:00.000Z");
    // Free means absent, null, or a lease that has run out.
    expect(json).toContain("emailLeaseUntil");
    expect(json).toContain('"isSet":false');
  });

  it("asks for the lease column as absent as well as null", () => {
    const where: any = claimableCartWhere("u1", new Date("2026-12-06T14:00:00Z"));
    const leaseArm = where.AND.find((clause: any) =>
      JSON.stringify(clause).includes("emailLeaseUntil")
    );
    const nullArm = leaseArm.OR.some(
      (arm: any) => arm.emailLeaseUntil === null
    );
    const absentArm = leaseArm.OR.some(
      (arm: any) => arm.emailLeaseUntil?.isSet === false
    );
    expect(nullArm).toBe(true);
    expect(absentArm).toBe(true);
  });

  it("leases for a send, not for the day", () => {
    expect(CART_EMAIL_LEASE_MS).toBeGreaterThan(60 * 1000);
    expect(CART_EMAIL_LEASE_MS).toBeLessThanOrEqual(30 * 60 * 1000);
  });
});
