// Coupons: expired codes are refused, older codes without expiresAt keep working, amounts are capped.
const findUnique = jest.fn();
const findMany = jest.fn();
const countRedemptions = jest.fn();
const countClaims = jest.fn();
const findClaims = jest.fn();
const deleteClaims = jest.fn();
const updateUsage = jest.fn();
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    discount_codes: { findUnique },
    shops: { findMany },
    coupon_redemptions: { count: countRedemptions },
    coupon_claims: { count: countClaims, findMany: findClaims, deleteMany: deleteClaims },
    coupon_user_usage: { updateMany: updateUsage },
  };
  // The claim sweep releases an expired claim inside a transaction when the caller
  // is not already in one, so the mock hands the same client back as the
  // transaction, the way tests/unit/coupon-claim.spec.ts does. Without it the
  // sweep dies on a mock that has no $transaction at all.
  //
  // It counts the depth it is at while it runs, because "the caller is already in
  // a transaction" is the one fact this mock cannot show by handing back the same
  // object: a write at depth 1 was inside a transaction somebody opened, a write
  // at depth 0 was not inside one at all. __txDepth is that counter, and the cases
  // that pin the flag read it.
  const depth = { now: 0 };
  client.$transaction = jest.fn(async (fn: any) => {
    depth.now += 1;
    try {
      return await fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
    } finally {
      depth.now -= 1;
    }
  });
  client.__txDepth = depth;
  return { __esModule: true, default: client };
});

import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";
import { sweepExpiredCouponClaimsForBuyerInTransaction } from "../../apps/order-service/src/utils/coupon-claim";
import prismaClient from "@packages/libs/prisma";

// The depth the mock's $transaction is at, and the spy on it: a write recorded at
// depth 1 happened inside a transaction this code opened, and a write recorded at
// depth 0 happened with no transaction around it.
const txDepth = (prismaClient as any).__txDepth as { now: number };
const txSpy = (prismaClient as any).$transaction as jest.Mock;

const line = (over: Record<string, unknown> = {}) =>
  ({
    id: "p1", title: "Mug", shopId: "shop1", quantity: 2, sale_price: 50, regular_price: 50,
    discount_codes: ["d1"], selectedOptions: {}, personalizationData: null, ...over,
  }) as any;

const code = (over: Record<string, unknown> = {}) => ({
  id: "d1", discountCode: "SAVE10", discountType: "percentage", discountValue: 10,
  sellerId: "s1", expiresAt: null, ...over,
});

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset().mockResolvedValue([{ id: "shop1", sellerId: "s1" }]);
  // No redemptions by default: a code the buyer has never used.
  countRedemptions.mockReset().mockResolvedValue(0);
  countClaims.mockReset().mockResolvedValue(0);
  // Nothing expired to hand back unless a case puts a row there.
  findClaims.mockReset().mockResolvedValue([]);
  deleteClaims.mockReset().mockResolvedValue({ count: 0 });
  updateUsage.mockReset().mockResolvedValue({ count: 1 });
  txSpy.mockClear();
  txDepth.now = 0;
});

// A claim row the way the collection holds it: the count sees every row, and the
// sweep sees only the ones whose expiry has passed and deletes them by session.
type ClaimRow = { couponId?: string; userId?: string; sessionId?: string; expiresAt?: Date };

const claimRows = (rows: ClaimRow[]) => {
  let store = [...rows];
  const matches = (row: any, where: any) => {
    if (where.couponId && row.couponId !== where.couponId) return false;
    if (where.userId && row.userId !== where.userId) return false;
    const notOwn = where.NOT?.sessionId?.in;
    if (notOwn && notOwn.includes(row.sessionId)) return false;
    return true;
  };
  countClaims.mockImplementation(async ({ where }: any) => store.filter((row) => matches(row, where)).length);
  findClaims.mockImplementation(async ({ where }: any) =>
    store.filter(
      (row) => matches(row, where) && (!where.expiresAt?.lte || (row.expiresAt instanceof Date && row.expiresAt <= where.expiresAt.lte)),
    ),
  );
  // The depth each delete ran at, so a case can say the row went inside a
  // transaction rather than between two of them.
  const deleteDepth: number[] = [];
  deleteClaims.mockImplementation(async ({ where }: any) => {
    deleteDepth.push(txDepth.now);
    const before = store.length;
    store = store.filter((row) => row.sessionId !== where.sessionId);
    return { count: before - store.length };
  });
  const read = () => store;
  (read as any).deleteDepth = deleteDepth;
  return read;
};

