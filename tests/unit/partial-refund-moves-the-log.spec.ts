// A part refund the provider paid back has to say so in the order's log, not only in the columns.
//
// The allocation arm raises `refundSettledMinor` and appends `refund_committed` - the raise - and
// nothing that states the money moved. The buyer's status sentence folds the log
// (`packages/utils/refund-status.ts`, `refundStatusOf` reads the fold first) while the money line
// beside it reads the column (`partAlreadyBack`), so one page said the refund was pending and that
// 200.00 EGP of 500.00 EGP had been refunded in the same breath. The nightly replay says the same
// thing from the other side: `orders.refundSettledMinor is 20000 and no event in this order's log
// has ever named a settled refund` (order-events-replay.ts, the settled pair).
//
// The two cases below drive the real handler - one partial `charge.refunded` whose refund list
// carries a succeeded refund - and fold the events it wrote. The first is the state the buyer can
// be in with no case and no payout at all; the second adds the hand payout measured on the running
// stack, which lands correctly and cannot close a gap the other arm opens.
import { deriveOrderState } from "@packages/utils/order-state";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    del: jest.fn(),
    set: jest.fn(),
    hset: jest.fn(),
    hget: jest.fn().mockResolvedValue(null),
    hgetall: jest.fn(),
    hdel: jest.fn(),
    ttl: jest.fn(),
  },
}));

// The version store the appends move. It has to be honest rather than canned: the writer refuses a
// reply that is not the number its own read computed, and this cut makes the allocation arm append
// twice in one transaction - a flat answer reds the second append and takes the write with it.
const versions = new Map<string, number>();
// The version each append landed on, in the order the appends asked for it. Recorded because the
// chain is the claim: two appends on one row have to be numbered 1 then 2, not 1 and 1, and a case
// that only asserts both succeeded would pass on a double that answered anything.
const landedVersions: number[] = [];
const orderEvents: any[] = [];
const versionOf = (orderId: string) => versions.get(orderId) ?? 0;

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    order_events: {
      // The log read the writer uses before it appends (`readOrderLog` goes through the raw
      // aggregation, both id types), so the rows this file's handler wrote are the rows it sees.
      aggregateRaw: jest.fn(async () => orderEvents),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => {
        orderEvents.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    order_cases: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    notifications: { create: jest.fn() },
    payment_drifts: { findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})) },
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.findAndModify === "orders") {
        const id = command?.query?._id?.$oid ?? command?.query?._id;
        const next = versionOf(String(id)) + 1;
        versions.set(String(id), next);
        landedVersions.push(next);
        return { value: { stateVersion: next }, ok: 1 };
      }
      if (command?.updates) return { n: 1, nModified: 1, ok: 1 };
      return { cursor: { firstBatch: [] }, ok: 1 };
    }),
  };
  client.$transaction = jest.fn((fn: any) =>
    fn(require("../helpers/interactive-transaction-fixture").transactionView(client)),
  );
  return { __esModule: true, default: client };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  commitReservation: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
  },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/** The order the payment covers: 500.00, and the provider sends 200.00 of it back. */
const PARTIAL_REFUND_MINOR = 20_000;
const ORDER_TOTAL_MINOR = 50_000;

const orderRow = () => ({
  id: "order-1",
  orderNumber: "ORD-2672004",
  total: ORDER_TOTAL_MINOR / 100,
  status: "Paid",
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  userId: "buyer-1",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  shop: { sellerId: "seller-1" },
});

const deliverPartialChargeRefunded = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_partial_refund",
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_1",
        payment_intent: "pi_1",
        amount_refunded: PARTIAL_REFUND_MINOR,
        // The charge's own list accounts for nothing here, so the handler reads the provider's.
        refunds: { data: [], has_more: false },
      },
    },
  });
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    makeRes(),
    jest.fn(),
  );
};

/** The figure the handler wrote into the column, read from the write rather than restated. */
const columnAfterTheEvent = (): number => {
  const writes = db.orders.updateMany.mock.calls
    .map((call: any) => call[0]?.data)
    .filter((data: any) => data && typeof data.refundedMinor === "number");
  expect(writes).toHaveLength(1);
  return writes[0].refundedMinor;
};

