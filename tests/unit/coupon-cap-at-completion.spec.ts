// A coupon use that cannot be counted must not become a discount nobody paid
// for. These drive the real completeOrders with a mocked prisma, so what is
// pinned is the claim it writes and the refusal it raises, not a mock's
// agreement.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    $runCommandRaw: jest.fn(),
    orders: { updateMany: jest.fn(), findMany: jest.fn() },
    products: { updateMany: jest.fn(), findMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn() },
    discount_codes: { findUnique: jest.fn(), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    coupon_claims: { count: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    productAnalytics: { upsert: jest.fn().mockResolvedValue({}) },
    userAnalytics: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

import prisma from "@packages/libs/prisma";
import { completeOrders, CouponCapReachedError } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const buyer = { id: "buyer-1", name: "Buyer", email: "b@example.com" };

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  shopId: "shop-1",
  sessionId: null,
  userId: "buyer-1",
  status: "pending_payment",
  total: 90,
  discountAmount: 10,
  couponCode: "SAVE10",
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  items: [{ productId: "p1", quantity: 1, price: 100, selectedOptions: {} }],
  ...over,
});

// The coupon's row, as the two reads in the claim see it.
const couponRow = (state: { usedCount: number; maxUses: number | null; perUserLimit: number | null }) => {
  db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
    select && select.usedCount !== undefined ? { ...state } : { id: "d1" },
  );
  db.discount_codes.updateMany.mockImplementation(async () => {
    state.usedCount += 1;
    return { count: 1 };
  });
};

const complete = (candidate: any) =>
  completeOrders([candidate], buyer, { status: "Paid", paymentIntentId: "pi_1" }, "Credit Card");

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(db));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.count.mockResolvedValue(0);
  db.coupon_redemptions.create.mockResolvedValue({});
  // Cleared here as well as declared null on the mock: jest.clearAllMocks keeps an
  // implementation a case set, so a row left behind by one case would be read by the next.
  db.coupon_redemptions.findFirst.mockResolvedValue(null);
  db.coupon_claims.count.mockResolvedValue(0);
  db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.shops.findMany.mockResolvedValue([{ id: "shop-1", sellerId: "seller-1" }]);
});

describe("the unique redemption key on dedupeKey (row 698)", () => {
  // The shape the server actually raises, measured on a real replica set: Prisma's P2002 with the
  // model and the index name on it, and the transaction rolled back. Not the message text - the
  // message is "Unique constraint failed on the constraint: `coupon_redemptions_one_use_per_key`"
  // and contains neither E11000 nor dedupeKey.
  const duplicateKey = () =>
    Object.assign(
      new Error("Unique constraint failed on the constraint: `coupon_redemptions_one_use_per_key`"),
      {
        code: "P2002",
        meta: { modelName: "coupon_redemptions", target: "coupon_redemptions_one_use_per_key" },
      },
    );

  it("answers the duplicate key as the already-recorded branch, not as a 500", async () => {
    const state = { usedCount: 0, maxUses: null, perUserLimit: null };
    couponRow(state);
    // The losing completion: the index refused the second row and the transaction went with it.
    let calls = 0;
    db.$transaction.mockImplementation(async (work: any) => {
      calls += 1;
      if (calls === 1) throw duplicateKey();
      return work(db);
    });
    // The retry re-claims the order and finds the winner's row, which is why the use is not
    // counted a second time and the buyer is not told their paid order failed.
    db.coupon_redemptions.findFirst.mockResolvedValue({ id: "redemption-winner" });

    const completed = await complete(order({ sessionId: "session-a" }));

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(calls).toBe(2);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(state.usedCount).toBe(0);
    // The claim this completion converts is consumed, so the sweep cannot hand the use back.
    expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({ where: { sessionId: "session-a" } });
  });

  it("still fails the request when the duplicate keeps landing, rather than retrying for ever", async () => {
    couponRow({ usedCount: 0, maxUses: null, perUserLimit: null });
    let calls = 0;
    db.$transaction.mockImplementation(async () => {
      calls += 1;
      throw duplicateKey();
    });

    await expect(complete(order())).rejects.toMatchObject({ code: "P2002" });
    // The same bound as a write conflict: four retries, then the caller hears about it.
    expect(calls).toBe(5);
  });

  it("does not retry an error the key has nothing to do with", async () => {
    couponRow({ usedCount: 0, maxUses: null, perUserLimit: null });
    let calls = 0;
    db.$transaction.mockImplementation(async () => {
      calls += 1;
      throw Object.assign(new Error("Inconsistent column data"), { code: "P2023" });
    });

    await expect(complete(order())).rejects.toMatchObject({ code: "P2023" });
    expect(calls).toBe(1);
  });

  it("does not retry a duplicate key raised by another collection's write", async () => {
    // P2002 alone is not the redemption key: a duplicate on any other model inside the same
    // transaction must fail the completion instead of being retried five times.
    couponRow({ usedCount: 0, maxUses: null, perUserLimit: null });
    let calls = 0;
    db.$transaction.mockImplementation(async () => {
      calls += 1;
      throw Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { modelName: "coupon_user_usage", target: "coupon_user_usage_couponId_userId_key" },
      });
    });

    await expect(complete(order())).rejects.toMatchObject({ code: "P2002" });
    expect(calls).toBe(1);
  });
});

