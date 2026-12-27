// The stuck case, end to end, in one test.
//
// Three cases elsewhere cover the three steps of this sequence separately - the
// decision that leaves the order manual_pending, the webhook's write over a row a
// case owns, and the settle that finds the provider already paid - and each starts
// from the state the previous one is supposed to leave behind. The seam between
// them is assumed rather than exercised: a change to what one step leaves would
// break the next one in production and nothing here would notice, because no test
// begins at the start and ends at the end.
//
// This one does. One store, one order, one case: decide the case by hand, let the
// provider's refund event arrive, settle the case, then assert what the buyer is
// left with and that the ledger has exactly the rows it should. It does not
// replace those three tests - they are worth having for their own steps - it closes
// the join.

jest.mock("stripe", () => class StripeMock {}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn(), hset: jest.fn(), hgetall: jest.fn(), hdel: jest.fn() },
}));

// The store the three steps share. It is deliberately small: it implements the
// operations these paths use and throws on anything else, so a path that grows a
// new query fails loudly here instead of quietly reading undefined.
jest.mock("@packages/libs/prisma", () => {
  type Row = Record<string, any>;
  const store: Record<string, Row[]> = {
    orders: [],
    order_cases: [],
    // Row 804: a refunding decision names the order lines it gives back.
    order_items: [],
    case_events: [],
    // The decision appends `refund_committed` in its own transaction, so this store has to hold
    // the log it writes - not only the models the sequence happened to touch before.
    order_events: [],
    ledger_entries: [],
    notifications: [],
    users: [],
    shops: [],
  };

  // A date is a value, not a clause, and it is one on either side of the comparison: the reopen's
  // guard matches the stamp it read, so a stored instant and a `where` instant that name the same
  // moment are the same value whatever type each of them arrived as. Comparing by time only when
  // both sides happened to be Date objects makes a stored date string against a Date in the where
  // clause answer "no match", and a guarded write reading `count !== 1` from that reports a lost
  // race that never happened. This is the same pair `case-reopen-refund-capacity.spec.ts` uses.
  const instant = (value: unknown): number => {
    if (value instanceof Date) return value.getTime();
    if (typeof value === "string" && value.trim() !== "") return Date.parse(value);
    return Number.NaN;
  };
  const sameValue = (stored: unknown, want: unknown): boolean => {
    if (stored instanceof Date || want instanceof Date) {
      const a = instant(stored);
      const b = instant(want);
      return Number.isFinite(a) && Number.isFinite(b) && a === b;
    }
    return stored === want;
  };

  const eq = (row: Row, key: string, want: any): boolean => {
    // A Date is a value, not a clause: the reopen's guard matches the stamp it read,
    // and the store has to compare it by time rather than treat it as an operator map.
    if (want instanceof Date || row[key] instanceof Date) {
      return sameValue(row[key], want);
    }
    if (want && typeof want === "object" && !Array.isArray(want)) {
      if ("in" in want) return (want.in as any[]).includes(row[key]);
      if ("notIn" in want) return !(want.notIn as any[]).includes(row[key]);
      if ("isSet" in want) return want.isSet ? row[key] !== undefined && row[key] !== null : row[key] === undefined || row[key] === null;
      if ("not" in want) return row[key] !== want.not;
      if ("equals" in want) return row[key] === want.equals;
      throw new Error(`stuck-case store: unsupported operator ${Object.keys(want).join(",")} on ${key}`);
    }
    return row[key] === want;
  };

  const matches = (where: Row, row: Row): boolean => {
    for (const [key, want] of Object.entries(where ?? {})) {
      if (key === "AND") {
        if (!(want as Row[]).every((w) => matches(w, row))) return false;
        continue;
      }
      if (key === "OR") {
        if (!(want as Row[]).some((w) => matches(w, row))) return false;
        continue;
      }
      if (key === "NOT") {
        if (matches(want as Row, row)) return false;
        continue;
      }
      if (!eq(row, key, want)) return false;
    }
    return true;
  };

  const apply = (row: Row, data: Row) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && !Array.isArray(value) && "increment" in (value as Row)) {
        row[key] = Number(row[key] ?? 0) + Number((value as Row).increment);
      } else if (value && typeof value === "object" && !Array.isArray(value) && "decrement" in (value as Row)) {
        row[key] = Number(row[key] ?? 0) - Number((value as Row).decrement);
      } else {
        row[key] = value;
      }
    }
  };

  // Only a key whose value is `true` is honoured, so a nested select -
  // `select: { shop: { select: { sellerId: true } } }` - comes back undefined and
  // a path reading `order.shop.sellerId` would take another branch silently.
  // Nothing here hits it because the seed embeds shop on the order.
  const pick = (row: Row | undefined, select?: Row) => {
    if (!row) return null;
    if (!select) return { ...row };
    const out: Row = {};
    for (const [key, wanted] of Object.entries(select)) {
      if (wanted === true) out[key] = row[key];
    }
    return out;
  };

  // Counts the ids this store mints for rows it creates, the way the database would.
  let minted = 0;

  const collection = (name: string) => ({
    findUnique: async ({ where, select }: Row = {}) => pick(store[name].find((row) => matches(where, row)), select),
    findFirst: async ({ where, select }: Row = {}) => pick(store[name].find((row) => matches(where, row)), select),
    findMany: async ({ where, select }: Row = {}) => store[name].filter((row) => matches(where ?? {}, row)).map((row) => pick(row, select)),
    // The database mints `_id` on insert and every reader here takes a row's id from it, so a
    // created row without one is a row the database could never return: the log reader's parser
    // refuses a `$oid` that decodes to nothing, which is the right answer to an id it cannot
    // decode. The seed carries ids because it was written by hand; the writer's rows do not.
    create: async ({ data }: Row) => {
      const row = { ...data, id: (data as Row).id ?? `${name}-row-${++minted}` };
      store[name].push(row);
      return { ...row };
    },
    update: async ({ where, data }: Row) => {
      const row = store[name].find((candidate) => matches(where, candidate));
      if (!row) throw new Error(`stuck-case store: ${name}.update matched nothing`);
      apply(row, data);
      return { ...row };
    },
    // The decision counts the order's holding cases inside its own transaction
    // before it releases anything, so this store has to answer a count as the rows
    // stand. The seeded order carries no recorded fee, so the release that follows
    // is refused as an unknown earning and writes nothing: the case stays about the
    // sequence, not about the release.
    count: async ({ where }: Row = {}) => store[name].filter((row) => matches(where ?? {}, row)).length,
    // The holding-cases reader asks for the order id in the database's own types, so this
    // store answers that pipeline rather than a count: the match compares the id as a string,
    // which is the whole reason the reader exists, and the reply is encoded the way the
    // database encodes it so the reader's parser runs on it.
    aggregateRaw: async ({ pipeline }: Row = {}) => {
      const match = ((pipeline ?? [])[0] as Row)?.$match ?? {};
      const wanted = ((match.orderId as Row)?.$in ?? []).map((value: any) =>
        value && typeof value === "object" ? String(value.$oid) : String(value)
      );
      return store[name]
        .filter((row: Row) => wanted.includes(String(row.orderId)))
        .map((row: Row) => ({ ...row, _id: { $oid: row.id } }));
    },

    updateMany: async ({ where, data }: Row) => {
      const hit = store[name].filter((row) => matches(where, row));
      hit.forEach((row) => apply(row, data));
      return { count: hit.length };
    },
  });

  const prisma: any = {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    // No payment in this sequence carries a drift: the hold's read answers null, and the writer's
    // upsert is never reached here. Declared so the route reaches the code it is about.
    payment_drifts: { findUnique: async () => null, findMany: async () => [], upsert: async () => ({}) },
    orders: collection("orders"),
    order_cases: collection("order_cases"),
    order_items: collection("order_items"),
    case_events: collection("case_events"),
    // The decision appends `refund_committed` in the transaction that clears the case mark.
    order_events: collection("order_events"),
    ledger_entries: collection("ledger_entries"),
    notifications: collection("notifications"),
    users: collection("users"),
    shops: collection("shops"),
    withdrawal_requests: collection("withdrawal_requests"),
    // No rollback: this test drives the sequence that succeeds. The rollback arm is
    // covered by case-decision.spec.ts, against a double that only keeps what the
    // callback resolved with.
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(prisma))),
    // The writer moves an order's version with one raw `findAndModify` and takes the number it
    // landed on from the reply, because Prisma's `{ increment: 1 }` cannot give a row that has no
    // version a number. This answers against the store's own order row rather than a canned number,
    // so the seq the log is written under is the version the row actually holds.
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.findAndModify === "orders") {
        const wanted = command?.query?._id?.$oid;
        const row = store.orders.find((candidate) => String(candidate.id) === String(wanted));
        if (!row) throw new Error(`stuck-case store: findAndModify matched no order ${String(wanted)}`);
        row.stateVersion = Number(row.stateVersion ?? 0) + 1;
        return { value: { stateVersion: row.stateVersion }, ok: 1 };
      }
      if (command?.updates) return { n: 1, nModified: 1, ok: 1 };
      return { cursor: { firstBatch: [] }, ok: 1 };
    }),
  };
  prisma.__store = store;
  return { __esModule: true, default: prisma };
});

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

