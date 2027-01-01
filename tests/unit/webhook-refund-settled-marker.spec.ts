// A provider refund that lands on a row already carrying the money has to raise the
// settled marker, or the hand payout pays the same money twice.
//
// The chain, on master before this spec: a case decision reserves what it is about to
// pay by adding it to `refundedMinor` before anything leaves, so the row already holds
// the amount the provider then refunds. The allocation planner answers planned =
// max(already, named) and added = 0 (refund-allocation.ts:237-256), the webhook kept
// only allocations with addedMinor > 0, and every write in that path - the figure and
// the settled marker together - sat inside the loop over that filtered list. So the
// allocation that added no figure wrote neither: the row stayed refundStatus
// manual_pending with refundSettledMinor 0 while the money did leave.
//
// settleManualRefund then prices the hand payout from that marker
// (caseHandRefundPrice, case-decision.ts:724-730) and does not ask the provider. With
// the marker at 0 the price is "owed" for the whole decision, price.kind === "covered"
// never fires, and the hand payout goes out over the provider's refund.
//
// Each case below drives the real webhook (createOrder, the charge.refunded branch) over
// a row store that enforces the guarded writes the handler sends, then prices the hand
// payout through caseHandRefundPrice on the row that came out of it - which is the
// question the settle route asks, not a proxy for it.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    del: jest.fn(),
    set: jest.fn(),
    ttl: jest.fn(),
    hset: jest.fn(),
    hgetall: jest.fn(),
    hdel: jest.fn(),
  },
}));
jest.mock("@packages/libs/prisma", () => {
  const ledgerState: any = { rows: [] };
  (globalThis as any).__webhookLedger = ledgerState;
  const client: any = {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})) },
    orders: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      aggregateRaw: jest.fn(async () => []),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    order_cases: { findMany: jest.fn() },
    notifications: { create: jest.fn() },
    // The ledger, for the one case that runs the real writer instead of the mocked one.
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    ledger_entries: {
      findMany: async ({ where }: any) =>
        ledgerState.rows
          .filter((row: any) => (where?.shopId ? row.shopId === where.shopId : true))
          .map((row: any) => ({ ...row })),
      // The wallet's ledger read is raw now, because a typed filter on `shopId` is cast to an
      // ObjectId before it is sent and cannot ask the column for the plain string it also holds.
      // Same rows, in the database's own shape, with the date the model's default would write.
      aggregateRaw: async ({ pipeline }: any) => {
        const wanted = pipeline?.[0]?.$match?.shopId?.$in ?? [];
        const forms = wanted.map((value: any) => (value && typeof value === "object" ? value.$oid : value));
        return ledgerState.rows
          .filter((row: any) => (forms.length ? forms.includes(row.shopId) : true))
          .map((row: any, index: number) => ({
            _id: row._id ?? { $oid: `row-${index}` },
            ...row,
            createdAt: row.createdAt ?? new Date("2026-12-01T00:00:00.000Z"),
            availableAt: row.availableAt ?? null,
          }));
      },
      create: async ({ data }: any) => {
        ledgerState.rows.push({ ...data, shopId: data.shopId ?? "shop-1" });
        return data;
      },
    },
    ledger_refusals: { create: async ({ data }: any) => data },
    chargeback_disputes: { findMany: async () => [] },
    chargeback_caps: {
      findUnique: async () => null,
      upsert: async ({ create }: any) => create,
      updateMany: async () => ({ count: 0 }),
    },
  };
  // The allocation arm appends its `refund_committed` event in the same transaction as the figure,
  // so the double has to be able to hold one: without these the append throws inside the write and
  // the allocation aborts, which reads as "the handler wrote nothing" rather than as a fixture gap.
  client.order_events = {
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
    create: jest.fn(async (args: any) => args?.data ?? {}),
  };
  client.orders.findUnique = jest.fn(async () => ({ stateVersion: 0 }));
  client.$runCommandRaw = jest.fn(async () => ({ value: { stateVersion: 1 } }));
  client.$transaction = jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});
const mockSyncQuietly = jest.fn();
const mockSyncInTransaction = jest.fn();
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: (...args: any[]) => mockSyncQuietly(...args),
  syncSellerLedgerInTransaction: (...args: any[]) => mockSyncInTransaction(...args),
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
import { caseHandRefundPrice } from "../../packages/utils/order-status";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;
const charges = (stripe as any).charges;

const DECIDED_AT = new Date("2026-12-09T09:00:00.000Z");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/**
 * The order rows the handler reads and writes, with the guarded `updateMany` it sends
 * actually enforced: a write whose `where` does not match the row it names lands
 * nothing, which is what the handler's conflict retry is built on. Reading the mock's
 * call arguments instead would not tell the two apart.
 */
