// takeFirstCouponUse runs only when a coupon row has no usedCount, and the number
// it writes becomes the cap's whole view of the coupon until the hourly reconcile
// repairs it. Writing 1 over a coupon that already carries hundreds of redemption
// rows made the cap trust a history of one use: a code capped at 500 with 500 rows
// let 499 more through. The counter is seeded from the rows instead.
//
// The fake client answers the two raw commands the function sends and nothing
// else, and honours the filter the way Mongo does for the cases here: `usedCount:
// null` matches an absent field and a null one, and not a present number.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { takeFirstCouponUse } from "../../apps/order-service/src/utils/coupon-data";
import { couponLimitRefusal } from "../../apps/order-service/src/utils/coupon-claim";

type Coupon = { id: string; maxUses: number; usedCount?: number | null };

const makeClient = (coupons: Coupon[], rows: Record<string, number>) => {
  const commands: any[] = [];
  const client = {
    $runCommandRaw: jest.fn(async (command: any) => {
      commands.push(command);
      // MongoDB refuses `count` inside a transaction (error 263), every time. The
      // fake refuses it too, so a return to the command fails here as it does there.
      if (command?.count) throw new Error("Cannot run 'count' in a multi-document transaction");
      if (command?.aggregate === "coupon_redemptions") {
        const id = command?.pipeline?.[0]?.$match?.couponId?.$oid;
        const n = rows[id] ?? 0;
        // $count answers with no document when nothing matched.
        return { cursor: { firstBatch: n > 0 ? [{ n }] : [] }, ok: 1 };
      }
      if (command?.update === "discount_codes") {
        const update = command.updates[0];
        const target = coupons.find((coupon) => coupon.id === update.q._id.$oid);
        const matches = target && (target.usedCount === undefined || target.usedCount === null);
        if (!matches) return { n: 0, nModified: 0, ok: 1 };
        target!.usedCount = update.u.$set.usedCount;
        return { n: 1, nModified: 1, ok: 1 };
      }
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    }),
  };
  return { client, commands };
};

// The claim as the checkout runs it (shared.ts): the cap against the stored
// counter, then the first use for an absent counter or the increment otherwise.
const claim = async (client: any, coupons: Coupon[], id: string) => {
  const coupon = coupons.find((item) => item.id === id)!;
  const refused =
    couponLimitRefusal({ usedCount: coupon.usedCount, heldForCode: 0, maxUses: coupon.maxUses }) === "cap";
  if (refused) return "refused";
  if (coupon.usedCount == null) {
    await takeFirstCouponUse(client, id);
  } else {
    coupon.usedCount += 1;
  }
  return "allowed";
};

describe("takeFirstCouponUse seeds the counter from the redemption rows", () => {
  it("refuses the second claim on a capped coupon that has 500 rows and no counter", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 500 }];
    const { client } = makeClient(coupons, { c1: 500 });

    // The first claim is the one that discovers the absence: it is let through
    // (the cap read the absent counter as 0) and it writes the counted history
    // plus itself. Every claim after it meets a cap that is full.
    expect(await claim(client, coupons, "c1")).toBe("allowed");
    expect(coupons[0].usedCount).toBe(501);
    expect(await claim(client, coupons, "c1")).toBe("refused");
  });

  it("writes the counted rows plus this use, not 1", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 1000 }];
    const { client } = makeClient(coupons, { c1: 7 });

    expect(await takeFirstCouponUse(client, "c1")).toBe(true);
    expect(coupons[0].usedCount).toBe(8);
  });

  it("still writes 1 for a coupon with no redemption rows", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 5 }];
    const { client } = makeClient(coupons, {});

    expect(await takeFirstCouponUse(client, "c1")).toBe(true);
    expect(coupons[0].usedCount).toBe(1);
  });

  it("counts only this coupon's rows", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 100 }];
    const { client, commands } = makeClient(coupons, { c1: 3, other: 90 });

    await takeFirstCouponUse(client, "c1");

    expect(commands[0]).toMatchObject({
      aggregate: "coupon_redemptions",
      pipeline: [{ $match: { couponId: { $oid: "c1" } } }, { $count: "n" }],
    });
    expect(coupons[0].usedCount).toBe(4);
  });

  it("leaves a counter that is already a number alone", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 100, usedCount: 4 }];
    const { client } = makeClient(coupons, { c1: 50 });

    expect(await takeFirstCouponUse(client, "c1")).toBe(false);
    expect(coupons[0].usedCount).toBe(4);
  });

  it("writes nothing when the rows cannot be counted, rather than writing 1 over an unknown history", async () => {
    const coupons: Coupon[] = [{ id: "c1", maxUses: 5 }];
    const client = {
      $runCommandRaw: jest.fn(async (command: any) => {
        if (command?.aggregate) return { ok: 1 };
        throw new Error("the write must not be reached");
      }),
    };

    await expect(takeFirstCouponUse(client, "c1")).rejects.toThrow(/redemption rows/);
    expect(coupons[0].usedCount).toBeUndefined();
  });
});