const expired = () => new Date(Date.now() - 60_000);
const live = () => new Date(Date.now() + 60_000);
const claim = (over: Partial<ClaimRow> = {}): ClaimRow => ({
  couponId: "d1",
  userId: "user-1",
  sessionId: "s-old",
  expiresAt: expired(),
  ...over,
});

it("refuses a code whose expiry date has passed", async () => {
  findUnique.mockResolvedValue(code({ expiresAt: new Date(Date.now() - 1000) }));
  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow("expired");
});

it("refuses a retired code that has no expiry and no cap", async () => {
  // The delete route keeps a code's row when orders still name it, so a retired row is
  // reachable at checkout - and every by-text reader comes through this function. A row
  // carrying deactivatedAt, with nothing else wrong with it, must not price a new cart.
  findUnique.mockResolvedValue(code({ deactivatedAt: new Date() }));

  // Row 2136: the refusal says the code is no longer available, not that the buyer typed
  // it wrong. The two reasons a code can fail are different facts, and only one of them
  // is the buyer's mistake.
  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow(
    "This coupon code is no longer available."
  );
});

it("still prices a live row, so the retired check is not the whole route", async () => {
  findUnique.mockResolvedValue(code({ deactivatedAt: null }));

  expect((await resolveCouponFromDb("SAVE10", [line()])).discountAmount).toBe(10);
});

it("accepts a code that expires in the future", async () => {
  findUnique.mockResolvedValue(code({ expiresAt: new Date(Date.now() + 86400000) }));
  const r = await resolveCouponFromDb("SAVE10", [line()]);
  expect(r.discountAmount).toBe(10);
});

it("accepts an older code that has no expiry", async () => {
  findUnique.mockResolvedValue(code());
  expect((await resolveCouponFromDb("SAVE10", [line()])).discountAmount).toBe(10);
});

it("caps a flat discount at the line total", async () => {
  findUnique.mockResolvedValue(code({ discountType: "flat", discountValue: 500 }));
  expect((await resolveCouponFromDb("SAVE10", [line()])).discountAmount).toBe(100);
});

it("refuses a code from another seller's shop", async () => {
  findUnique.mockResolvedValue(code({ sellerId: "other" }));
  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow("No eligible product");
});

it("refuses non-string and oversized codes before querying", async () => {
  await expect(resolveCouponFromDb({ $ne: "" } as any, [line()])).rejects.toThrow();
  await expect(resolveCouponFromDb("x".repeat(101), [line()])).rejects.toThrow();
  expect(findUnique).not.toHaveBeenCalled();
});

it("discounts every eligible line, not just the first one in the cart", async () => {
  // A flat 200 used to be capped at whichever single line the cart listed
  // first, so the same cart and code gave different answers.
  findUnique.mockResolvedValue(code({ discountType: "flat", discountValue: 200 }));
  const a = line({ id: "p1", quantity: 1, sale_price: 100 });
  const b = line({ id: "p2", quantity: 1, sale_price: 100 });
  const r = await resolveCouponFromDb("SAVE10", [a, b]);
  expect(r.discountAmount).toBe(200);
  expect(r.discountedProductIds).toEqual(["p1", "p2"]);

  const swapped = await resolveCouponFromDb("SAVE10", [b, a]);
  expect(swapped.discountAmount).toBe(200);
});

it("gives the same answer whatever order the client sends the cart in", async () => {
  findUnique.mockResolvedValue(code({ discountType: "percentage", discountValue: 10 }));
  const a = line({ id: "p1", quantity: 1, sale_price: 100 });
  const b = line({ id: "p2", quantity: 1, sale_price: 20 });
  const forward = await resolveCouponFromDb("SAVE10", [a, b]);
  const backward = await resolveCouponFromDb("SAVE10", [b, a]);
  expect(forward.discountAmount).toBe(12);
  expect(backward.discountAmount).toBe(12);
  expect(forward.discountedProductIds).toEqual(backward.discountedProductIds);
  expect(forward.discountedProductId).toBe("p1");
});

it("leaves lines without the code out of the discount", async () => {
  findUnique.mockResolvedValue(code({ discountType: "flat", discountValue: 20 }));
  const tagged = line({ id: "p1", quantity: 1, sale_price: 100, discount_codes: ["d1"] });
  const other = line({ id: "p2", quantity: 1, sale_price: 100, discount_codes: [] });
  const r = await resolveCouponFromDb("SAVE10", [tagged, other]);
  expect(r.discountAmount).toBe(20);
  expect(r.discountedProductIds).toEqual(["p1"]);
});