const orderRows = (
  rows: Record<string, any>[],
  options: {
    moveMarkerBeforeClaim?: { id: string; to: number };
    stalePlanMarker?: { id: string; as: number };
  } = {},
) => {
  const byId: Record<string, any> = {};
  for (const row of rows) byId[row.id] = { ...row };
  const writes: any[] = [];

  const armMatches = (row: any, arm: any): boolean => {
    if ("refundSettledMinor" in arm) {
      // The marker's two shapes: a number, or `unset()`'s absent/null pair. A row holding 0
      // matches neither arm of the pair, which is the distinction the pin turns on.
      const want = arm.refundSettledMinor;
      if (want === null) return row.refundSettledMinor === null || row.refundSettledMinor === undefined;
      if (want && typeof want === "object" && "isSet" in want) {
        const held = row.refundSettledMinor !== null && row.refundSettledMinor !== undefined;
        return held === Boolean(want.isSet);
      }
      return Math.round(Number(row.refundSettledMinor ?? 0)) === Math.round(Number(want));
    }
    if ("refundedMinor" in arm) {
      const want = arm.refundedMinor;
      if (want === null) return row.refundedMinor === null || row.refundedMinor === undefined;
      if (want && typeof want === "object" && "isSet" in want) {
        return want.isSet
          ? row.refundedMinor !== null && row.refundedMinor !== undefined
          : row.refundedMinor === null || row.refundedMinor === undefined;
      }
      return row.refundedMinor === want;
    }
    if ("refundStatus" in arm) {
      const want = arm.refundStatus;
      if (want && typeof want === "object" && "notIn" in want) return !want.notIn.includes(row.refundStatus);
      if (want && typeof want === "object" && "isSet" in want) {
        return (row.refundStatus !== null && row.refundStatus !== undefined) === want.isSet;
      }
      return row.refundStatus === want;
    }
    return false;
  };

  const matches = (row: any, where: any): boolean => {
    if (!where) return false;
    // The handler writes a payment's orders in one statement, keyed on the payment
    // rather than the row, so an absent id means "every row the other clauses match".
    if (where.id !== undefined && where.id !== row.id) return false;
    if ("refundedMinor" in where) {
      const want = where.refundedMinor;
      if (want === null) {
        if (row.refundedMinor !== null && row.refundedMinor !== undefined) return false;
      } else if (row.refundedMinor !== want) {
        return false;
      }
    }
    if ("refundSettledMinor" in where && !armMatches(row, where)) return false;
    const ors = Array.isArray(where.OR) ? where.OR : null;
    if (ors && ors.length > 0 && !ors.some((arm: any) => armMatches(row, arm))) return false;
    // Each AND entry is a condition of its own: one carrying an OR must match one of its arms, and a
    // plain one is evaluated as a where. Flattening every OR in the array into one `some` would let a
    // row satisfy the figure's clause with the marker's, which is the confusion the single-key form
    // created in the query itself.
    for (const entry of Array.isArray(where.AND) ? where.AND : []) {
      if (!entry || typeof entry !== "object") continue;
      if (Array.isArray(entry.OR)) {
        if (!entry.OR.some((arm: any) => armMatches(row, arm))) return false;
        continue;
      }
      if (!matches(row, entry)) return false;
    }
    // The id claim, which is one condition under each NOT inside an AND: a row carrying an id
    // that is already counted, or already reported failed, must not match. Evaluated rather
    // than ignored - a fake that skipped this would let the claim be dropped without a case
    // noticing, which is the shape this suite exists to refuse.
    const clauses = [
      where.NOT,
      ...(Array.isArray(where.AND) ? where.AND.flatMap((c: any) => c.NOT ?? []) : []),
    ];
    for (const clause of clauses) {
      const nots = Array.isArray(clause) ? clause : clause ? [clause] : [];
      for (const one of nots) if (listMatches(row, one)) return false;
    }
    return true;
  };

  /** Whether one list condition holds on the row: `has` or `hasSome` over an array column. */
  const listMatches = (row: any, cond: any): boolean => {
    const [field, filter] = Object.entries(cond ?? {})[0] ?? [];
    if (!field) return false;
    const held: string[] = Array.isArray(row[field]) ? row[field] : [];
    if (filter && typeof filter === "object" && "hasSome" in (filter as any)) {
      return ((filter as any).hasSome as string[]).some((id) => held.includes(id));
    }
    if (filter && typeof filter === "object" && "has" in (filter as any)) {
      return held.includes((filter as any).has);
    }
    return false;
  };

  const apply = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value && typeof value === "object" && "increment" in (value as any)) {
        row[key] = Math.round(Number(row[key] ?? 0)) + Number((value as any).increment);
      } else if (value && typeof value === "object" && "decrement" in (value as any)) {
        row[key] = Math.round(Number(row[key] ?? 0)) - Number((value as any).decrement);
      } else {
        row[key] = value;
      }
    }
  };

  db.orders.findMany.mockImplementation(async ({ where }: any) => {
    const answered = Object.values(byId)
      .filter(
        (row: any) =>
          (where.paymentIntentId === undefined || row.paymentIntentId === where.paymentIntentId) &&
          (where.shopId === undefined || row.shopId === where.shopId) &&
          !row.isDeleted
      )
      .map((row: any) => ({ ...row }));
    // A plan read that took its figure before a settlement committed: the row already holds the
    // newer one. This is the window a transaction cannot close, because the plan is read before the
    // transaction opens - unlike a move placed inside it, which the conflict machinery already
    // answers. Once only: the handler's second attempt re-plans and has to see the truth.
    if (options.stalePlanMarker && !planReadStale) {
      planReadStale = true;
      for (const row of answered) {
        if (row.id === options.stalePlanMarker.id) row.refundSettledMinor = options.stalePlanMarker.as;
      }
    }
    return answered;
  });
  db.orders.findUnique.mockImplementation(async ({ where }: any) => (byId[where.id] ? { ...byId[where.id] } : null));
  let movedMarker = false;
  let planReadStale = false;
  db.orders.findUnique.mockImplementation(async ({ where, select }: any) => {
    // The settlement lands between the plan's read and the claim's, and it is placed as the claim's
    // own read is answered: the claim selects the settled columns, and the plan's marker map was
    // built before this point. Applying it at the write instead would leave both reads holding the
    // same figure, and a pin built from either would then pass - which is the difference this
    // fixture exists to be able to tell apart.
    if (options.moveMarkerBeforeClaim && !movedMarker && select && "refundSettledMinor" in select) {
      movedMarker = true;
      const target = byId[where?.id];
      if (target) target.refundSettledMinor = options.moveMarkerBeforeClaim.to;
    }
    return byId[where.id] ? { ...byId[where.id] } : null;
  });
  db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
    const targets =
      where?.id !== undefined
        ? [byId[where.id]].filter(Boolean)
        : Object.values(byId).filter(
            (row: any) => where?.paymentIntentId === undefined || row.paymentIntentId === where.paymentIntentId
          );
    let count = 0;
    for (const row of targets) {
      if (!matches(row, where)) continue;
      apply(row, data);
      writes.push({ where, data });
      count += 1;
    }
    return { count };
  });

  return { rows: byId, writes };
};