describe("a code at its usage cap when the money arrives", () => {
  it("refuses the completion instead of taking the discount uncounted", async () => {
    const state = { usedCount: 5, maxUses: 5, perUserLimit: null };
    couponRow(state);

    await expect(complete(order())).rejects.toBeInstanceOf(CouponCapReachedError);

    // The whole point: nothing is counted, nothing is redeemed, and the use is
    // not taken - the discount is not given either.
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(db.coupon_claims.deleteMany).not.toHaveBeenCalled();
    expect(state.usedCount).toBe(5);
  });

  it("refuses the second of two checkouts that passed together, and counts the first", async () => {
    // Two sessions both passed the checkout check when the count was 0 and the
    // cap was 1. Whichever pays first takes the use; the other must not keep a
    // discount the platform never counted.
    const state = { usedCount: 0, maxUses: 1, perUserLimit: null };
    couponRow(state);
    const first = order({ id: "order-a", sessionId: "session-a" });
    const second = order({ id: "order-b", sessionId: "session-b" });

    const completed = await complete(first);
    expect(completed.map((o: any) => o.id)).toEqual(["order-a"]);
    expect(state.usedCount).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);

    await expect(complete(second)).rejects.toBeInstanceOf(CouponCapReachedError);
    expect(state.usedCount).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });

  it("answers the code's cap, not the buyer's own limit, when the completion is over both", async () => {
    // Both limits are live on this order: the code reached its cap while the
    // checkout was in flight, and the buyer has already redeemed their one use.
    // The sentence is the code's, because that is true for every buyer, and it
    // is the same rule the claim and the coupon validation answer by.
    //
    // This is the case that pins the order at completion: the other cases here
    // pass one limit as null, so swapping completeOrders' two checks leaves them
    // green. Swap them and this one answers "per-user".
    const state = { usedCount: 5, maxUses: 5, perUserLimit: 1 };
    couponRow(state);
    // The buyer's own redemption landed from the checkout that won.
    db.coupon_redemptions.count.mockResolvedValue(1);

    const failure = await complete(order()).catch((error: any) => error);

    expect(failure).toBeInstanceOf(CouponCapReachedError);
    expect(failure.reason).toBe("cap");
    // Asked before anything is written, so nothing was counted for a discount
    // that is not given.
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  });
});

describe("a per-user limit reached between checkout and payment", () => {
  it("refuses the completion, and the increment it made is the transaction's to undo", async () => {
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    // The buyer's own redemption landed from the checkout that won.
    db.coupon_redemptions.count.mockResolvedValue(1);

    const failure = await complete(order()).catch((error: any) => error);

    expect(failure).toBeInstanceOf(CouponCapReachedError);
    expect(failure.reason).toBe("per-user");
    // One increment, no compensating write: the rollback is what puts it back,
    // so there is no window where the count is wrong for another checkout.
    expect(db.discount_codes.updateMany).toHaveBeenCalledTimes(1);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  });
});

describe("a coupon row written before usedCount existed", () => {
  // The row has no number on it, so the compare-and-set cannot take its first
  // use: there is nothing to increment, and a filter on a number that is not
  // there matches nothing. The write is a raw document update for that reason,
  // and these cases pin the command, the count it is judged by, and what each
  // outcome means.
  const absentRow = () => {
    const state = { usedCount: null as number | null, maxUses: 5, perUserLimit: null };
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
      select && select.usedCount !== undefined ? { ...state } : { id: "d1" },
    );
    return state;
  };

  it("takes the first use with one raw write, and counts the row it modified", async () => {
    absentRow();
    // The redemption rows are counted first (none here), then the one write.
    db.$runCommandRaw.mockImplementation(async (command: any) =>
      command.aggregate === "coupon_redemptions"
        ? { cursor: { firstBatch: [] }, ok: 1 }
        : { n: 1, nModified: 1 },
    );

    const completed = await complete(order());

    // One document write, filter and write together: `usedCount: null` is what
    // matches an absent field on Mongo, and `nModified` is the evidence the
    // caller decides on - the same evidence updateMany's count gave before.
    expect(db.$runCommandRaw).toHaveBeenCalledTimes(2);
    expect(db.$runCommandRaw).toHaveBeenCalledWith({
      update: "discount_codes",
      updates: [
        {
          q: { _id: { $oid: "d1" }, usedCount: null },
          u: { $set: { usedCount: 1 } },
          multi: false,
        },
      ],
    });
    expect(db.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });

  it("refuses the discount when the first-use write loses the row to another writer", async () => {
    absentRow();
    // Nothing modified, and the row is no longer absent: someone set the counter
    // first, so this is the cap race the conditional increment already refuses.
    db.$runCommandRaw
      .mockResolvedValueOnce({ cursor: { firstBatch: [] }, ok: 1 })
      .mockResolvedValueOnce({ n: 1, nModified: 0 })
      .mockResolvedValueOnce({ n: 0 });

    await expect(complete(order())).rejects.toBeInstanceOf(CouponCapReachedError);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  });

  it("logs the data error rather than refusing when the row is still absent after the write", async () => {
    absentRow();
    // Nothing modified and the row still has no counter: the write could not
    // reach it at all. That is the old diagnostic's case, and it must not read
    // as a usage cap - the buyer is not refused for a row nobody can count.
    db.$runCommandRaw
      .mockResolvedValueOnce({ cursor: { firstBatch: [] }, ok: 1 })
      .mockResolvedValueOnce({ n: 1, nModified: 0 })
      .mockResolvedValueOnce({ n: 1 });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect((globalThis as any).__logger.error).toHaveBeenCalledWith(
      expect.stringContaining("run scripts/backfill-legacy-defaults.mjs"),
    );
  });
});

