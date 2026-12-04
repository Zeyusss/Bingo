// Shop deletion sweep: a run where every shop failed must be recorded as a
// failure, and soft-deleted products must carry a deletedAt so the product
// cleanup cron can ever reach them.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));

import { runShopDeletion } from "../../apps/seller-service/src/jobs/shop-deletion.job";

const shop = { id: "shop-1", sellerId: "seller-1", name: "Shop" };

const makeDeps = (options: { shops: any[]; transactionFails?: boolean }) => {
  const tx = {
    sellers: { update: jest.fn().mockResolvedValue({}) },
    shops: { update: jest.fn().mockResolvedValue({}) },
    products: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const db = {
    shops: { findMany: jest.fn().mockResolvedValue(options.shops), count: jest.fn().mockResolvedValue(1) },
    sellers: { count: jest.fn().mockResolvedValue(1) },
    $transaction: jest.fn(async (work: any) => {
      if (options.transactionFails) throw new Error("write failed");
      return work(tx);
    }),
  };
  const recordJobRun = jest.fn().mockResolvedValue(undefined);
  return { tx, db, deps: { prisma: db as any, recordJobRun } };
};

describe("runShopDeletion", () => {
  it("records a failure when every shop could not be processed", async () => {
    const { deps } = makeDeps({ shops: [shop], transactionFails: true });

    await runShopDeletion(deps as any);

    expect(deps.recordJobRun).toHaveBeenCalledWith(
      "shop_deletion_processing",
      expect.objectContaining({
        status: "Failed",
        details: { processed: 1, failed: 1 },
      }),
    );
  });

  it("records success when every shop went through", async () => {
    const { deps } = makeDeps({ shops: [shop] });

    await runShopDeletion(deps as any);

    expect(deps.recordJobRun).toHaveBeenCalledWith(
      "shop_deletion_processing",
      expect.objectContaining({ status: "Success", details: { processed: 1, failed: 0 } }),
    );
  });

  it("soft-deletes the shop's products with a deletedAt", async () => {
    const { tx, deps } = makeDeps({ shops: [shop] });

    await runShopDeletion(deps as any);

    expect(tx.products.updateMany).toHaveBeenCalledWith({
      where: { shopId: "shop-1", AND: [{ OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] }] },
      data: { isDeleted: true, deletedAt: expect.any(Date) },
    });
  });
});