const run = async (charge: Record<string, any>, eventId = "evt_1") => {
  webhooks.constructEvent.mockReturnValue({ id: eventId, type: "charge.refunded", data: { object: charge } });
  const res = makeRes();
  await createOrder({ headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any, res, jest.fn());
  return res;
};

/** A charge that is only partly refunded, so the event takes the allocation branch. */
const partialCharge = (amountRefunded: number, refunds: Record<string, any>[]) => ({
  id: "ch_1",
  payment_intent: "pi_1",
  amount_refunded: amountRefunded,
  currency: "egp",
  refunds: { data: refunds, has_more: false },
});

const settledRefund = (id: string, amount: number, orderId: string) => ({
  id,
  amount,
  status: "succeeded",
  metadata: { orderId },
});

/**
 * The row a case decision leaves behind: the amount it is about to pay is already in
 * `refundedMinor` as a reservation, the marker is where it stood when the cap was
 * written, and the row is the case's (`manual_pending`) until a person settles it.
 */
const decisionRow = (over: Record<string, any> = {}) => ({
  id: "o1",
  paymentIntentId: "pi_1",
  isDeleted: false,
  status: "Paid",
  total: 300,
  refundedMinor: 30000,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  refundOwedMinor: 30000,
  refundStatus: "manual_pending",
  createdAt: new Date("2026-12-08T09:00:00.000Z"),
  shop: { sellerId: "seller-1" },
  ...over,
});

/** The other order on the payment, so the charge itself is not refunded in full. */
const siblingRow = (over: Record<string, any> = {}) => ({
  id: "o2",
  paymentIntentId: "pi_1",
  isDeleted: false,
  status: "Paid",
  total: 300,
  refundedMinor: 0,
  refundSettledMinor: null,
  refundStatus: null,
  createdAt: new Date("2026-12-08T10:00:00.000Z"),
  shop: { sellerId: "seller-1" },
  ...over,
});

const priceOf = (row: any, decisionMinor: number) =>
  caseHandRefundPrice({
    decisionMinor,
    settledMinor: row.refundSettledMinor,
    settledBaseMinor: row.refundSettledBaseMinor,
    settledAt: row.refundSettledAt,
    decidedAt: DECIDED_AT,
  });

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  cache.ttl.mockResolvedValue(null);
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.notifications.create.mockResolvedValue({});
  db.order_cases.findMany.mockResolvedValue([]);
  charges.retrieve.mockResolvedValue({ id: "ch_1", refunds: { data: [], has_more: false } });
  ((globalThis as any).__webhookLedger.rows as any[]).length = 0;
});