// The settle route reads the provider before it records a hand payout. This fixture's order is a
// card order carrying a payment intent, so the read runs; it answers "no refund" here, which is the
// ordinary path these cases are about.
const mockRefundAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundAtProvider: (...args: any[]) => mockRefundAtProvider(...args),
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
import { resolveProvider } from "../../apps/order-service/src/utils/payment-provider";
import { decideCase, settleManualRefund } from "../../apps/order-service/src/utils/case-decision";
import { reopenCase } from "../../apps/order-service/src/controllers/order/cases";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

const store = (prisma as any).__store;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;
const charges = (stripe as any).charges;
const refundsApi = (stripe as any).refunds;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  mockRefundAtProvider.mockResolvedValue({ state: "none", refundIds: [] });
  jest.clearAllMocks();
  for (const name of Object.keys(store)) store[name].length = 0;

  // One order, paid, with the case a buyer opened on it.
  store.orders.push({
    id: "order-1",
    // The number the buyer's refund notice names this order by. A row without one prints the
    // six-character fragment instead, which is the fallback the screens keep for a database
    // before the backfill - not what a seeded row should be asserting against.
    orderNumber: "ORD-1042",
    userId: "buyer-1",
    total: 500,
    status: "Paid",
    isDeleted: false,
    paymentMethod: "card",
    paymentIntentId: "pi_1",
    refundStatus: null,
    refundedMinor: null,
    refundOwedMinor: null, refundSettledBaseMinor: null,
    refundNote: null,
    openCaseId: "case-1",
    fundsFrozenAt: new Date("2026-12-01T00:00:00Z"),
    shop: { sellerId: "seller-1" },
  });
  store.order_cases.push({
    id: "case-1",
    orderId: "order-1",
    userId: "buyer-1",
    status: "awaiting_seller",
    decidedAt: null,
    decisionAmountMinor: null,
    refundStatus: null,
    autoDecidedAt: null,
  });
  store.order_items.push({
    id: "line-1",
    orderId: "order-1",
    productId: "product-1",
    quantity: 1,
    price: 500,
  });
  store.users.push({ id: "admin-1", email: "admin@example.com", role: "admin" });
  store.shops.push({ id: "shop-1", sellerId: "seller-1" });

  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  cache.del.mockResolvedValue(1);
  cache.eval.mockResolvedValue(1);

  // The provider hands this refund to a person: a cash refund, which is the state
  // the webhook used to write over.
  (resolveProvider as jest.Mock).mockReturnValue({
    ok: true,
    // The real cod provider states `no-provider` (payment-provider.ts:119): the cash fact, in the
    // vocabulary the hand-payout reader uses. A cod stub without it was an absence, and an absence is
    // now refused rather than read as cash.
    provider: {
      name: "cod",
      refund: async () => ({
        provider: "cod",
        manual: true,
        manualReason: "no-provider" as const,
        message: "by hand",
      }),
    },
  });
});