describe("a claim the sweep returned before the money arrived", () => {
  it("takes the use again, so the count carries the redemption it writes", async () => {
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    // The claim expired, the sweep removed the row and handed its use back, and
    // the payment landed after that: there is no claim left to delete. The buyer
    // did receive the discount, so the redemption has to be paid for in the
    // count - otherwise the count stays one low for good, because the seed only
    // runs when the document does not exist.
    db.coupon_claims.deleteMany.mockResolvedValue({ count: 0 });
    // The redemption this completion writes is one of the rows the allowance counts,
    // so the ceiling read for the take-back is one use and the count the sweep handed
    // back sits below it. The limit check before the write reads the rows without it:
    // no redemption yet, which is why this order may still complete.
    db.coupon_redemptions.count.mockResolvedValueOnce(0).mockResolvedValue(1);

    const completed = await complete(order({ sessionId: "session-a" }));

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect(db.coupon_user_usage.updateMany).toHaveBeenCalledWith({
      where: { couponId: "d1", userId: "buyer-1", count: { lt: 1 } },
      data: { count: { increment: 1 } },
    });
  });

  it("leaves the count alone while the claim is still there", async () => {
    // The ordinary path: the claim is deleted here and the use it held becomes
    // the redemption. Nothing is taken back, or the buyer would be charged twice
    // for one use.
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    db.coupon_claims.deleteMany.mockResolvedValue({ count: 1 });

    await complete(order({ sessionId: "session-a" }));

    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect(db.coupon_user_usage.updateMany).not.toHaveBeenCalled();
  });

  it("takes nothing when the order has no session to convert", async () => {
    // No session means no claim was ever written for this order, so there is
    // nothing to give back or take again; the redemption row is the seed's to
    // count.
    const state = { usedCount: 0, maxUses: null, perUserLimit: 1 };
    couponRow(state);

    await complete(order());

    expect(db.coupon_claims.deleteMany).not.toHaveBeenCalled();
    expect(db.coupon_user_usage.updateMany).not.toHaveBeenCalled();
  });
});

describe("the per-user limit when the money arrives", () => {
  // The count this transaction makes is the buyer's redemptions plus the claims
  // their other checkouts hold, and the fake applies the exclusion the code
  // passes, so a missing `ownSessions` shows up as a refusal rather than as a
  // mock that never looked.
  const claimsOf = (rows: Array<{ userId: string; sessionId: string }>) =>
    db.coupon_claims.count.mockImplementation(async ({ where }: any) =>
      rows.filter(
        (row) =>
          row.userId === where.userId &&
          !(where.NOT?.sessionId?.in ?? []).includes(row.sessionId),
      ).length,
    );

  it("completes the buyer's own last allowed use, because the claim it converts is not a second use", async () => {
    const state = { usedCount: 1, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    // The only use this buyer holds is the claim this very order is converting.
    claimsOf([{ userId: "buyer-1", sessionId: "session-a" }]);

    const completed = await complete(order({ sessionId: "session-a" }));

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_claims.deleteMany).toHaveBeenCalledWith({
      where: { sessionId: "session-a" },
    });
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });

  it("refuses the buyer's second checkout at the limit, which a count of redemptions alone let through", async () => {
    const state = { usedCount: 1, maxUses: null, perUserLimit: 1 };
    couponRow(state);
    // The last use is held by another checkout of theirs that has not paid yet.
    claimsOf([{ userId: "buyer-1", sessionId: "session-b" }]);

    await expect(complete(order({ sessionId: "session-a" }))).rejects.toMatchObject({
      reason: "per-user",
    });

    // Nothing is redeemed and no claim is converted: the refusal is the whole
    // transaction's to undo, and the increment above goes back with it. The fake
    // has no rollback, so the increment itself is not asserted here; the suite's
    // "the increment it made is the transaction's to undo" case covers that.
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(db.coupon_claims.deleteMany).not.toHaveBeenCalled();
  });
});