describe("a provider refund on an order that already carries the money", () => {
  it("prices the hand payout as covered, so the decision is not paid a second time", async () => {
    // The money: a 300.00 order, a case that decided 300.00 and reserved it, and the
    // provider refunding that same 300.00 for the order. The plan places it and adds
    // nothing to the figure, because the figure already holds it.
    const { rows, writes } = orderRows([decisionRow(), siblingRow()]);

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    // The question the settle route asks, on the row the event left behind. At a
    // marker of 0 it answers "owed 30000" and the hand payout sends 300.00 over the
    // provider's 300.00: 600.00 on a 300.00 order.
    expect(priceOf(rows.o1, 30000)).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });

    // What the marker has to say for that answer, and the write that put it there.
    expect(rows.o1.refundSettledMinor).toBe(30000);
    const onO1 = writes.filter((write) => write.where.id === "o1");
    // Two writes: the marker's, and the projection row of the fact it records. This allocation
    // adds no figure, so until row 3876 it appended nothing at all and the marker moved with no
    // event behind it; it appends `refund_settled` now, and `recordOrderEventOnly` writes the row's
    // snapshot with every append. The snapshot belongs here for the same reason the event does: it
    // is what the buyer's headline reads, and the `full: true` this arm records when the marker
    // reaches the order's total is also what `providerRefundReachedTotalOnTheLog` answers with, so
    // the case can be closed as covered instead of paid a second time.
    expect(onO1).toHaveLength(2);
    // The figure is not written again: the row already holds this money as the
    // decision's reservation, so the write is the marker's alone.
    expect(onO1[0].data.refundedMinor).toBeUndefined();
    // Guarded on the figure the plan was built from, like every other write here, and NOT on
    // the refund's own id: the id claim is decided in code from the row the allocation reads,
    // because Prisma's "does not contain" filter excludes a document whose list field is
    // absent - which is what an omitted String[] is, on most rows - so a where-side claim
    // refuses the writes it exists to let through. The refusal itself is pinned by the
    // allocation's own case and by provider-refund-write-settled-marker.spec.ts.
    // The marker is pinned beside the figure, at the value the plan read it: this write's
    // increment was computed from that reading, so a settlement landing in the window has to
    // make the write match nothing rather than land on a figure that already moved.
    expect(onO1[0].where).toEqual({
      id: "o1",
      AND: [{ refundedMinor: 30000 }, { refundSettledMinor: 0 }],
    });
    // And the id rides the same write as the marker it explains.
    expect(onO1[0].data.refundSettledIds).toEqual({ push: ["re_1"] });
    // The append's own projection: the log now says the money moved, and it moved all of it. The
    // row's snapshot is what the buyer's headline reads, and `full: true` - the marker reaching the
    // order's total - is also what `providerRefundReachedTotalOnTheLog` answers with, so a person
    // settling this case is told the provider already paid instead of paying it again.
    expect(onO1[1].where).toEqual({ id: "o1" });
    expect(onO1[1].data.stateProjection).toEqual(
      expect.objectContaining({ moneyState: "refunded", refundedMinor: 30000 }),
    );
    // The reservation is not added to, and a case owns this row until a person
    // settles it, so its status is not this handler's to move.
    expect(rows.o1.refundedMinor).toBe(30000);
    expect(rows.o1.refundStatus).toBe("manual_pending");
  });

  it("refuses the write when the marker moved between the plan and the write, so the row keeps what settled", async () => {
    // The decision row carries 300.00 committed with the marker at 0. A settlement raises the marker
    // to 200.00 between the plan's read and the claim's read of the same row. The increment was
    // computed from the plan's figure, so landing it on the claim's would claim less settled than
    // moved - the direction a hand payout is priced from, which is the second payment this column
    // exists to prevent.
    const { rows, writes } = orderRows([decisionRow(), siblingRow()], {
      moveMarkerBeforeClaim: { id: "o1", to: 20000 },
    });

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    // The pinned write matched nothing and the handler re-planned from the row that had moved, so the
    // 200.00 that settled in the window is still on the row and the provider's 300.00 is added to it.
    // The truth is the whole 300.00: 200.00 that settled in the window plus the 100.00 this refund
    // still had to add. Without the pin the first attempt lands its 300.00 increment on the row that
    // already held 200.00 and the row claims 500.00 settled for money that moved 300.00.
    expect(rows.o1.refundSettledMinor).toBe(30000);
    const onO1 = writes.filter((write) => write.where.id === "o1");
    // The refused attempt wrote nothing - not the marker, and no event: the append sits after the
    // `throw allocationConflict` that the missed write raises, so the transaction ends before the
    // log is touched. What the two entries are is the re-plan's marker write and the projection of
    // the append that ran on it. The refusal still refuses everything it refused before.
    expect(onO1).toHaveLength(2);
    expect(onO1[0].where.AND).toContainEqual({ refundSettledMinor: 20000 });
    expect(onO1[0].data.refundSettledMinor).toEqual({ increment: 10000 });
    expect(onO1[1].where).toEqual({ id: "o1" });
    // The fold carries this append's movement, 10,000: the 20,000 that settled before the plan is on
    // the row's marker but has no event in this fixture's log, and the fold reads the log. `full` is
    // the marker's position rather than the movement, so the word is `refunded` - the order's whole
    // total has come back.
    expect(onO1[1].data.stateProjection).toEqual(
      expect.objectContaining({ moneyState: "refunded", refundedMinor: 10000 }),
    );
  });

  it("refuses a plan read taken before a settlement committed, which the transaction cannot close", async () => {
    // The plan's read happens before the transaction opens, so a settlement that commits in that
    // window is not something the transaction's own conflict machinery can see: the claim's read and
    // the write both sit inside it, and both would answer the newer figure. Only the pin, carrying the
    // figure the increment was computed from, refuses the write - and the re-plan then prices from the
    // row that moved.
    const { rows, writes } = orderRows([decisionRow({ refundSettledMinor: 20000 }), siblingRow()], {
      stalePlanMarker: { id: "o1", as: 0 },
    });

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    // 20,000 that settled before the plan plus the 10,000 this refund still had to add.
    expect(rows.o1.refundSettledMinor).toBe(30000);
    const onO1 = writes.filter((write) => write.where.id === "o1");
    // Same two entries as the case above, for the same reason: the attempt the pin refused wrote
    // nothing at all, and the marker write that landed on the re-plan is followed by the append's
    // projection. The window this case is about is closed by the pin, not by the log.
    expect(onO1).toHaveLength(2);
    expect(onO1[0].where.AND).toContainEqual({ refundSettledMinor: 20000 });
    expect(onO1[0].data.refundSettledMinor).toEqual({ increment: 10000 });
    expect(onO1[1].where).toEqual({ id: "o1" });
    // The fold carries this append's movement, 10,000: the 20,000 that settled before the plan is on
    // the row's marker but has no event in this fixture's log, and the fold reads the log. `full` is
    // the marker's position rather than the movement, so the word is `refunded` - the order's whole
    // total has come back.
    expect(onO1[1].data.stateProjection).toEqual(
      expect.objectContaining({ moneyState: "refunded", refundedMinor: 10000 }),
    );
  });

  it("records what moved, not the reservation it landed on", async () => {
    // The reservation is larger than the provider's refund: a case decided 500.00 on a
    // 500.00 order and the provider sent 300.00 of it. Recording the row's committed
    // figure here would claim 500.00 went back, which understates revenue by 200.00
    // and tells the case it is covered while the buyer is still short of 200.00.
    const { rows } = orderRows([
      decisionRow({ total: 500, refundedMinor: 50000, refundOwedMinor: 50000 }),
      siblingRow({ total: 500 }),
    ]);

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    expect(rows.o1.refundSettledMinor).toBe(30000);
    expect(priceOf(rows.o1, 50000)).toEqual({ kind: "owed", owedMinor: 20000 });
  });

  it("counts the whole refund as moved when the row already carried part of it, so the rest is not paid again", async () => {
    // A 300.00 order that already carries 150.00 of committed money, of which 50.00 has settled, and
    // the provider now refunds the whole 300.00. The plan raises the figure by the gap - 150.00 - and
    // taking that gap as the money that moved leaves the marker at 200.00 against the 300.00 that left
    // the payment. The hand payout is priced from the marker, so the 100.00 the marker never saw is
    // offered again: a second payment of real money, on the arm where the row already carried part of
    // the refund.
    const { rows } = orderRows([
      // Not a status a case owns, because this is the arm that moves the figure: the handler keeps
      // off rows another writer closes.
      decisionRow({
        refundedMinor: 15000,
        refundOwedMinor: 15000,
        refundStatus: null,
        refundSettledMinor: 5000,
        refundSettledBaseMinor: 0,
      }),
      siblingRow(),
    ]);

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    // The marker is the figure the hand payout is priced from, and this is the assertion that fails
    // on the old behaviour: it read 20000 there, because the write took the allocation's added
    // figure (15000) as the money that moved and raised 5000 by it.
    expect(rows.o1.refundSettledMinor).toBe(30000);
    // And the figure the event commits, which the same write carries.
    expect(rows.o1.refundedMinor).toBe(30000);
    // No price assertion here, deliberately. `caseHandRefundPrice` on the row this handler leaves
    // answers `unprovable` at both heads - the write stamps the settle at the moment it runs and
    // records no base, so it takes the no-base arm - and a fixture that recorded a base would be
    // asserting the pricing function's arms rather than this write. Measured on three shapes
    // (marker 0, marker 5000, base 0): all three read `unprovable` before and after the fix.
  });

  it("writes nothing when the same refund is delivered again", async () => {
    // A second event carrying the same refund list is the ordinary shape of a Stripe
    // retry, and the marker is a running total: counting the same money twice would
    // read as more settled than the decision, and the row would price at nothing.
    const { rows, writes } = orderRows([decisionRow(), siblingRow()]);
    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));
    expect(rows.o1.refundSettledMinor).toBe(30000);

    writes.length = 0;
    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]), "evt_2");

    expect(writes.filter((write) => write.where.id === "o1")).toHaveLength(0);
    expect(rows.o1.refundSettledMinor).toBe(30000);
    expect(priceOf(rows.o1, 30000)).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("records only the part of the list the marker does not already hold", async () => {
    // The refund list is the provider's whole total for the charge, not the money in
    // this event: with 100.00 of a 200.00 refund already counted on the row, what
    // arrived now is the other 100.00. Incrementing by the list's own figure would
    // count the first 100.00 twice and read as more settled than the decision.
    const { rows } = orderRows([
      decisionRow({ total: 500, refundedMinor: 50000, refundOwedMinor: 50000, refundSettledMinor: 10000 }),
      siblingRow({ total: 500 }),
    ]);

    await run(partialCharge(20000, [settledRefund("re_1", 20000, "o1")]));

    expect(rows.o1.refundSettledMinor).toBe(20000);
    expect(priceOf(rows.o1, 50000)).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("stops the marker at the order when the refund that names it is larger", async () => {
    // A 500.00 refund that names a 300.00 order: 300.00 of it landed here and the
    // other 200.00 spilled onto the sibling order, which the plan places separately.
    // The marker takes what this order could hold, not the refund's own amount, or
    // it would say more went back on a 300.00 order than the order was worth.
    const { rows } = orderRows([decisionRow(), siblingRow()]);

    await run(partialCharge(50000, [settledRefund("re_1", 50000, "o1")]));

    expect(rows.o1.refundSettledMinor).toBe(30000);
    expect(rows.o2.refundSettledMinor).toBe(20000);
    expect(priceOf(rows.o1, 30000)).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("never lowers a marker that a hand payout already raised", async () => {
    // 400.00 already went back by hand and the provider's list places 200.00. The
    // marker is ahead of the list, which is not this handler's to correct: taking it
    // down to the list's figure would re-open 200.00 of a decision that was paid.
    const { rows, writes } = orderRows([
      decisionRow({ total: 500, refundedMinor: 50000, refundOwedMinor: 50000, refundSettledMinor: 40000 }),
      siblingRow({ total: 500 }),
    ]);

    await run(partialCharge(20000, [settledRefund("re_1", 20000, "o1")]));

    expect(writes.filter((write) => write.where.id === "o1")).toHaveLength(0);
    expect(rows.o1.refundSettledMinor).toBe(40000);
    expect(priceOf(rows.o1, 50000)).toEqual({ kind: "owed", owedMinor: 10000 });
  });
  it("does not lower the committed figure or move the status when it adds nothing", async () => {
    // The row already records more than the order was worth: 400.00 committed against a
    // 300.00 order, which is what a second writer on the same row leaves behind. The
    // event adds no figure, and the promotion below it writes refundedMinor absolutely
    // to the order's total - so on this shape promoting would take the committed figure
    // DOWN from 400.00 to 300.00 and clear the commitment on a row whose figure this
    // write did not set. The gate is the only thing standing between the two.
    const { rows } = orderRows([
      decisionRow({
        refundedMinor: 40000,
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundStatus: "pending",
      }),
      siblingRow(),
    ]);

    await run(partialCharge(40000, [settledRefund("re_1", 40000, "o1")]));

    expect(rows.o1.refundedMinor).toBe(40000);
    expect(rows.o1.refundStatus).toBe("pending");
    expect(rows.o1.refundSettledMinor).toBe(40000);
  });

  it("says nothing to the seller when the money was already on the record", async () => {
    // The marker write is the only thing this event does: the figure already held the
    // money, so there is nothing here the seller did not already know. Telling them a
    // refund was recorded on a redelivery is how a dashboard fills with notices about
    // money that moved days ago - and the sentence it would fall back to, that nothing
    // says which order the money belonged to, is false for an event that knows exactly
    // which order it belongs to. The orders are not marked unattributed either: that
    // would put every case on them on hold over money that is already on the books.
    const { rows } = orderRows([decisionRow(), siblingRow()]);

    await run(partialCharge(30000, [settledRefund("re_1", 30000, "o1")]));

    expect(rows.o1.refundSettledMinor).toBe(30000);
    const messages = db.notifications.create.mock.calls.map((call: any[]) =>
      String(call[0]?.data?.message ?? "")
    );
    expect(messages).toEqual([]);
    expect(messages.some((message: string) => message.includes("Nothing says which order"))).toBe(false);
    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
  });

  it("holds the orders when the pool is only covered by a reservation", async () => {
    // The charge returned 300.00 with no order named, and o1 carries exactly that as a
    // case decision's reservation with nothing settled. The numbers add up and the money
    // is on nobody's marker, so it is an unattributed payment: the plan places nothing
    // and the orders are held, which is what stops a case on o1 deciding a refund of its
    // own over money the provider has already returned.
    const { rows } = orderRows([decisionRow(), siblingRow()]);

    await run(partialCharge(30000, [{ id: "re_1", amount: 30000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeInstanceOf(Date);
    expect(rows.o2.refundUnattributedAt).toBeInstanceOf(Date);
    // Nothing was priced onto the row on the strength of the reservation.
    expect(rows.o1.refundedMinor).toBe(30000);
    expect(rows.o1.refundSettledMinor).toBe(0);
  });

  it("leaves the same numbers unheld once the money on them settled", async () => {
    // The control: the identical record and the identical refund list, with the 300.00
    // on o1 having actually arrived. That is a replay of an event already recorded, so
    // there is nothing to hold and nothing to tell the seller.
    const { rows } = orderRows([decisionRow({ refundSettledMinor: 30000 }), siblingRow()]);

    await run(partialCharge(30000, [{ id: "re_1", amount: 30000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
  });

  it("settles both wallets without naming the pre-existing reservation as newly placed money", async () => {
    const { rows } = orderRows([decisionRow(), siblingRow()]);
    await run(partialCharge(50000, [settledRefund("re_1", 50000, "o1")]));

    expect(rows.o1.refundSettledMinor).toBe(30000);
    expect(mockSyncInTransaction.mock.calls.map((call: any[]) => call[0])).toEqual(["o1", "o2"]);
    const message = String(db.notifications.create.mock.calls[0]?.[0]?.data?.message ?? "");
    expect(message).toContain("recorded across order o2");
    expect(message).not.toContain("o1");
  });

  it("does not write either order or either wallet again on replay", async () => {
    const { rows, writes } = orderRows([decisionRow(), siblingRow()]);
    await run(partialCharge(50000, [settledRefund("re_1", 50000, "o1")]));
    expect(mockSyncInTransaction.mock.calls.map((call: any[]) => [call[0], call[2]?.refundEventId])).toEqual([
      ["o1", "re_1"],
      ["o2", "re_1"],
    ]);

    mockSyncInTransaction.mockClear();
    writes.length = 0;
    await run(partialCharge(50000, [settledRefund("re_1", 50000, "o1")]), "evt_2");

    expect(writes).toHaveLength(0);
    expect(rows.o1.refundSettledMinor).toBe(30000);
    expect(rows.o2.refundSettledMinor).toBe(20000);
    expect(mockSyncInTransaction).not.toHaveBeenCalled();
    expect(mockSyncQuietly).not.toHaveBeenCalled();
  });
  it("cannot write a reversal against an order that was never credited", async () => {
    // The replay syncs the order that was already carrying the money, so this is the guard
    // that has to hold there. A reversal is the difference between what the order's credit
    // says and what the order is worth now, so an order with no credit row has nothing to
    // take back. Without that floor the writer plans a debit of -450.00 on a 450.00 earning,
    // which is a credit: the shop's ledger would read money that never existed, and the
    // balance built from those rows would move with it.
    //
    // This runs the real writer rather than the mocked one the other cases use, because the
    // guard lives in the module the webhook calls and nothing else in this spec reaches it.
    orderRows([
      decisionRow({
        shopId: "shop-1",
        paymentMethod: "card",
        platformFeeMinor: 0,
        platformFeeRecordedAt: new Date("2026-12-08T09:00:00Z"),
        fundsHeldBy: "platform",
        deliveryStatus: "Processing",
        total: 500,
        // 50.00 of a 500.00 order committed and nothing settled, so the settled view the
        // writer takes prices the order at 450.00 kept - the earning the reversal is measured
        // against. The ledger holds no row for it, which is the whole point: the credit this
        // order should have had was never written.
        refundedMinor: 5000,
        refundSettledMinor: 0,
      }),
    ]);
    const ledger = (globalThis as any).__webhookLedger;

    const real = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
    const result = await real.syncSellerLedgerForOrder("o1", {
      refundEventId: "re_1",
      refundSettled: true,
    });

    expect(result.written).toEqual([]);
    expect(ledger.rows).toEqual([]);
    expect(await real.readShopLedger("shop-1")).toEqual([]);
    expect(await real.heldMinorForShop("shop-1")).toBe(0);
  });
});

describe("a row that carries the record but not the marker", () => {
  it("does not hold a payment whose markerless row says the refund settled", async () => {
    // The row was written before `refundSettledMinor` existed: it records 200.00
    // refunded, its status says the refund settled, and the marker column is null
    // because there was no column to write. The charge reports the same 200.00 with
    // no order named, which is a replay of money this row already holds and already
    // settled. Reading the null marker as zero settled says the opposite of what the
    // status says, so the pool looked covered only by a reservation and the payment
    // was held - a false 409 on every case on it, and a person told to check a
    // payment that is in order.
    const legacy = decisionRow({
      refundedMinor: 20000,
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      refundOwedMinor: null,
      refundStatus: "refunded",
    });
    const { rows } = orderRows([legacy, siblingRow({ total: 100 })]);

    await run(partialCharge(20000, [{ id: "re_1", amount: 20000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
    // The rule reads the row; it does not invent the column it is missing.
    expect(rows.o1.refundSettledMinor).toBeNull();
    expect(rows.o1.refundedMinor).toBe(20000);
    expect(rows.o1.refundStatus).toBe("refunded");
  });

  it("does not hold a payment whose record is ahead of the charge once that money settled", async () => {
    // A decision reserved 200.00 on a 300.00 order and 50.00 of it has since arrived.
    // The charge reports 50.00 with no order named, which is that money arriving again
    // as an event: it is already recorded and already settled, so there is nothing to
    // place and nothing to hold. Requiring the two totals to be equal held it anyway,
    // because the record is ahead of the charge - which is the opposite of a gap.
    const { rows } = orderRows([
      decisionRow({ refundedMinor: 20000, refundSettledMinor: 5000, refundOwedMinor: 20000 }),
      siblingRow({ total: 100 }),
    ]);

    await run(partialCharge(5000, [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
    expect(rows.o1.refundSettledMinor).toBe(5000);
    expect(rows.o1.refundedMinor).toBe(20000);
  });

  it("accounts for the pool from settled record money the row has no marker for", async () => {
    // o1 was written before the settled column existed: it records 200.00 and its status
    // says the refund settled, with no marker. o2 records nothing. The charge says 250.00
    // moved with no order named, so 200.00 of it is the money o1 already holds and 50.00
    // is new.
    //
    // Read from the raw column, o1's settled 200.00 counts as nothing, the pool looks
    // covered by nothing, and both orders are stamped unattributed - the false hold this
    // change exists to remove. Read through settledMinorOf, the pool is covered by the
    // 200.00 that settled and the remaining 50.00 is placed onto the orders, so every unit
    // of the charge is either placed or covered.
    //
    // The last assertion is why the suppressed mark is the right answer rather than a hole:
    // after the write the record equals the charge exactly. A mark would say money moved
    // that no order accounts for, and nothing is left unaccounted for.
    const { rows } = orderRows([
      decisionRow({
        total: 500,
        refundedMinor: 20000,
        refundSettledMinor: null,
        refundSettledBaseMinor: null,
        refundOwedMinor: null,
        refundStatus: "refunded",
      }),
      siblingRow({ total: 200 }),
    ]);

    await run(partialCharge(25000, [{ id: "re_1", amount: 25000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
    // The 50.00 the charge has over the record is placed onto the orders, on top of the
    // 200.00 already there, so the two rows together record exactly what the charge says
    // moved. The split between them is the planner's own (refund-allocation.ts), not this
    // case's subject.
    expect(Number(rows.o1.refundedMinor) + Number(rows.o2.refundedMinor)).toBe(25000);
  });

  it("still holds when the settled record does not reach the money it could not place", async () => {
    // The control for the case above, and the reason settled money cannot blanket-suppress
    // the hold: o1 records its whole total and settled it, so no order has room, and the
    // charge says 250.00 moved with no order named. 200.00 of that is the money o1 holds;
    // the other 50.00 fits nowhere and no settled figure reaches it, so the payment is held.
    // 400.00 moved with no order named, both orders already record their own totals, and
    // only 200.00 of that record settled: the other 200.00 is a decision's reservation. The
    // settled figure reaches half the pool, so the other half is money no order accounts
    // for and the payment is held.
    const { rows } = orderRows([
      decisionRow({
        total: 200,
        refundedMinor: 20000,
        refundSettledMinor: null,
        refundSettledBaseMinor: null,
        refundOwedMinor: null,
        refundStatus: "refunded",
      }),
      decisionRow({ id: "o2", total: 400, refundedMinor: 20000, refundSettledMinor: 0, refundOwedMinor: 20000 }),
    ]);

    await run(partialCharge(40000, [{ id: "re_1", amount: 40000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeInstanceOf(Date);
    expect(rows.o2.refundUnattributedAt).toBeInstanceOf(Date);
    expect(rows.o1.refundedMinor).toBe(20000);
    expect(rows.o2.refundedMinor).toBe(20000);
  });

  it("does not hold a record ahead of the charge when its settled money has no marker", async () => {
    // The shape that separates the two halves of the fix, and the only one that does. o1 was
    // written before the settled column existed: it records 200.00 and its status says the
    // refund settled, with no marker. The charge reports 50.00 with no order named, which is
    // money already inside that record.
    //
    // The plan cannot answer this one: a record ahead of the charge covers no pool at all
    // (refund-allocation.ts:283-288 answers 0 when the record exceeds the charge, because the
    // excess explains nothing), so unallocatedMinor stands at 50.00 whatever the settled figure
    // is. What decides it is the settled total the handler sums, read through settledMinorOf:
    // 200.00 of the record has moved, which is more than the 50.00 the charge reports, so the
    // charge is a replay. Read from the raw column that total is 0 and both orders are held.
    const { rows } = orderRows([
      decisionRow({
        total: 300,
        refundedMinor: 20000,
        refundSettledMinor: null,
        refundSettledBaseMinor: null,
        refundOwedMinor: null,
        refundStatus: "refunded",
      }),
      siblingRow({ total: 100 }),
    ]);

    await run(partialCharge(5000, [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeUndefined();
    expect(rows.o2.refundUnattributedAt).toBeUndefined();
    // The rule reads the row; it does not invent the column it is missing, and nothing was
    // placed, so no marker is written either.
    expect(rows.o1.refundSettledMinor).toBeNull();
    expect(rows.o1.refundedMinor).toBe(20000);
  });

  it("still holds a payment whose record is ahead of the charge but unsettled", async () => {
    // The control for the case above, and the reason the rule is "settled up to the
    // charge" rather than "record ahead": the identical row with none of the money
    // arrived. The charge's 50.00 is inside the record as a reservation, and a case on
    // that order must not decide a payout over money the provider already returned.
    const { rows } = orderRows([
      decisionRow({ refundedMinor: 20000, refundSettledMinor: 0, refundOwedMinor: 20000 }),
      siblingRow({ total: 100 }),
    ]);

    await run(partialCharge(5000, [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }]));

    expect(rows.o1.refundUnattributedAt).toBeInstanceOf(Date);
    expect(rows.o2.refundUnattributedAt).toBeInstanceOf(Date);
    expect(rows.o1.refundedMinor).toBe(20000);
    expect(rows.o1.refundSettledMinor).toBe(0);
  });
});