describe("a case the provider paid while a person was working it", () => {
  it("goes from the decision to the settle without a hand-placed state in between", async () => {
    // 1. The decision. The provider has no refund to make, so the case records a
    // hand refund and the order carries the amount a person has to send.
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true });

    const caseAfterDecision = store.order_cases.find((row: any) => row.id === "case-1");
    expect(caseAfterDecision.refundStatus).toBe("manual_pending");
    const orderAfterDecision = store.orders.find((row: any) => row.id === "order-1");
    expect(orderAfterDecision.refundStatus).toBe("manual_pending");
    expect(orderAfterDecision.refundOwedMinor).toBe(500_00);
    expect(orderAfterDecision.refundedMinor).toBe(500_00);

    // 2. The provider's own refund event arrives, for the same charge. This is the
    // write that used to match the case's row and rewrite it, and the case then
    // could never be settled.
    webhooks.constructEvent.mockReturnValue({
      id: "evt_r1",
      type: "charge.refunded",
      data: { object: { id: "ch_1", payment_intent: "pi_1", amount_refunded: 50000, currency: "egp" } },
    });
    charges.retrieve.mockResolvedValue({
      id: "ch_1",
      refunds: { data: [{ id: "re_1", status: "succeeded", amount: 50000 }], has_more: false },
    });
    refundsApi.list.mockResolvedValue({ data: [], has_more: false });
    const res = makeRes();
    await createOrder({ headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any, res, jest.fn());

    const orderAfterEvent = store.orders.find((row: any) => row.id === "order-1");
    // The webhook records the money and leaves the claim alone. The row still reads
    // `manual_pending` - the case owns that state, and rewriting it from a webhook that
    // never read the case is what left this case unsettleable - so the reservation and
    // the note that belong to the hand refund are still there for the person working it.
    expect(orderAfterEvent.refundStatus).toBe("manual_pending");
    expect(orderAfterEvent.refundedMinor).toBe(500_00);
    expect(orderAfterEvent.refundOwedMinor).toBe(500_00);
    expect(orderAfterEvent.refundNote).toEqual(expect.any(String));
    // What the webhook did write is the money: the marker counts it, and the log entry says
    // the provider's refund reached this order's total. That pair is the whole evidence the
    // settle below has, and without it the case had nothing to close on.
    expect(orderAfterEvent.refundSettledMinor).toBe(500_00);
    const settledOnTheLog = store.order_events.filter((row: any) => row.kind === "refund_settled");
    expect(settledOnTheLog).toHaveLength(1);
    expect(settledOnTheLog[0].data).toMatchObject({ amountMinor: 500_00, full: true });

    // 3. The person working the case clicks settle, knowing nothing of the event.
    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });
    expect(settled).toMatchObject({ ok: true });

    const caseAfterSettle = store.order_cases.find((row: any) => row.id === "case-1");
    expect(caseAfterSettle.refundStatus).toBe("manual_settled");
    // The settle is the write that ends the manual state, and it ends all of it: the marker,
    // the reservation and the note go with the case's close, in the same transaction.
    const orderAfterSettle = store.orders.find((row: any) => row.id === "order-1");
    expect(orderAfterSettle.refundStatus).toBe("refunded");
    expect(orderAfterSettle.refundOwedMinor).toBeNull();
    expect(orderAfterSettle.refundNote).toBeNull();
    expect(orderAfterSettle.refundNotifiedAt).toBeNull();
    expect(caseAfterSettle.refundReference).toMatch(/paid by the payment provider, not by hand/);
    expect(store.case_events.some((row: any) => row.kind === "refund_settled")).toBe(true);

    // Exactly the rows it should have: no hand payout, because nothing was paid by
    // hand. A ledger row here is money out of the books for a refund the provider
    // already made.
    expect(store.ledger_entries).toHaveLength(0);

    // What the buyer is left with: told once that the money is back, by the write
    // that settled it - and the manual promise they had before that is not the last
    // thing they heard. The case route's provider-settled arm adds no notice of its
    // own, which is right: the buyer already has one, and a second would say the
    // same thing again under a different title.
    const buyerNotices = store.notifications.filter((row: any) => row.receiverId === "buyer-1");
    expect(buyerNotices.map((row: any) => row.title)).toEqual([
      "We still owe you this refund",
      "Your payment was refunded",
    ]);
    expect(buyerNotices[1].message).toMatch(/We refunded 500\.00 EGP for order ORD-1042/);
    // The admins hear twice, about two different facts: the decision left this refund
    // for a person to pay, which is the notice that makes the queue visible at all, and
    // the provider's own event then recorded the payment. Neither repeats the other.
    // Two is correct here, not a duplicate to collapse: one notice asks for a payout
    // that has not happened, the other says the provider made it, and a person reading
    // only the first would pay a refund the provider already sent. Each is asserted by
    // its title below, so a merge of the two changes this expectation rather than
    // passing quietly.
    const adminNotices = store.notifications.filter((row: any) => row.receiverId === "admin-1");
    // Both titles are real, not placeholders. The second is the headline the charge.refunded
    // handler builds for a payment that settled in full (orders.ts:2218-2222, which picks
    // between "Refund recorded", "Refund not settled yet" and "Partial refund on a payment"
    // by how much of the payment moved); this fixture refunds all 500.00 EGP of one order,
    // so it is the full-settlement headline. A placeholder here would let a retitle, or the
    // same title twice, pass quietly, and this case exists to catch exactly that.
    expect(adminNotices.map((row: any) => row.title)).toEqual([
      "Cancelled order refund needs manual settling",
      "Refund recorded",
    ]);
  });

  // The other side of the same read. A provider refund that covers part of the order is not a
  // reason to close: a remainder is still owed, and a case closed on a part payment tells the
  // buyer the money is back and takes the row off the queue while it is still owed. The settle
  // refuses for the ordinary reason - no reference, because a person has to pay the rest - and
  // the case stays exactly where the decision left it.
  it("does not close on a provider refund that covered part of the order", async () => {
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true });

    // The provider's part payment, recorded on the log the way the webhook records one: it
    // moved 200.00 of the order's 500.00, so it is not the money this case is waiting on.
    store.order_events.push({
      id: "event-partial",
      orderId: "order-1",
      kind: "refund_settled",
      actorType: "system",
      at: new Date("2026-12-02T00:00:00Z"),
      data: { amountMinor: 200_00, full: false, caseId: null, refundKey: "re_partial" },
    });

    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1" });
    expect(settled).toMatchObject({ ok: false });

    const caseAfterSettle = store.order_cases.find((row: any) => row.id === "case-1");
    expect(caseAfterSettle.refundStatus).toBe("manual_pending");
    const orderAfterSettle = store.orders.find((row: any) => row.id === "order-1");
    expect(orderAfterSettle.refundStatus).toBe("manual_pending");
    expect(orderAfterSettle.refundOwedMinor).toBe(500_00);
    // Nothing was paid by hand and nothing was closed on the part payment: the ledger has no
    // row and the case has no settle event.
    expect(store.ledger_entries).toHaveLength(0);
    expect(store.case_events.some((row: any) => row.kind === "refund_settled")).toBe(false);
  });
});

