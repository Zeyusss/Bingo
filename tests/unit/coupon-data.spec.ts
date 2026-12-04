const runCommandRaw = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { $runCommandRaw: (...a: unknown[]) => runCommandRaw(...a) },
}));

import { couponUsedCountIsAbsent } from "../../apps/order-service/src/utils/coupon-data";

describe("couponUsedCountIsAbsent", () => {
  beforeEach(() => runCommandRaw.mockReset());

  it("asks Mongo for this coupon with usedCount absent or null", async () => {
    runCommandRaw.mockResolvedValue({ n: 1 });
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).resolves.toBe(true);
    expect(runCommandRaw).toHaveBeenCalledWith({
      count: "discount_codes",
      query: { _id: { $oid: "665f1f77bcf86cd799439011" }, usedCount: null },
    });
  });

  it("is false when the row has a usedCount", async () => {
    runCommandRaw.mockResolvedValue({ n: 0 });
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).resolves.toBe(false);
  });

  it("is false when the lookup fails, so the normal message is kept", async () => {
    runCommandRaw.mockRejectedValue(new Error("boom"));
    await expect(couponUsedCountIsAbsent("665f1f77bcf86cd799439011")).resolves.toBe(false);
  });
});