it("refuses a one-per-user code the buyer has already redeemed", async () => {
  // The redemption row is what this counts. An undone cancellation that did
  // not put the row back left the buyer's allowance looking unused, and the
  // same code went through again on the order that was just restored.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  countRedemptions.mockResolvedValue(1);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "You have already used this coupon.",
  );
  expect(countRedemptions).toHaveBeenCalledWith({
    where: { couponId: "d1", userId: "user-1" },
  });
});

it("refuses a per-user code it cannot check, rather than passing", async () => {
  // The limit used to be skipped whenever no user id arrived, so a caller that
  // forgot one silently switched the limit off for that request. Refusing is the
  // only answer that cannot be read as "under the limit".
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));

  await expect(resolveCouponFromDb("SAVE10", [line()])).rejects.toThrow(
    "Sign in to use this coupon.",
  );
  expect(countRedemptions).not.toHaveBeenCalled();
});

it("allows the code while the buyer is under the per-user limit", async () => {
  findUnique.mockResolvedValue(code({ perUserLimit: 2 }));
  countRedemptions.mockResolvedValue(1);

  expect((await resolveCouponFromDb("SAVE10", [line()], "user-1")).discountAmount).toBe(10);
});

it("refuses a per-user code the buyer holds through a claim the money has not reached", async () => {
  // A claim is written when the checkout starts and the redemption when the money
  // arrives. Counting only redemptions told a buyer with a checkout already in
  // flight that the code was unused, and the second checkout kept the discount.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  countClaims.mockResolvedValue(1);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.",
  );
});

it("answers the refusal when the redemption count fails, instead of failing the request", async () => {
  // The refusal is already earned by the count above; this second read only
  // chooses which of the two sentences the buyer gets. A read that throws here
  // used to escape the caller as a 500 - the buyer met a server fault where a
  // refusal belongs, and on the checkout path it happened inside the claim's
  // transaction.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  countClaims.mockResolvedValue(1);
  countRedemptions
    .mockResolvedValueOnce(0) // the count that earns the refusal
    .mockRejectedValueOnce(new Error("connection reset")); // the read that only picks the words

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "A checkout with this coupon is still in progress.",
  );
});

it("counts the buyer's other checkouts but not the one in front of them", async () => {
  // The claim the session in front of the buyer holds is the use being asked
  // about; counting it would refuse the pricing re-check of the checkout that
  // took it, which is every confirm on a coupon order. A use held by a different
  // session of theirs is a use.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const claims = [{ userId: "user-1", sessionId: "s1" }];
  countClaims.mockImplementation(async ({ where }: any) =>
    claims.filter(
      (row) =>
        row.userId === where.userId &&
        !(where.NOT?.sessionId?.in ?? []).includes(row.sessionId),
    ).length,
  );

  const own = await resolveCouponFromDb("SAVE10", [line()], "user-1", {
    ownSessions: ["s1"],
  });
  expect(own.discountAmount).toBe(10);

  await expect(
    resolveCouponFromDb("SAVE10", [line()], "user-1", { ownSessions: ["s9"] }),
  ).rejects.toThrow("A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.");
});

it("refuses a code at its cap once the uses in flight fill it", async () => {
  // usedCount counts redemptions only. The rest of the cap is what checkouts are
  // holding, and the checkout refuses at the same number: without this the buyer
  // was offered a code the claim would then refuse.
  findUnique.mockResolvedValue(code({ maxUses: 2, usedCount: 1 }));
  countClaims.mockResolvedValue(1);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "This coupon has been fully used.",
  );
});

it("does not refuse a buyer whose only holding is an expired claim", async () => {
  // The cart refuses before the claim path is reached, and it counts the same
  // rows: an expired claim the sweep has not reached read as a checkout in
  // flight, so the buyer was told their own expired checkout was still going -
  // while the order they placed next would have succeeded, because the claim path
  // hands that row back before it counts. The refusal has to move with it.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const rows = claimRows([claim()]);

  expect((await resolveCouponFromDb("SAVE10", [line()], "user-1")).discountAmount).toBe(10);
  expect(rows()).toHaveLength(0);
  expect(deleteClaims).toHaveBeenCalledWith({ where: { sessionId: "s-old" } });
});