// The notice is per entry into "manual_pending", not per order. The claim that makes
// it fire once is a conditional update on refundNotifiedAt, and these cases are about
// its two directions: a stamp already set stops the send, and a reopen that clears the
// stamp lets the next hand refund be announced.
describe("the hand-refund notice is armed once per hand refund", () => {
  it("sends nothing when the row is already stamped, without a mock saying so", async () => {
    // The stamp is already on the row when the decision runs: the state a second entry
    // into manual_pending leaves behind if nothing cleared it. The claim is the real
    // conditional update against this store, so dropping its unset clause makes this
    // case send a notice and fail.
    store.orders.find((row: any) => row.id === "order-1").refundNotifiedAt = new Date("2026-12-01T09:00:00Z");

    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    // The refund is still recorded and still owed; only the notice is withheld.
    expect(store.notifications.filter((row: any) => row.receiverId === "admin-1")).toHaveLength(0);
    expect(store.orders.find((row: any) => row.id === "order-1").refundOwedMinor).toBe(500_00);
  });
});

describe("the notice stamp is cleared by the lost-chargeback arm too", () => {
  it("clears the stamp when the bank's loss closes the hand refund (case-decision lost-chargeback arm)", async () => {
    // The order is already in manual_pending with the notice stamp on it: the state a
    // hand refund leaves behind. The case decided here is the one the bank's loss ends.
    //
    // Why the stamp is seeded rather than produced by a first decision: this arm is
    // reachable only when the order's manual_pending came from somewhere other than a
    // case decision, which is the webhook's unattributed refund. A second case on the
    // order is refused with 409 reservation_not_attributable ("this order has more than
    // one case open, so the amount it records as refunded cannot be attributed to this
    // one"), and a second refunding decision on the same case answers alreadyDecided.
    // The obvious two-line fixture, where the first decision takes line A and the second
    // names line B, does not reach this arm at all.
    store.orders[0].refundStatus = "manual_pending";
    store.orders[0].refundNotifiedAt = new Date("2026-12-01T00:00:00Z");
    store.orders[0].refundOwedMinor = 500_00;
    store.orders[0].refundedMinor = null;
    store.orders[0].chargebackLostAt = new Date("2026-12-02T00:00:00Z");
    store.orders[0].chargebackLostMinor = 500_00;

    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    console.log("LC " + JSON.stringify(decided) + " stamp=" + JSON.stringify(store.orders[0].refundNotifiedAt) + " status=" + JSON.stringify(store.orders[0].refundStatus));
    expect(decided).toMatchObject({ ok: true });
    expect(store.orders[0].refundNotifiedAt).toBeNull();
    expect(store.orders[0].refundNotifiedAt).toBeNull();
  });
});

