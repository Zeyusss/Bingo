// A coupon use that cannot be counted must not become a discount nobody paid
// for. These drive the real completeOrders with a mocked prisma, so what is
// pinned is the claim it writes and the refusal it raises, not a mock's
// agreement.
import { transactionView } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    // The order's version move is a raw command like the coupon counter's, so the default answers
    // both shapes: a test that overrides this still gets the version move for free. It answers from a
    // store starting at the version this fixture's row carries (1), so the write lands on 2 - the
    // number the row really moves to, and the number the writer compares a reply against.
    $runCommandRaw: jest.fn(async (command: any) => (command?.findAndModify ? versionMove(command) : { cursor: { firstBatch: [] }, ok: 1 })),
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { updateMany: jest.fn(), findMany: jest.fn() , findUnique: jest.fn(async () => ({ stateVersion: 1 })) },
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

// The version the order's row moves to, kept per order: the row carries 1, so the write lands on
// 2, and a second write in the same case lands on the next number. Keyed by the order the command
// names, so two orders in one case do not share a number.
const orderVersions = new Map<string, number>();
const versionMove = (command: any) => {
  const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
  const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
  orderVersions.set(String(orderId), next);
  return { value: { stateVersion: next }, ok: 1 };
};
import { completeOrders, CouponCapReachedError } from "../../apps/order-service/src/controllers/order/shared";
import { reconcileCouponUsage } from "../../apps/order-service/src/utils/coupon-usage-reconcile";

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
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  // This file answers the version move itself, from a map of its own, so the helper's reset does not
  // reach it: without this the map keeps climbing across cases while each case's row read starts again
  // at 1, and the writer refuses a reply past the number it computed.
  orderVersions.clear();
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(transactionView(db)));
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
      return work(transactionView(db));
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
  // The premise these cases rest on, and it is the driver's, not the code's: the
  // connector fills the schema default for a required field that is absent in the
  // document (scripts/backfill-legacy-defaults.mjs:12-17 says so in the repo's own
  // words), so a row with no counter is handed to this code as `usedCount: 0`. It
  // never arrives as null.
  //
  // The row a database written before the column existed still has: no usedCount
  // key at all. Two answers have to stay apart, because the code sees them
  // differently. The read is answered the way the connector answers it - the schema
  // default, 0 - and the raw commands are answered the way the server answers them,
  // where a filter naming 0 matches nothing on an absent field and `usedCount: null`
  // matches it.
  //
  // Every raw answer comes from the row, not from a queue of prepared replies. A fake
  // that answers nModified from a list cannot tell one winner from two, so the
  // serialization these cases claim would be unproven however green they looked.
  const absentCounter = () => {
    const row: { usedCount?: number; maxUses: number | null; perUserLimit: number | null } = {
      usedCount: undefined,
      maxUses: 5,
      perUserLimit: null,
    };
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
      select && select.usedCount !== undefined
        ? { usedCount: row.usedCount ?? 0, maxUses: row.maxUses, perUserLimit: row.perUserLimit }
        : { id: "d1" },
    );
    db.discount_codes.updateMany.mockImplementation(async ({ where, data }: any) => {
      // The compare-and-set names the value it read, and on an absent field nothing
      // matches: that is the whole reason the raw write exists.
      if (row.usedCount === undefined) return { count: 0 };
      if (where?.usedCount !== undefined && where.usedCount !== row.usedCount) return { count: 0 };
      row.usedCount += Number(data?.usedCount?.increment ?? 0);
      return { count: 1 };
    });
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      if (command?.aggregate === "discount_codes") {
        // The absence question, answered the way the server answers it.
        return { cursor: { firstBatch: row.usedCount === undefined ? [{ n: 1 }] : [] }, ok: 1 };
      }
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      if (command?.update === "discount_codes") {
        const filter = command?.updates?.[0]?.q ?? {};
        const set = command?.updates?.[0]?.u?.$set ?? {};
        // `usedCount: null` matches the absent field and nothing else, so exactly one
        // of two writers who both saw the absence can win this write.
        if (filter.usedCount === null && row.usedCount === undefined) {
          row.usedCount = Number(set.usedCount);
          return { n: 1, nModified: 1, ok: 1 };
        }
        return { n: 1, nModified: 0, ok: 1 };
      }
      return { n: 0, ok: 1 };
    });
    return row;
  };

  it("repairs the missing counter with one raw write, and counts the row it modified", async () => {
    // The repair case. The absence question answers true, so the first use is taken
    // by the raw document write - the one step whose filter can reach an absent field
    // - and the row it modified carries the counter every later reader assumes.
    const row = absentCounter();

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(row.usedCount).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);

    // The write that ran was the raw one, and it named the absent field: a filter on
    // 0 would have matched nothing, which is the defect this replaced.
    const rawUpdate = db.$runCommandRaw.mock.calls
      .map((call: any[]) => call[0])
      .find((command: any) => command?.update === "discount_codes");
    expect(rawUpdate?.updates?.[0]?.q).toEqual({ _id: { $oid: "d1" }, usedCount: null });
    expect(rawUpdate?.updates?.[0]?.u?.$set?.usedCount).toBe(1);
  });

  it("takes the ordinary increment when the repair loses the row to another writer", async () => {
    // The repair's filter is the only thing serializing two writers who both saw the
    // absence, so it can lose. What the buyer sees then is the decision this case
    // records: not a cap refusal, because the code is at 1 of 5 and nothing about
    // this is the cap; the row has a counter now, so the ordinary guarded increment
    // against the value the other writer left is available and is what counts this
    // use. Only a second loss, with the count moved again, is a cap race.
    const row = absentCounter();
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      if (command?.aggregate === "discount_codes") {
        return { cursor: { firstBatch: [{ n: 1 }] }, ok: 1 };
      }
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      if (command?.update === "discount_codes") {
        // The other writer's $set landed between the question and this write.
        row.usedCount = 1;
        return { n: 1, nModified: 0, ok: 1 };
      }
      return { n: 0, ok: 1 };
    });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    // One use from the other writer, one from this buyer, and the redemption row that
    // justifies this one.
    expect(row.usedCount).toBe(2);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect((globalThis as any).__logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("no usedCount on its row"),
    );
  });

  it("logs the repair and not the data error, because there is nothing left to log", async () => {
    // The line the old path produced said the row could not be counted and sent
    // someone to the backfill script. After the repair there is nothing wrong with
    // the row, so that line must not appear - and the repair leaves a line of its
    // own, because a counter written inside a buyer's completion is worth finding
    // later.
    const row = absentCounter();

    await complete(order());

    expect(row.usedCount).toBe(1);
    expect((globalThis as any).__logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("no usedCount on its row"),
    );
    expect((globalThis as any).__logger.info).toHaveBeenCalledWith(
      expect.stringContaining("had no usedCount on its row"),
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
describe("a missing-counter check that cannot answer", () => {
  // The path this file did not have: the question "does this row have a usedCount?"
  // throws, so the completion falls to the ordinary compare-and-set, and that matches
  // nothing. What the code used to do with that pair was honour the discount, write no
  // redemption row and count nothing, behind one error line that blamed the row's
  // counter and sent the reader to the backfill script - on a path where the counter
  // was there and the backfill was not the remedy.
  //
  // The row's answers come from the row, not from a queue of prepared replies, so the
  // second and third writes see what the first one left behind.
  const rowWithCounter = (usedCount: number, maxUses: number | null) => {
    const state = { usedCount, maxUses };
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
      select && select.usedCount !== undefined
        ? { usedCount: state.usedCount, maxUses: state.maxUses, perUserLimit: null }
        : { id: "d1" },
    );
    // The aggregate on discount_codes answers without a cursor: that is the shape the
    // server gives when the command did not run, and `couponUsedCountIsAbsent` refuses
    // to read it as "the counter is present" - which is the throw this path is about.
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      if (command?.aggregate === "discount_codes") return { ok: 1 };
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      if (command?.update === "discount_codes") {
        const filter = command?.updates?.[0]?.q ?? {};
        const update = command?.updates?.[0]?.u ?? {};
        // `usedCount: null` matches an absent field, and this row has a counter.
        if (filter.usedCount === null) return { n: 1, nModified: 0, ok: 1 };
        // The server applies whichever operator it is given, so this fake does too. A
        // fake that recognises only the operator the code happens to use cannot tell a
        // wrong write from a missing one: `$set` would come back as "no modification"
        // and a case pinning the number would pass for the wrong reason.
        if (update.$inc?.usedCount !== undefined) {
          state.usedCount += Number(update.$inc.usedCount);
          return { n: 1, nModified: 1, ok: 1 };
        }
        if (update.$set?.usedCount !== undefined) {
          state.usedCount = Number(update.$set.usedCount);
          return { n: 1, nModified: 1, ok: 1 };
        }
        return { n: 1, nModified: 0, ok: 1 };
      }
      return { n: 0, ok: 1 };
    });
    return state;
  };

  // The compare-and-set the failing check falls back to: it loses once, and every write
  // after it is answered by the row.
  const compareAndSetLosesOnce = (state: { usedCount: number }) => {
    let calls = 0;
    db.discount_codes.updateMany.mockImplementation(async ({ where, data }: any) => {
      calls += 1;
      if (calls === 1) return { count: 0 };
      if (where?.usedCount !== undefined && where.usedCount !== state.usedCount) return { count: 0 };
      state.usedCount += Number(data?.usedCount?.increment ?? 0);
      return { count: 1 };
    });
  };

  it("counts the use without the guard, and writes the redemption that justifies it", async () => {
    // The fix. The discount is already honoured by the time this runs, so the use has to
    // land on the row: counted without the guard, with the redemption row written beside
    // it, and a line that names what could not be read rather than a counter that was
    // never missing.
    const state = rowWithCounter(2, 5);
    compareAndSetLosesOnce(state);

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(state.usedCount).toBe(3);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("could not be checked for a missing usedCount"),
    );
    expect((globalThis as any).__logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("could not be counted"),
    );
  });

  it("refuses at the cap, because the count it reads is the code's own ceiling", async () => {
    // The one refusal this path still makes. The check could not answer, the
    // compare-and-set lost, and the figure the row holds is the code's cap: refusing is
    // the same answer every other completion gets, and the caller refunds the session.
    const state = rowWithCounter(5, 5);
    compareAndSetLosesOnce(state);

    const failure = await complete(order()).catch((error: any) => error);

    expect(failure).toBeInstanceOf(CouponCapReachedError);
    expect(failure.reason).toBe("cap");
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
  });

  it("names the cause it has when nothing could be counted, and not the backfill", async () => {
    // Every write loses: the counter is there, the row will not take the use, and this is
    // the one outcome that leaves the count short. The line has to say that, and it must
    // not send anyone to a backfill for a counter that exists.
    const state = rowWithCounter(2, 5);
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      if (command?.aggregate === "discount_codes") return { ok: 1 };
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      return { n: 1, nModified: 0, ok: 1 };
    });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(state.usedCount).toBe(2);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    // The write was attempted and the row refused it, which is a different fact from
    // the write never being reached: without this the case cannot tell a failing
    // increment from a code path that never asked for one.
    const unguardedAttempts = db.$runCommandRaw.mock.calls
      .map((call: any[]) => call[0])
      .filter((command: any) => command?.update === "discount_codes")
      .filter((command: any) => command?.updates?.[0]?.u?.$inc?.usedCount === 1);
    expect(unguardedAttempts).toHaveLength(1);
    const logged = (globalThis as any).__logger.error.mock.calls
      .map((call: any[]) => String(call[0]))
      .join(" ");
    expect(logged).toContain("could not be counted");
    expect(logged).toContain("did not answer");
    expect(logged).not.toContain("backfill-legacy-defaults");
    expect(logged).not.toContain("has no usedCount on its row");
  });

  it("keeps the backfill advice for a row that really has no counter", async () => {
    // The other fault, and the only one the backfill repairs: the row has no counter at
    // all, the seeding write lost, and nothing after it could count the use either.
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
      select && select.usedCount !== undefined
        ? { usedCount: 0, maxUses: 5, perUserLimit: null }
        : { id: "d1" },
    );
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      // The absence question answers true here: the row has no counter.
      if (command?.aggregate === "discount_codes") {
        return { cursor: { firstBatch: [{ n: 1 }] }, ok: 1 };
      }
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      return { n: 1, nModified: 0, ok: 1 };
    });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect((globalThis as any).__logger.error).toHaveBeenCalledWith(
      expect.stringContaining("run scripts/backfill-legacy-defaults.mjs"),
    );
  });

  it("refuses from the recovery when the count reaches the cap between the two reads", async () => {
    // The claim's own pre-check reads 4 of 5 and lets the completion through. The
    // absence question then fails, the compare-and-set loses, and the figure the
    // recovery reads is the code's cap. The refusal has to come from the recovery:
    // the pre-check has already said yes, so a case that starts at 5 of 5 pins code
    // that predates the recovery and would stay green with its cap arm deleted.
    const state = { usedCount: 4, maxUses: 5 };
    let reads = 0;
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) => {
      if (!(select && select.usedCount !== undefined)) return { id: "d1" };
      reads += 1;
      // The first read is the claim's and the second the recovery's; the count moved
      // in between, which is the whole reason the second one is read again.
      return { usedCount: reads === 1 ? 4 : 5, maxUses: state.maxUses, perUserLimit: null };
    });
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      if (command?.aggregate === "discount_codes") return { ok: 1 };
      if (command?.aggregate === "coupon_redemptions") {
        return { cursor: { firstBatch: [] }, ok: 1 };
      }
      // The row carries a counter, so the repair's filter matches nothing.
      return { n: 1, nModified: 0, ok: 1 };
    });

    const failure = await complete(order()).catch((error: any) => error);

    expect(failure).toBeInstanceOf(CouponCapReachedError);
    expect(failure.reason).toBe("cap");
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(db.coupon_redemptions.create).not.toHaveBeenCalled();
    expect(state.usedCount).toBe(4);
  });

  it("counts the use without the guard, one above its redemption rows, and the hourly pass puts it back", async () => {
    // The trade this fix makes, as a number. Two redemption rows and a counter the
    // other writer has already moved to 3; the recovery's guarded increment misses
    // again, so the unguarded one counts this use and leaves 4 against the 3 rows
    // this order's redemption makes - one over, visible, and the hourly reconcile is
    // what takes it back down to the rows.
    const state = rowWithCounter(3, 5);
    const redemptionRows = ["r1", "r2"];
    db.coupon_redemptions.create.mockImplementation(async () => {
      redemptionRows.push(`r${redemptionRows.length + 1}`);
      return {};
    });
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(state.usedCount).toBe(4);
    expect(redemptionRows).toHaveLength(3);
    // One use above the rows, and it is the use this completion wrote.
    expect(state.usedCount - redemptionRows.length).toBe(1);

    // The hourly pass counts the rows and writes that figure back, conditioned on
    // the value it read.
    const stored = { id: "d1", discountCode: "SAVE10", usedCount: state.usedCount };
    const reconcilePrisma = {
      discount_codes: {
        findMany: jest.fn(async () => [stored]),
        updateMany: jest.fn(async (args: any) => {
          if (stored.usedCount !== args.where.usedCount) return { count: 0 };
          stored.usedCount = args.data.usedCount;
          return { count: 1 };
        }),
      },
      coupon_redemptions: {
        groupBy: jest.fn(async () => [
          { couponId: "d1", _count: { _all: redemptionRows.length } },
        ]),
      },
    };
    const quiet = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
    const result = await reconcileCouponUsage({
      prisma: reconcilePrisma as any,
      logger: quiet,
      apply: true,
    });

    expect(result.fixed).toBe(1);
    expect(stored.usedCount).toBe(3);
    expect(stored.usedCount).toBe(redemptionRows.length);
  });

  // A row written before usedCount existed, and the two reads disagreeing about it in
  // the way the server really does: the ORM answers the schema's default for a field
  // that is not there, and the raw filter sees the document as it is. A fake that
  // matches `usedCount: 0` against a document with no field is the exact opposite of
  // the server, and it would let these cases pass over the write they exist to catch -
  // so the fake refuses that match on purpose. That refusal is the whole reason a
  // `$inc` landing here is visible as the bug it is.
  const rowWithNoCounter = (
    asRead: 0 | null,
    rows: number,
    maxUses: number | null,
    opts: { countFailsOnce?: boolean } = {},
  ) => {
    const state = { usedCount: undefined as number | undefined, maxUses, rows, seeded: 0 };
    db.discount_codes.findUnique.mockImplementation(async ({ select }: any) =>
      select && select.usedCount !== undefined
        ? { usedCount: asRead, maxUses: state.maxUses, perUserLimit: null }
        : { id: "d1" },
    );
    let counts = 0;
    db.$runCommandRaw.mockImplementation(async (command: any) => {
      // The order's version move shares this mock with the coupon counter's raw writes.
      if (command?.findAndModify) return versionMove(command);
      // The absence question could not answer: the aggregate came back without a cursor.
      if (command?.aggregate === "discount_codes") return { ok: 1 };
      if (command?.aggregate === "coupon_redemptions") {
        counts += 1;
        if (opts.countFailsOnce && counts === 1) return { ok: 1 };
        return { cursor: { firstBatch: state.rows === 0 ? [] : [{ n: state.rows }] }, ok: 1 };
      }
      if (command?.update === "discount_codes") {
        const filter = command?.updates?.[0]?.q ?? {};
        const update = command?.updates?.[0]?.u ?? {};
        const carriesCounter = state.usedCount !== undefined;
        if ("usedCount" in filter) {
          // `null` matches a field that was never written; `0` does not. That is the
          // server's rule, and it is the rule this fake refuses to soften.
          const matches =
            filter.usedCount === null
              ? !carriesCounter || state.usedCount === null
              : carriesCounter && state.usedCount === filter.usedCount;
          if (!matches) return { n: 1, nModified: 0, ok: 1 };
        }
        if (update.$set?.usedCount !== undefined) {
          state.usedCount = Number(update.$set.usedCount);
          state.seeded += 1;
          return { n: 1, nModified: 1, ok: 1 };
        }
        if (update.$inc?.usedCount !== undefined) {
          // $inc on a document with no field creates the field at the increment.
          state.usedCount = Number(state.usedCount ?? 0) + Number(update.$inc.usedCount);
          return { n: 1, nModified: 1, ok: 1 };
        }
        return { n: 1, nModified: 0, ok: 1 };
      }
      return { n: 0, ok: 1 };
    });
    return state;
  };

  it("seeds a counter-less row from its redemption rows, not at one use over a history it never counted", async () => {
    // A code capped at 500 with 500 rows, its counter gone. The absence question failed,
    // the compare-and-set matched nothing, and the recovery's repair is the only write
    // that can put this row right: it counts the rows and seeds 501. The increment that
    // the repair step exists to keep off this row would have seeded 1 and let 499 more
    // through.
    const state = rowWithNoCounter(0, 500, 500);
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(state.usedCount).toBe(501);
    expect(state.seeded).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });

  it("seeds from the redemption rows when the counter is still missing after the guarded increment missed", async () => {
    // The same row, read the other way the schema allows: the ORM answers null rather
    // than the default. The repair step's count could not be read, so it threw; the
    // guarded increment then matched nothing, and the retry of the seeding write is what
    // counts this use - not the unguarded increment, which would seed 1 here.
    const state = rowWithNoCounter(null, 500, 500, { countFailsOnce: true });
    db.discount_codes.updateMany.mockResolvedValue({ count: 0 });

    const completed = await complete(order());

    expect(completed.map((o: any) => o.id)).toEqual(["order-1"]);
    expect(state.usedCount).toBe(501);
    expect(state.seeded).toBe(1);
    expect(db.coupon_redemptions.create).toHaveBeenCalledTimes(1);
  });
});
