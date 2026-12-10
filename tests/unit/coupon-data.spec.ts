const runCommandRaw = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { $runCommandRaw: (...a: unknown[]) => runCommandRaw(...a) },
}));

import { couponUsedCountIsAbsent, takeFirstCouponUse } from "../../apps/order-service/src/utils/coupon-data";

describe("couponUsedCountIsAbsent", () => {
  beforeEach(() => runCommandRaw.mockReset());

  it("asks Mongo for this coupon with usedCount absent or null, with an aggregate", async () => {
    runCommandRaw.mockResolvedValue({ cursor: { firstBatch: [{ n: 1 }] } });
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).resolves.toBe(true);
    // An aggregate and not the `count` command: the only production caller asks this
    // inside a transaction, where MongoDB refuses `count` outright.
    expect(runCommandRaw).toHaveBeenCalledWith({
      aggregate: "discount_codes",
      pipeline: [{ $match: { _id: { $oid: "665f1f77bcf86cd799439011" }, usedCount: null } }, { $count: "n" }],
      cursor: {},
    });
  });

  it("is false when the row has a usedCount", async () => {
    // `$count` answers with no document at all when nothing matched.
    runCommandRaw.mockResolvedValue({ cursor: { firstBatch: [] } });
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).resolves.toBe(false);
  });

  it("rejects when the question goes unanswered, instead of answering that the counter is there", async () => {
    // The fact this pins: "the command never ran" is not "the counter is present".
    // The old catch answered false for any failure, and inside the claim transaction
    // the command failed every time - so a legitimate buyer whose coupon row predates
    // the counter was refused with the cap error. Answering false again is the defect.
    runCommandRaw.mockRejectedValue(new Error("Transaction API error: does not match any in-progress transactions"));
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).rejects.toThrow(
      "does not match any in-progress transactions",
    );
  });

  it("rejects when the reply carries no cursor, because that is not an answer either", async () => {
    runCommandRaw.mockResolvedValue({ ok: 1 });
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).rejects.toThrow(
      "the aggregate answered without a cursor",
    );
  });
});

describe("takeFirstCouponUse", () => {
  beforeEach(() => runCommandRaw.mockReset());

  const couponId = "665f1f77bcf86cd799439011";
  const client = { $runCommandRaw: (...a: unknown[]) => runCommandRaw(...a) };
  const updates = () =>
    runCommandRaw.mock.calls.map((c: any[]) => c[0]).filter((c: any) => c?.update === "discount_codes");

  // The repair's own write, pinned as a command: the filter is what makes exactly one
  // of two writers win, and the $set is absolute, not an increment. Without this the
  // repair can go live with nothing at unit level watching the statement it sends.
  it("writes the counter in one document write, filtered on the absent field", async () => {
    runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.aggregate === "coupon_redemptions") return { cursor: { firstBatch: [{ n: 2 }] } };
      return { n: 1, nModified: 1 };
    });

    await expect(takeFirstCouponUse(client, couponId)).resolves.toBe(true);

    expect(updates()).toEqual([
      {
        update: "discount_codes",
        updates: [
          {
            q: { _id: { $oid: couponId }, usedCount: null },
            u: { $set: { usedCount: 3 } },
            multi: false,
          },
        ],
      },
    ]);
  });

  // The number is counted from the redemption rows, so it is the same on every call
  // for the same rows: a second call writes 3 again rather than 4. That is why the
  // filter, and not the arithmetic, is what decides the winner - and why a loosened
  // filter cannot be told apart by the state it leaves, only by how many writes land.
  it("writes the same number on a second call rather than incrementing it", async () => {
    runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.aggregate === "coupon_redemptions") return { cursor: { firstBatch: [{ n: 2 }] } };
      return { n: 1, nModified: 1 };
    });

    await takeFirstCouponUse(client, couponId);
    await takeFirstCouponUse(client, couponId);

    const writes = updates();
    expect(writes).toHaveLength(2);
    expect(writes[0].updates[0].u.$set.usedCount).toBe(3);
    expect(writes[1].updates[0].u.$set.usedCount).toBe(3);
  });
});