const foldedLog = () => deriveOrderState(orderEvents.map((row: any) => ({ ...row })) as any);

beforeEach(() => {
  jest.clearAllMocks();
  versions.clear();
  landedVersions.length = 0;
  orderEvents.length = 0;
  db.orders.findMany.mockResolvedValue([orderRow()]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The row as every read inside the transaction sees it: nothing recorded yet, and the version the
  // last append moved.
  db.orders.findUnique.mockImplementation(async () => ({
    stateVersion: versionOf("order-1"),
    refundedMinor: null,
    refundStatus: null,
    refundSettledMinor: null,
    refundSettledIds: [],
    refundFailedIds: [],
    refundSettledMovements: [],
  }));
  db.order_events.aggregateRaw.mockImplementation(async () => orderEvents);
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  (stripe as any).charges.retrieve.mockResolvedValue({
    id: "ch_1",
    refunds: { data: [{ id: "re_seam_4", amount: PARTIAL_REFUND_MINOR, status: "succeeded", metadata: {} }] },
  });
});

describe("a part refund the provider paid back", () => {
  it("numbers the two facts on one row 1 then 2, so neither append reads a version the other moved", async () => {
    await deliverPartialChargeRefunded();

    // Each append obtains its own expected version: `recordOrderEventOnly` takes only the event
    // (order-events.ts:630-633) and reads `orders.stateVersion` itself inside the transaction
    // (:651), computes `landed` from it (:684), and hands that number to `advanceVersion` (:706),
    // which refuses any reply that is not it. So the second append cannot be reading the version the
    // handler held before the first one moved - it would compute 1, the row would answer 2, and the
    // transaction would abort before the wallet writer. The numbers below are that read's answers.
    expect(landedVersions).toEqual([1, 2]);
    const settled = orderEvents.filter((row: any) => row.kind === "refund_settled");
    const committed = orderEvents.filter((row: any) => row.kind === "refund_committed");
    expect(committed).toHaveLength(1);
    expect(settled).toHaveLength(1);
    // `seq` is the number the append computed, so the two events state the chain themselves.
    expect([committed[0].seq, settled[0].seq]).toEqual([1, 2]);
  });

  it("states the money that moved, so the fold agrees with the column it was written beside", async () => {
    await deliverPartialChargeRefunded();

    const column = columnAfterTheEvent();
    const folded = foldedLog();

    // The column is money committed and the marker money moved; on this event both are the 200.00
    // the provider sent back, and the fold has to read the same figure off the log.
    expect(column).toBe(PARTIAL_REFUND_MINOR);
    expect(folded?.refundedMinor).toBe(column);
    // The word the buyer reads. `refund_pending` beside a column saying 200.00 came back is the
    // contradiction this cut removes, and it is the second assertion the fix has to carry.
    expect(folded?.moneyState).toBe("partly_refunded");
  });

  it("leaves no gap for a hand payout to fall into once the case pays the rest", async () => {
    await deliverPartialChargeRefunded();
    // The event measured on the running stack for the payout of the remaining 300.00: the case
    // panel's own append, which is correct and stays as it is.
    orderEvents.push({
      orderId: "order-1",
      seq: 99,
      kind: "refund_settled",
      actorType: "system",
      idempotencyKey: "refund_settled:order-1:case-settled:case-1:0:ref",
      data: { amountMinor: ORDER_TOTAL_MINOR - PARTIAL_REFUND_MINOR, full: true, caseId: "case-1", refundKey: null },
    });

    const folded = foldedLog();

    // 200.00 from the provider plus 300.00 from the person is the 500.00 the columns hold after the
    // payout. Without the provider arm's own fact the log stopped at 300.00, and the buyer's page
    // folded that to "300.00 of 500.00 returned" over a row that had refunded all of it.
    expect(folded?.refundedMinor).toBe(ORDER_TOTAL_MINOR);
  });
});
