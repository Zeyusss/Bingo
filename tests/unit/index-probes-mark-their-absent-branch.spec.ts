// Every probe that refuses the boot marks its refusal as "this index is absent".
//
// The gather collects `IndexPrerequisiteError` and rethrows anything else, so that a database the
// service cannot reach surfaces as the connection failure it is rather than as an instruction to
// run an index script. That makes the marker load-bearing in both directions: a probe that forgets
// it turns a genuinely missing index into a bare rethrow - the boot still fails, with one error
// and no list - and nothing else would notice, because the gather spec drives fakes.
//
// So this drives the eight real probes against a client that answers an empty cursor, and asserts
// each one rejects with the marker. It needs no database: the probes read one reply and decide.
// It also catches a probe that returns instead of throwing, which no other case would.
import { IndexPrerequisiteError } from "../../apps/order-service/src/utils/boot-index-report";
import { assertCouponUsageIndex } from "../../apps/order-service/src/utils/coupon-usage-index";
import {
  assertChargebackDisputeIndex,
} from "../../apps/order-service/src/utils/chargeback-dispute-index";
import {
  assertLedgerEntryIndex,
  assertLedgerRefusalIndex,
  assertWithdrawalIndexes,
} from "../../apps/order-service/src/utils/withdrawal-index";
import { assertShopRefundIndex } from "../../apps/order-service/src/utils/shop-refund-index";
import { assertWithdrawalReferenceIndex } from "../../apps/order-service/src/utils/withdrawal-reference-index";
import { readOrderNumberIndex } from "../../apps/order-service/src/utils/order-number-index";
import { assertOpenCaseIndex } from "../../apps/order-service/src/utils/open-case-index";

// A collection that exists and carries no index beyond `_id`: what `prisma db push` leaves on a
// fresh database for every index Prisma cannot declare. The counter stubs are here for the one
// probe that also seeds, so the client is the same shape for all eight.
const emptyClient = (): any => ({
  $runCommandRaw: jest.fn(async () => ({ cursor: { firstBatch: [{ name: "_id_", key: { _id: 1 } }] } })),
  order_number_counter: {
    findUnique: jest.fn(async () => null),
    upsert: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
});

const probes: Array<[string, (client: any) => Promise<unknown>]> = [
  ["coupon_user_usage", (client) => assertCouponUsageIndex(client)],
  ["withdrawal_requests unique indexes", (client) => assertWithdrawalIndexes(client)],
  ["ledger_entries", (client) => assertLedgerEntryIndex(client)],
  ["ledger_refusals", (client) => assertLedgerRefusalIndex(client)],
  ["chargeback_disputes", (client) => assertChargebackDisputeIndex(client)],
  ["orders (shopId, refundStatus)", (client) => assertShopRefundIndex(client)],
  ["withdrawal_requests (shopId, payoutReference)", (client) => assertWithdrawalReferenceIndex(client)],
  ["orders (orderNumber)", (client) => readOrderNumberIndex(client)],
  ["order_cases (orderId) open statuses", (client) => assertOpenCaseIndex(client)],
];

it.each(probes)("%s marks its absent branch, so the gather reports it as missing", async (_what, run) => {
  await expect(run(emptyClient())).rejects.toBeInstanceOf(IndexPrerequisiteError);
});

// The one branch an empty cursor cannot reach: the withdrawal check refuses a database that still
// carries the old global unique index on `idempotencyKey` alone, which it can only see once both
// indexes it needs are present. Its own cursor, then, rather than dropping it from the table.
it("withdrawal_requests still carrying the global key marks its refusal too", async () => {
  const client: any = {
    $runCommandRaw: jest.fn(async () => ({
      cursor: {
        firstBatch: [
          { name: "_id_", key: { _id: 1 } },
          { name: "withdrawal_holds_shopId_key", key: { shopId: 1 }, unique: true },
          {
            name: "withdrawal_requests_shopId_idempotencyKey_key",
            key: { shopId: 1, idempotencyKey: 1 },
            unique: true,
          },
          { name: "withdrawal_requests_idempotencyKey_key", key: { idempotencyKey: 1 }, unique: true },
        ],
      },
    })),
  };

  await expect(assertWithdrawalIndexes(client)).rejects.toBeInstanceOf(IndexPrerequisiteError);
});

// And the other direction, so the marker is not simply "these functions always throw it": a
// database that carries the index answers with its name.
it("a probe that finds its index returns the name instead of throwing", async () => {
  const client: any = {
    $runCommandRaw: jest.fn(async () => ({
      cursor: {
        firstBatch: [
          { name: "_id_", key: { _id: 1 } },
          { name: "coupon_user_usage_couponId_userId_key", key: { couponId: 1, userId: 1 }, unique: true },
        ],
      },
    })),
  };

  await expect(assertCouponUsageIndex(client)).resolves.toBe("coupon_user_usage_couponId_userId_key");
});
