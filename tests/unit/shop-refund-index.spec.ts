// The wallet's reserved-refund index, checked at boot.
//
// `reservedRefundHoldMinorForShop` asks `orders` for one shop's rows in a refund state, and
// `(shopId, refundStatus)` is the pair it asks for. The deploy creates that index with
// `npx prisma db push` and the image does not, so a database never pushed since the line
// existed answers the read through the wider `(shopId, createdAt)` index: correct, and slower
// every month the shop sells. Nothing outside can see the difference, which is why it is
// checked where the other money indexes are checked.
import { assertShopRefundIndex } from "../../apps/order-service/src/utils/shop-refund-index";

const PAIR = { shopId: 1, refundStatus: 1 };
const PUSHED = { name: "orders_shopId_refundStatus_idx", key: PAIR };

const client = (answer: any[] | Error) => ({
  $runCommandRaw: jest.fn(async ({ listIndexes }: any) => {
    if (answer instanceof Error) throw answer;
    return { cursor: { firstBatch: answer } };
  }),
});

describe("assertShopRefundIndex", () => {
  it("passes on the index a push creates, and names it", async () => {
    await expect(
      assertShopRefundIndex(client([{ name: "_id_", key: { _id: 1 } }, PUSHED])),
    ).resolves.toBe("orders_shopId_refundStatus_idx");
  });

  it("matches by key shape, not by the name a hand-written createIndex gives", async () => {
    const handWritten = [
      { name: "_id_", key: { _id: 1 } },
      { name: "shopId_1_refundStatus_1", key: PAIR },
    ];
    await expect(assertShopRefundIndex(client(handWritten))).resolves.toBe("shopId_1_refundStatus_1");
  });

  it("accepts a descending key, because both fields are compared for equality", async () => {
    const descending = [
      { name: "_id_", key: { _id: 1 } },
      { name: "shopId_1_refundStatus_-1", key: { shopId: 1, refundStatus: -1 } },
    ];
    await expect(assertShopRefundIndex(client(descending))).resolves.toBe("shopId_1_refundStatus_-1");
  });

  it("refuses to start when only the shop is indexed", async () => {
    const shopOnly = [
      { name: "_id_", key: { _id: 1 } },
      { name: "orders_shopId_createdAt_idx", key: { shopId: 1, createdAt: 1 } },
    ];
    await expect(assertShopRefundIndex(client(shopOnly))).rejects.toThrow(
      /orders has no index on \(shopId, refundStatus\) - found _id_, orders_shopId_createdAt_idx/,
    );
  });

  it("refuses a partial index, which skips the rows the read has to count", async () => {
    const partial = [
      { name: "_id_", key: { _id: 1 } },
      {
        name: "orders_shopId_refundStatus_partial",
        key: PAIR,
        partialFilterExpression: { refundStatus: { $exists: true } },
      },
    ];
    await expect(assertShopRefundIndex(client(partial))).rejects.toThrow(
      /no index on \(shopId, refundStatus\)/,
    );
  });

  it("refuses a sparse index for the same reason", async () => {
    const sparse = [{ name: "_id_", key: { _id: 1 } }, { name: "orders_pair_sparse", key: PAIR, sparse: true }];
    await expect(assertShopRefundIndex(client(sparse))).rejects.toThrow(/no index on \(shopId, refundStatus\)/);
  });

  it("refuses to start when the collection cannot be listed at all", async () => {
    await expect(assertShopRefundIndex(client(new Error("ns does not exist")))).rejects.toThrow(
      /orders cannot be listed .*npx prisma db push/,
    );
  });
});
