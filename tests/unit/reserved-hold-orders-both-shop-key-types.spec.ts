// The reserved-refund hold's orders read, the third reader of the two shop-id forms.
//
// `reservedRefundHoldMinorForShop` reads twice: the shop's orders, then their ledger rows. #2122 put
// the ledger read on the both-types match because `ledger_entries.shopId` is `@db.ObjectId` and live
// rows hold the plain string too; #2130 did the same for the orders read at
// seller-ledger-write.ts:1274-1284. Until this case, nothing would have reddened if that orders read
// went back to one type - and with the orders read wrong, the ledger fix has nothing to look rows up
// for: the hold is computed correctly over the wrong population.
//
// The instrument is the one this repo already uses for the other two readers of the same two forms
// (seller-orders-both-shop-key-types.spec.ts:140-142, seller-dashboard-both-shop-key-types.spec.ts:154):
// assert the pipeline's own `$match`, because a double decides what the database holds and therefore
// cannot answer which match the code asked for.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { orderIdEitherType } from "@packages/utils/order-case-rows";
import {
  orderLedgerProjection,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";

const SHOP = "64b7f0f0f0f0f0f0f0f0f0f0";

const client = () => ({
  orders: {
    aggregateRaw: jest.fn(async (..._args: any[]) => []),
    findMany: jest.fn(async (..._args: any[]) => []),
  },
  ledger_entries: { aggregateRaw: jest.fn(async (..._args: any[]) => []) },
});

it("asks for the shop's orders in both key forms, through the shared helper", async () => {
  const db = client();

  await reservedRefundHoldMinorForShop(SHOP, db);

  const pipeline = (db.orders.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline;
  // Asserted against the helper rather than against a retyped literal, so the shape the hold asks
  // for and the shape the other two readers ask for cannot drift into two idioms.
  expect(pipeline[0].$match.shopId).toEqual(orderIdEitherType(SHOP));
  // Both forms, spelled out: the ObjectId wrapper and the plain string. A typed filter can express
  // one of them, and the row exists because the other half of a shop's orders then disappears.
  expect(pipeline[0].$match.shopId.$in).toEqual([{ $oid: SHOP }, SHOP]);
  // The reservation states still narrow the read, so this is the hold's population and not the shop.
  expect(Array.isArray(pipeline[0].$match.refundStatus.$in)).toBe(true);
  expect(pipeline[0].$match.refundStatus.$in.length).toBeGreaterThan(0);
  // The columns the hold reads, not the ids: they come back on this reply, projected from the same
  // select the typed read used, so there is one projection list in this function rather than a raw
  // second copy of it.
  expect(pipeline[1]).toEqual({ $project: orderLedgerProjection() });
});
