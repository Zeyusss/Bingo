// The reserved-refund hold's read, the third reader of the two shop-id forms - and now one read.
//
// `reservedRefundHoldMinorForShop` used to read twice: the shop's orders, then their ledger rows,
// with the second match built in JavaScript from the ids the first reply returned. #2122 put the
// ledger read on the both-types match because `ledger_entries.shopId` is `@db.ObjectId` and live rows
// hold the plain string too; #2130 did the same for the orders read. Row 3402 merged the two into one
// aggregation whose `$lookup` carries both matches, so what used to be a second round trip is a stage
// of the same pipeline - and the join has to keep both halves of the scope the second read had.
//
// Until the orders case below, nothing would have reddened if that orders read went back to one type -
// and with the orders read wrong, the join has nothing to hang rows off: the hold is computed correctly
// over the wrong population.
//
// The instrument is the one this repo already uses for the other two readers of the same two forms
// (seller-orders-both-shop-key-types.spec.ts, seller-dashboard-both-shop-key-types.spec.ts): assert
// the pipeline's own matches, because a double decides what the database holds and therefore cannot
// answer which match the code asked for.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { orderIdEitherType } from "@packages/utils/order-case-rows";
import {
  orderLedgerProjection,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";

const SHOP = "64b7f0f0f0f0f0f0f0f0f0f0";

// One aggregation and nothing else. The ledger collection is absent on purpose: the rows arrive inside
// the orders reply now, so a second raw read is a TypeError here rather than a figure assembled from
// two replies nobody noticed had drifted apart.
const client = () => ({
  orders: { aggregateRaw: jest.fn(async (..._args: any[]) => []) },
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

it("hangs the ledger rows off each order in the same pipeline, keeping the scope the second read had", async () => {
  const db = client();

  await reservedRefundHoldMinorForShop(SHOP, db);

  const pipeline = (db.orders.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline;
  // One read: the second raw aggregation is gone, and its match is a stage of this one.
  expect(db.orders.aggregateRaw).toHaveBeenCalledTimes(1);
  const lookups = pipeline.filter((stage: any) => stage?.$lookup);
  expect(lookups.length).toBe(1);
  const lookup = lookups[0].$lookup;
  expect(lookup.from).toBe("ledger_entries");
  expect(lookup.as).toBe("rows");
  // The join key is the order's own `_id`, bound by the stage rather than rebuilt per row in JS.
  expect(lookup.let).toEqual({ orderKey: "$_id" });

  const inner = lookup.pipeline ?? [];
  // The account, and the shop in both of the forms `ledger_entries.shopId` holds - the same scope the
  // second read matched. Dropping either one counts rows the figure was never about.
  const scope = inner.find((stage: any) => stage?.$match && !stage.$match.$expr)?.$match ?? {};
  expect(scope.account).toBeDefined();
  expect(scope.shopId).toEqual(orderIdEitherType(SHOP));

  // Both id forms, and both regardless of how the order's own `_id` is stored: a row written the other
  // way from its order is exactly the row a typed re-read lost (row 3396), and the read this replaces
  // matched every id in both forms.
  const arms = inner.find((stage: any) => stage?.$match?.$expr)?.$match.$expr?.$or ?? [];
  const values = arms.map((arm: any) => arm?.$eq?.[0]);
  const keys = arms.map((arm: any) => arm?.$eq?.[1]);
  expect(values).toContain("$orderId");
  expect(keys).toContain("$$orderKey");
  // The text arm, spelled out: `$toString` on both sides, with `$ifNull` because the column is
  // nullable and a withdrawal's debit belongs to no order.
  const textArm = arms.find((arm: any) => typeof arm?.$eq?.[0] === "object");
  expect(textArm.$eq[0].$toString.$ifNull[0]).toBe("$orderId");
  expect(textArm.$eq[1]).toEqual({ $toString: "$$orderKey" });
});
