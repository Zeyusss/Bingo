// Row 556: the helper's contract. The create is the arbiter; a collision refreshes
// the winner's row and answers false; any other failure is not swallowed.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { uniqueShopVisitors: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() } },
}));
import prisma from "@packages/libs/prisma";
import { recordShopVisitor } from "../../packages/utils/record-shop-visitor";

const db = prisma as any;
beforeEach(() => jest.resetAllMocks());

describe("recordShopVisitor", () => {
  it("answers true on the create that inserted, without reading first", async () => {
    db.uniqueShopVisitors.create.mockResolvedValue({});
    await expect(recordShopVisitor("s", "u")).resolves.toBe(true);
    expect(db.uniqueShopVisitors.findUnique).not.toHaveBeenCalled();
    expect(db.uniqueShopVisitors.update).not.toHaveBeenCalled();
  });

  it("answers false and refreshes visitedAt when the create collides", async () => {
    db.uniqueShopVisitors.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    db.uniqueShopVisitors.update.mockResolvedValue({});
    await expect(recordShopVisitor("s", "u")).resolves.toBe(false);
    expect(db.uniqueShopVisitors.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shopId_userId: { shopId: "s", userId: "u" } } }),
    );
  });

  it("does not turn another failure into a repeat visit", async () => {
    db.uniqueShopVisitors.create.mockRejectedValue(new Error("mongo down"));
    await expect(recordShopVisitor("s", "u")).rejects.toThrow("mongo down");
    expect(db.uniqueShopVisitors.update).not.toHaveBeenCalled();
  });
});