describe("the notice stamp belongs to one entry into manual_pending", () => {
  it("clears the stamp when a reopen takes the order back out of the queue", async () => {
    // First hand refund: the admins are told once, and the order carries the stamp.
    const first = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(first).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    expect(store.notifications.filter((row: any) => row.receiverId === "admin-1").length).toBe(1);
    expect(store.orders.find((row: any) => row.id === "order-1").refundNotifiedAt).toBeInstanceOf(Date);

    // The case is reopened on new facts. That takes the order back out of the queue,
    // and the stamp has to leave with it: it was the record of one entry, and this
    // entry is over. Left behind, it would tell the claim that the admins already
    // know about a hand refund nobody has been told about.
    const reopened = await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, {
      status: () => ({ json: () => {} }),
    } as any, jest.fn());
    expect(reopened).not.toBe(false);
    const orderAfterReopen = store.orders.find((row: any) => row.id === "order-1");
    expect(orderAfterReopen.refundNotifiedAt).toBeNull();
    // Cleared ahead of the status it was cleared for: the order is out of the queue,
    // so nothing can read the null stamp as "still waiting, already told".
    expect(orderAfterReopen.refundStatus).toBeNull();
    expect(orderAfterReopen.refundOwedMinor).toBeNull();
  });

  it("clears the stamp when the settle arm takes the order out of the queue", async () => {
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    expect(store.orders.find((row: any) => row.id === "order-1").refundNotifiedAt).toBeInstanceOf(Date);

    // The admin pays it out by hand and settles the case. The entry into the queue is
    // over, so the stamp goes with it in the same transaction that moves the status -
    // otherwise the order's next hand refund finds a stamp nobody wrote for it.
    const settled = await settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });
    expect(settled).toMatchObject({ ok: true });
    const orderAfterSettle = store.orders.find((row: any) => row.id === "order-1");
    expect(orderAfterSettle.refundStatus).not.toBe("manual_pending");
    expect(orderAfterSettle.refundNotifiedAt).toBeNull();
  });
});