it("takes the swept use off the buyer's counter, not only the row away", async () => {
  // The cart approves on the rows and the claim path's takeUserUse reads the
  // counter. Delete the row and leave the counter holding the use, and the buyer
  // is approved here and refused at payment - the drift this case exists to
  // catch, because every other case in this file would still pass with the
  // give-back gone.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const rows = claimRows([claim()]);

  await resolveCouponFromDb("SAVE10", [line()], "user-1");

  expect(rows()).toHaveLength(0);
  expect(updateUsage).toHaveBeenCalledWith({
    where: { couponId: "d1", userId: "user-1", count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
});

it("still refuses a buyer whose claim is live", async () => {
  // The sweep hands back only what has expired. A claim a checkout still holds is
  // the use being asked about, and it must keep refusing.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const rows = claimRows([claim({ sessionId: "s-live", expiresAt: live() })]);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "A checkout with this coupon is still in progress.",
  );
  expect(rows()).toHaveLength(1);
  expect(deleteClaims).not.toHaveBeenCalled();
});

it("does not call a code fully used because of another buyer's expired claim", async () => {
  // The cap counts every buyer's rows, so another buyer's expired claim held a
  // slot until the cron ran and the code read finished for everyone.
  findUnique.mockResolvedValue(code({ maxUses: 1, usedCount: 0 }));
  const rows = claimRows([claim({ userId: "user-2", sessionId: "s-other" })]);

  expect((await resolveCouponFromDb("SAVE10", [line()], "user-1")).discountAmount).toBe(10);
  expect(rows()).toHaveLength(0);
});

it("still calls a code fully used when the claims filling it are live", async () => {
  findUnique.mockResolvedValue(code({ maxUses: 1, usedCount: 0 }));
  const rows = claimRows([claim({ userId: "user-2", sessionId: "s-other", expiresAt: live() })]);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "This coupon has been fully used.",
  );
  expect(rows()).toHaveLength(1);
});

it("says the code is finished rather than the buyer's limit when both are reached", async () => {
  // The order the two refusals are asked in, pinned on this path. The buyer has
  // redeemed their one use and the code has none left: the sentence is about the
  // code, because that is true for everybody, and it is the same sentence the
  // next buyer gets. If the per-user block ran first the buyer would be told
  // "You have already used this coupon." instead.
  findUnique.mockResolvedValue(code({ maxUses: 1, usedCount: 1, perUserLimit: 1 }));
  countRedemptions.mockResolvedValue(1);
  claimRows([]);

  await expect(resolveCouponFromDb("SAVE10", [line()], "user-1")).rejects.toThrow(
    "This coupon has been fully used.",
  );
});

it("hands an expired claim back inside a transaction this code opens, on the coupon path", async () => {
  // resolveCouponFromDb holds the root client - the cart, the payment step and the
  // checkout all reach it before any transaction of theirs - so nobody else is
  // going to wrap the sweep's two writes. If the sweep assumes a transaction
  // anyway, the delete and the give-back run bare: the delete lands, the give-back
  // throws, and the buyer is one use short with nothing reporting it. So the flag
  // is the caller's fact, and this is the caller that must say false.
  //
  // What is asserted is the depth, not the call: both writes have to happen at
  // depth 1, inside a transaction the sweep opened, and the row has to be gone
  // afterwards. Depth is the observable that separates "atomic with the give-back"
  // from "two writes that happen to follow each other".
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const rows = claimRows([claim()]);
  const giveBackDepth: number[] = [];
  updateUsage.mockImplementation(async () => {
    giveBackDepth.push(txDepth.now);
    return { count: 1 };
  });

  await resolveCouponFromDb("SAVE10", [line()], "user-1");

  expect(rows()).toHaveLength(0);
  expect(txSpy).toHaveBeenCalledTimes(1);
  expect((rows as any).deleteDepth).toEqual([1]);
  expect(giveBackDepth).toEqual([1]);
});

it("opens no transaction of its own when the caller hands it one", async () => {
  // The claim path runs on the checkout's transaction, so it calls the variant that takes the
  // handle rather than a boolean. Opening a second transaction there is not allowed, so the sweep
  // must not touch $transaction at all - and the writes it makes are already at the caller's depth.
  findUnique.mockResolvedValue(code({ perUserLimit: 1 }));
  const rows = claimRows([claim()]);

  const swept = await sweepExpiredCouponClaimsForBuyerInTransaction({
    prisma: prismaClient,
    couponId: "d1",
    userId: "user-1",
  });

  expect(swept).toBe(1);
  expect(rows()).toHaveLength(0);
  expect(txSpy).not.toHaveBeenCalled();
  expect((rows as any).deleteDepth).toEqual([0]);
});
