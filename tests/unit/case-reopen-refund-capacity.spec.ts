// Row 1440: a reopened case can refund the order again.
//
// A decision records the lines it gives back as an allocation on the order (row 804),
// and the next decision on that order is capped by what earlier decisions already
// took from each line. A reopen takes the reservation the decision put on the ORDER
// back off, because the money never moved - but the allocation stayed behind, so the
// abandoned round kept counting as money taken and every later refund on that order
// was capped at zero. The case could be reopened and could never refund again.
//
// One row store, one order, two lines: the assertions are about what the next decision
// is allowed to do to those lines, which is a behaviour of the store's rows, not a
// shape of a mock call.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });

// The res a reopen answers through, recording what it said.
//
// `reopenCase` reports a refusal with `sendApiError` - `res.status(code).json(...)` - and not with
// `next`. The double this replaced was `{ status: () => ({ json: () => {} }) }`, which swallows that
// channel, so a refused reopen looked exactly like a successful one: the reservation stayed on the
// order and the failure surfaced two assertions later as `ok: false` on the next decision, which
// reads as a decision bug rather than a reopen one. Recording the answer is what makes the reopen
// name itself, with its code, where it happened. All three reopens in this file read this, not only
// the one CI happened to fail on.
const reopenRes = () => {
  const answers: Array<{ status: number; body: any }> = [];
  const res: any = {
    answers,
    status: (code: number) => ({ json: (body: any) => { answers.push({ status: code, body }); } }),
  };
  return res;
};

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
    // The buyer's one request to look at a decided case again, and the admin's answer to it.
    case_reopen_requests: [],
    // A refunding decision now appends `refund_committed` in the same transaction that clears the
    // case mark: the fold has read that kind since it was written and nothing wrote it, so the
    // money window a refund sits in reached no money axis at all. The store models the log.
    order_events: [],
    ledger_entries: [],
    notifications: [],
    users: [],
    shops: [],
  };

  // A date is a value, not a clause, and it is one on either side of the comparison: the reopen's
  // guard matches the stamp it read, so a stored instant and a `where` instant that name the same
  // moment are the same value whatever type each of them arrived as. Comparing by time only when
  // BOTH sides happened to be Date objects made a stored date string against a Date in the where
  // clause answer "no match", and a guarded write reading `count !== 1` from that reports a lost
  // race that never happened - which is how this double turned a correct decision into `ok: false`
  // under a suite that was green everywhere else.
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
    return sameValue(row[key], want);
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

  // `orderBy` is honoured on one numeric key, because the log's writers ask for the highest seq and
  // the fold asks for the whole chain in order. Ignoring it answered "the first row" to both, which
  // made a writer believe the log ran ahead of the order's version and take a different number - a
  // double that answers the wrong row is worse than one that throws.
  const ordered = (rows: Row[], orderBy?: Row): Row[] => {
    const entries = Object.entries(orderBy ?? {});
    if (entries.length === 0) return rows;
    const [key, dir] = entries[0];
    return [...rows].sort((a, b) => (Number(a[key] ?? 0) - Number(b[key] ?? 0)) * (dir === "desc" ? -1 : 1));
  };

  // Counts the ids this store mints for rows it creates, the way the database would.
  let minted = 0;

  const collection = (name: string) => ({
    findUnique: async ({ where, select }: Row = {}) => pick(store[name].find((row) => matches(where, row)), select),
    findFirst: async ({ where, select, orderBy }: Row = {}) =>
      pick(ordered(store[name].filter((row) => matches(where ?? {}, row)), orderBy)[0], select),
    findMany: async ({ where, select, orderBy }: Row = {}) =>
      ordered(store[name].filter((row) => matches(where ?? {}, row)), orderBy).map((row) => pick(row, select)),
    // The database mints `_id` on insert and every reader in this service takes a row's id from
    // it, so a created row without one is not a row the database could ever return. The seed
    // carries ids because it was written by hand; the events the decision appends do not, and
    // leaving them id-less made the log unreadable the second time it was read - the reader's
    // parser refuses a `$oid` that decodes to nothing, which is the right answer to an id it
    // cannot decode. Minting here is what a double owes the code it stands in for.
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
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    orders: collection("orders"),
    order_cases: collection("order_cases"),
    order_items: collection("order_items"),
    case_events: collection("case_events"),
    // The reopen marks the buyer's request accepted in its own transaction, so this store carries
    // the model. No request waits in these cases.
    case_reopen_requests: collection("case_reopen_requests"),
    // The decision now appends `refund_committed` in the transaction that clears the case mark.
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
    // The writer moves an order's version with one raw `findAndModify` and takes the number it landed
    // on from the reply, because Prisma's `{ increment: 1 }` cannot give a row that has no version a
    // number. The seeded order has no `stateVersion`, which is the shape that write exists for, so
    // this answers against the store's own row instead of a canned number: a canned `1` would hand
    // the second append on this order the seq the first one already took, which is a shape the
    // server refuses and a double must not invent.
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.findAndModify === "orders") {
        const wanted = command?.query?._id?.$oid;
        const row = store.orders.find((candidate: Row) => String(candidate.id) === String(wanted));
        if (!row) throw new Error(`stuck-case store: findAndModify matched no order ${String(wanted)}`);
        row.stateVersion = Number(row.stateVersion ?? 0) + 1;
        return { value: { stateVersion: row.stateVersion }, ok: 1 };
      }
      if (command?.updates) return { n: 1, nModified: 1, ok: 1 };
      return { cursor: { firstBatch: [] }, ok: 1 };
    }),
  };
  prisma.__store = store;
  // The matcher itself, because the defect it just grew out of is invisible from the outside: a
  // `where` that misses answers `count: 0`, and a case that only drives the happy path cannot tell
  // a comparison that works from one that never had a chance to run.
  prisma.__matches = (where: Row, row: Row): boolean => matches(where, row);
  return { __esModule: true, default: prisma };
});

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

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
import { resolveProvider } from "../../apps/order-service/src/utils/payment-provider";
import { decideCase } from "../../apps/order-service/src/utils/case-decision";
import { deriveOrderState, orderStateForScreen } from "@packages/utils/order-state";
import { moneyOutcomeOf } from "@packages/utils/money-outcome";
import { reopenCase } from "../../apps/order-service/src/controllers/order/cases";

const store = (prisma as any).__store;
const cache = redis as any;
beforeEach(() => {
  jest.clearAllMocks();
  for (const name of Object.keys(store)) store[name].length = 0;

  // One order, paid, with the case a buyer opened on it.
  store.orders.push({
    id: "order-1",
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

describe("a reopened case and the lines its abandoned round took", () => {
  beforeEach(() => {
    // Two lines of 250.00 each, so a decision can take one and leave the other.
    store.orders[0].total = 500;
    store.order_items[0].price = 250;
    store.order_items.push({ id: "line-2", orderId: "order-1", productId: "product-2", quantity: 1, price: 250 });
  });

  // The tie the CI-red lane found: a decision and the reopen that abandons it can land in the same
  // millisecond, and a filter comparing two clock reads cannot tell which round either belongs to.
  // The clock is frozen so the tie is by construction rather than waited for - a case that waits
  // for a millisecond to collide passes on a fast machine and reds on a slow one, which is the
  // defect wearing a test's clothes.
  const onlyDateFaked = () =>
    jest.useFakeTimers({
      doNotFake: [
        "nextTick",
        "setImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
        "performance",
      ],
      now: new Date("2026-12-21T10:00:00.000Z"),
    });

  it("counts a decision written in the same millisecond as the reopen as the abandoned round", async () => {
    onlyDateFaked();
    try {
      const first = await decideCase({
        caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 250_00,
      });
      expect(first).toMatchObject({ ok: true, refundStatus: "manual_pending" });

      const answer = reopenRes();
      const reopened = jest.fn();
      await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, answer, reopened);
      expect(reopened).not.toHaveBeenCalled();
      expect(answer.answers[0]).toMatchObject({ status: 200, body: { reopened: true } });

      // Both writes are stamped at the frozen instant, so `at >= reopenedAt` reads the abandoned
      // decision as belonging to the new round and its 250.00 still caps the lines. The decision
      // records the generation it was written under, and the case's generation moved at the
      // reopen, so the two are compared as values instead.
      const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
      expect(JSON.parse(JSON.stringify({ second }))).toEqual(
        expect.objectContaining({ second: expect.objectContaining({ ok: true }) }),
      );
      expect(second).toMatchObject({ refundStatus: "manual_pending" });
    } finally {
      jest.useRealTimers();
    }
  });

  // The clock fallback, which every row written before a decision recorded its generation still
  // goes through. One case proves nothing here: a fallback that returned "live" for everything
  // passes the first and a fallback that returned "dead" for everything passes the second. The
  // pair pins the comparison, and it is the comparison - the reopen instant - that decides.
  it("counts a pre-cut decision stamped after the reopen, which is the round the case is on", async () => {
    const reopenedAt = new Date("2026-12-20T09:00:00.000Z");
    store.order_cases[0].reopenedAt = reopenedAt;
    store.case_events.push({
      id: "event-1",
      caseId: "case-1",
      // No `generation`: this row was written before a decision recorded one, so the clock is all
      // there is - and this stamp is after the reopen, so it belongs to the round the case is on.
      at: new Date(reopenedAt.getTime() + 60_000),
      actorType: "admin",
      kind: "decision",
      metadata: { lines: [{ lineId: "line-1", productId: "product-1", amountMinor: 250_00 }] },
    });

    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // Its 250.00 is a live commitment, so it caps the line and a 500.00 ask is refused.
    expect(second).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
  });

  it("does not count a pre-cut decision stamped before the reopen, because the reopen took it back", async () => {
    const reopenedAt = new Date("2026-12-20T09:00:00.000Z");
    store.order_cases[0].reopenedAt = reopenedAt;
    store.case_events.push({
      id: "event-1",
      caseId: "case-1",
      // No `generation` either, and this stamp is before the reopen: the round it belongs to was
      // abandoned, the reopen released the reservation it took, so it must not cap this decision.
      at: new Date(reopenedAt.getTime() - 60_000),
      actorType: "admin",
      kind: "decision",
      metadata: { lines: [{ lineId: "line-1", productId: "product-1", amountMinor: 250_00 }] },
    });

    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    // The line is free, so the 500.00 ask is allowed rather than capped by an abandoned round.
    expect(second).toMatchObject({ ok: true });
  });

  it("still counts a decision written under the round the case is on", async () => {
    // The other direction, and the one that matters: the filter may not be loosened. A decision
    // that recorded the case's current generation is a live commitment, whatever the clock says,
    // so its 250.00 still caps the line and a 500.00 ask is refused.
    const reopenedAt = new Date("2026-12-20T09:00:00.000Z");
    store.order_cases[0].reopenedAt = reopenedAt;
    store.case_events.push({
      id: "event-1",
      caseId: "case-1",
      at: reopenedAt,
      actorType: "admin",
      kind: "decision",
      metadata: {
        generation: reopenedAt.getTime(),
        lines: [{ lineId: "line-1", productId: "product-1", amountMinor: 250_00 }],
      },
    });

    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    expect(second).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
  });

  it("lets the reopened round refund the lines its abandoned round had taken", async () => {
    const first = await decideCase({
      caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 250_00,
    });
    expect(first).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    // The reopen's outcome is asserted, not assumed. `next` is how reopenCase reports a refusal -
    // CASE_RESERVATION_HELD, CASE_ORDER_MOVED, CASE_MONEY_OUT - and passing a bare `jest.fn()` here
    // meant a reopen that refused left the reservation on the order and surfaced two assertions
    // later as `ok: false` on the decision, which reads as a decision bug rather than a reopen one.
    // CI hit exactly that shape once; this line is what makes it name the reopen next time.
    const reopened = jest.fn();
    const answer = reopenRes();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, answer, reopened);
    expect(reopened).not.toHaveBeenCalled();
    // And the reopen answered the success rather than a refusal. `reopenCase` refuses with
    // `sendApiError` - `res.status(code).json(...)` - and never with `next`, so this line is what
    // names a refusal at the point it happens instead of leaving it to surface two assertions later
    // as a decision that could not be made.
    expect(answer.answers).toHaveLength(1);
    expect(answer.answers[0].status).toBe(200);
    expect(answer.answers[0].body).toMatchObject({ reopened: true });

    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(second).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    const allocation = store.order_cases.find((row: any) => row.id === "case-1").decisionLines;
    expect(allocation.map((row: any) => row.lineId).sort()).toEqual(["line-1", "line-2"]);
    expect(allocation.reduce((sum: number, row: any) => sum + row.amountMinor, 0)).toBe(500_00);
  });

  it("writes the second decision's commitment under a key the first cannot have used", async () => {
    // The generation is what stops a reopened round's commitment from being read as a retry of the
    // first round's. The other cases assert only that the key ends `:committed`, which passes just as
    // well when the generation drops out of it - and then the second decision is offered under the
    // first one's key, the writer answers "already" and appends nothing, and the buyer's second
    // refund reaches no money axis. That is the collision this case exists to keep shut.
    const first = await decideCase({
      caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 250_00,
    });
    expect(first).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    // The reopen's outcome is asserted, not assumed. `next` is how reopenCase reports a refusal -
    // CASE_RESERVATION_HELD, CASE_ORDER_MOVED, CASE_MONEY_OUT - and passing a bare `jest.fn()` here
    // meant a reopen that refused left the reservation on the order and surfaced two assertions
    // later as `ok: false` on the decision, which reads as a decision bug rather than a reopen one.
    // CI hit exactly that shape once; this line is what makes it name the reopen next time.
    const reopened = jest.fn();
    const answer = reopenRes();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, answer, reopened);
    expect(reopened).not.toHaveBeenCalled();
    // And the reopen answered the success rather than a refusal. `reopenCase` refuses with
    // `sendApiError` - `res.status(code).json(...)` - and never with `next`, so this line is what
    // names a refusal at the point it happens instead of leaving it to surface two assertions later
    // as a decision that could not be made.
    expect(answer.answers).toHaveLength(1);
    expect(answer.answers[0].status).toBe(200);
    expect(answer.answers[0].body).toMatchObject({ reopened: true });

    const second = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    // The second decision, the reopen's answer and the first decision printed together: `toEqual`
    // with `objectContaining` prints the whole received object when it fails, where a plain
    // `toMatchObject` narrows the diff to the keys it was given. A one-key `{ ok: false }` named no
    // arm, and these three at once separate "a delegated module returned a refusal" from "the value
    // changed after the call". The assertion below still holds the same facts.
    expect(JSON.parse(JSON.stringify({ second, reopen: answer.answers, first }))).toEqual(
      expect.objectContaining({ second: expect.objectContaining({ ok: true }) }),
    );
    expect(second).toMatchObject({ refundStatus: "manual_pending" });

    const keys = store.order_events
      .filter((row: any) => row.kind === "refund_committed")
      .map((row: any) => String(row.idempotencyKey ?? row.discriminator ?? ""));
    expect(keys).toHaveLength(2);
    // Generation 0 drops its suffix, so the first decision's key is the bare form; the second has to
    // carry the generation, because a key the first could have used is a key the writer refuses.
    expect(keys[0]).toContain("case-decision:case-1:committed");
    expect(keys[0]).not.toMatch(/case-decision:case-1:\d+:committed$/);
    expect(keys[1]).toMatch(/case-decision:case-1:\d+:committed$/);
    expect(keys[1]).not.toBe(keys[0]);

    // And the number each row was written under is the version the write landed on, not a constant:
    // the writer takes it from the findAndModify reply, so a double answering a canned 1 would give
    // both rows the same seq, and this is where that shows. The log's ordering and the nightly
    // invariant that seq equals the order's stateVersion both rest on that number moving.
    // The second commitment is on 3, not 2, because the reopen between the two decisions appends
    // the movement its release made and that row takes 2. So this assertion now holds two facts:
    // the numbers move, and the release is a fact on the log with a number of its own.
    const seqs = store.order_events.filter((row: any) => row.kind === "refund_committed").map((row: any) => row.seq);
    expect(seqs).toEqual([1, 3]);
    expect(store.order_events.filter((row: any) => row.kind === "refund_released").map((row: any) => row.seq)).toEqual([2]);

    // And the arithmetic survives the round trip, which is what this case is really for: two
    // commitments and one release, and at the end the fold's committed figure is the figure the
    // order row carries. Before the release was a fact on the log, the row said one thing and the
    // fold said the sum of both commitments - the state a later decision caps itself against.
    const folded = deriveOrderState(store.order_events.map((row: any) => ({ ...row })) as any);
    expect(folded?.committedMinor).toBe(store.orders[0].refundedMinor);
  });

  it("still caps the reopened round at what the line actually holds", async () => {
    await decideCase({
      caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 250_00,
    });
    // The reopen's outcome is asserted, not assumed. `next` is how reopenCase reports a refusal -
    // CASE_RESERVATION_HELD, CASE_ORDER_MOVED, CASE_MONEY_OUT - and passing a bare `jest.fn()` here
    // meant a reopen that refused left the reservation on the order and surfaced two assertions
    // later as `ok: false` on the decision, which reads as a decision bug rather than a reopen one.
    // CI hit exactly that shape once; this line is what makes it name the reopen next time.
    const reopened = jest.fn();
    const answer = reopenRes();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, answer, reopened);
    expect(reopened).not.toHaveBeenCalled();
    // And the reopen answered the success rather than a refusal. `reopenCase` refuses with
    // `sendApiError` - `res.status(code).json(...)` - and never with `next`, so this line is what
    // names a refusal at the point it happens instead of leaving it to surface two assertions later
    // as a decision that could not be made.
    expect(answer.answers).toHaveLength(1);
    expect(answer.answers[0].status).toBe(200);
    expect(answer.answers[0].body).toMatchObject({ reopened: true });

    const over = await decideCase({
      caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 300_00,
    });
    expect(over).toMatchObject({ ok: false, code: 400, reason: "amount_above_lines" });
  });
});

describe("the money window a decision commits", () => {
  // The other half of the same fact. The decision appends `refund_committed` because the fold has
  // read that kind since it was written and nothing wrote it; what it must NOT append is
  // `refund_settled`, which is the money actually moving. A commit and a settlement on one decision
  // would tell every reader that a promise had been paid, and the window would never be visible at
  // all - which is the state the product was in before this cut, one event later.
  it("appends the commitment and not the settlement", async () => {
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    const kinds = store.order_events.map((row: any) => row.kind);
    expect(kinds.filter((kind: string) => kind === "refund_committed")).toHaveLength(1);
    expect(kinds).not.toContain("refund_settled");

    const committed = store.order_events.find((row: any) => row.kind === "refund_committed");
    // Which window the money is in travels with the commitment: the provider has it, or a person
    // owes it. Without it a reader cannot tell the two apart.
    expect(committed.data.window).toBe("manual_pending");
    // The key is the decision's, so a retried transaction cannot append a second commitment for one
    // promise of money.
    expect(String(committed.idempotencyKey ?? committed.discriminator ?? "")).toContain(":committed");
  });

  it("writes no commitment at all when the decision does not refund", async () => {
    // The guard's other arm: a rejected decision decides the case and moves no money, so a
    // commitment here would promise a refund nobody approved.
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "no_refund" });
    expect(decided).toMatchObject({ ok: true });

    const kinds = store.order_events.map((row: any) => row.kind);
    expect(kinds).not.toContain("refund_committed");
    expect(kinds).not.toContain("refund_settled");
  });
});

describe("a decision asked twice", () => {
  it("appends one commitment, not one per ask", async () => {
    // The idempotency key is a function of the decision, not of the attempt: a retried decision that
    // appends twice is the shape that becomes a doubled refund later. The early return for an
    // already-decided case sits above the append, so this cannot red by deleting the append - it
    // reds when that return moves below it, which is the mutation this case exists for.
    const first = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(first).toMatchObject({ ok: true, alreadyDecided: false, refundStatus: "manual_pending" });

    const again = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(again).toMatchObject({ ok: true, alreadyDecided: true });

    const commitments = store.order_events.filter((row: any) => row.kind === "refund_committed");
    expect(commitments).toHaveLength(1);
  });

  it("appends no settlement at commit", async () => {
    // `refundedMinor` doubles as the over-total cap, so a `refund_settled` written at commit does
    // two wrong things at once: it tells every reader the money moved, and it eats cap a later
    // refund needs. The commitment is the promise; the settlement is the money.
    await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });

    const kinds = store.order_events.map((row: any) => row.kind);
    expect(kinds).toContain("refund_committed");
    expect(kinds).not.toContain("refund_settled");
  });
});

describe("the commitment reaches the money axis", () => {
  // End to end rather than at each seam: three assertions at three seams would each be true about a
  // chain broken between them. So the decision runs, the log it wrote is folded with the real fold,
  // and the fold's own moneyState is carried into the money outcome.
  //
  // The buyer's sentence is asserted on the label this state maps to rather than through the money
  // block's builder: that builder needs the resolved `refundView` as well as the row, and a figure
  // array built from a half-filled input would prove the input rather than the chain. The figure
  // that carries `notYetBack` is the block spec's to pin.
  const foldAfterDecision = async () => {
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    const events = store.order_events.map((row: any, index: number) => ({
      ...row,
      seq: row.seq ?? index + 1,
      orderId: "order-1",
    }));
    return deriveOrderState(events);
  };

  it("folds the commitment into manual_pending, which the money axis reads as owed", async () => {
    const state = await foldAfterDecision();

    // The state the log now reaches, and which nothing wrote before this cut. The decision names
    // its window - the `manual_pending` it also leaves on the column - so the fold answers that
    // window rather than the `refund_pending` it used to answer for every commitment.
    expect(state?.moneyState).toBe("manual_pending");

    const moneyOutcome = moneyOutcomeOf({ moneyState: state?.moneyState, refundStatus: "manual_pending", refundedMinor: null, refundSettledMinor: null, totalMajor: null, refundUnattributedAt: null });
    expect(moneyOutcome.kind).toBe("owed");
  });

  it("still gives with_the_shop to a state that is not in the window", () => {
    // The mapping has to be a mapping and not a constant: without this, "manual_pending gives owed"
    // would pass just as well on an arm that answered owed to everything.
    expect(moneyOutcomeOf({ moneyState: "paid", refundStatus: null, refundedMinor: null, refundSettledMinor: null, totalMajor: null, refundUnattributedAt: null }).kind).toBe("with_the_shop");
  });
});

describe("the screen's money state comes from the log, not the row's status column", () => {
  // The other half of the same claim, and the reason the two cases above are enough for the buyer's
  // screen: `getOrderDetails` reads `order_events`, maps them with `storedHeadlineEvent` and derives
  // with `orderStateForScreen` (orders.ts:4672 and :4679), so the state the screen shows is the fold's
  // and never the `status` column. A decision leaves that column at Paid; the log is what moved.
  //
  // Stated about the derivation rather than about the endpoint, because the derivation is what a later
  // "fix" would break: someone making the screen read the row would red this, where a case that drove
  // the whole endpoint could pass while the row's column happened to agree.
  it("derives manual_pending for a row whose status column still says Paid", async () => {
    const decided = await decideCase({ caseId: "case-1", actorId: "admin-1", outcome: "full_refund" });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });

    // The row as the decision left it: the money did not move, so the column is untouched.
    expect(store.orders[0].status).toBe("Paid");

    const events = store.order_events.map((row: any, index: number) => ({
      ...row,
      seq: row.seq ?? index + 1,
      orderId: "order-1",
    }));
    // No usable projection: the screen falls back to the log, which is the arm that has to be right.
    // The fourth argument is the row's refund figure: this fixture has no row, so null - the
    // statement that the row carries no figure, not that the caller did not look.
    const state = orderStateForScreen(null, null, events, null);

    expect(state?.moneyState).toBe("manual_pending");
    expect(moneyOutcomeOf({ moneyState: state?.moneyState, refundStatus: null, refundedMinor: null, refundSettledMinor: null, totalMajor: null, refundUnattributedAt: null }).kind).toBe("owed");
  });
});

describe("the store's where-matcher", () => {
  const matches = (where: Record<string, unknown>, row: Record<string, unknown>): boolean =>
    (prisma as any).__matches(where, row);

  it("compares a date by the instant it names, whichever side arrived as a string", () => {
    // The defect behind the CI failure at :342. The guard on a decision's case write matches the
    // stamp it read, and the matcher compared by time only when BOTH sides were Date objects: a
    // stored ISO string against a Date in the where clause answered "no match", the guarded write
    // read `count !== 1` from that, and the decision reported that the case had moved under it when
    // nothing had moved at all. Both directions are asserted because either one alone can be made
    // to pass by comparing the wrong operand.
    const instant = new Date("2026-12-15T09:00:00.000Z");
    expect(matches({ reopenedAt: instant }, { reopenedAt: "2026-12-15T09:00:00.000Z" })).toBe(true);
    expect(matches({ reopenedAt: "2026-12-15T09:00:00.000Z" }, { reopenedAt: instant })).toBe(true);
  });

  it("does not match a different instant, a missing stamp, or a value that is not a date", () => {
    // The other half: a comparison that answered true to everything would make every guarded write
    // match and hide the lost race this double exists to model.
    const instant = new Date("2026-12-15T09:00:00.000Z");
    expect(matches({ reopenedAt: instant }, { reopenedAt: new Date("2026-12-15T09:00:01.000Z") })).toBe(false);
    expect(matches({ reopenedAt: instant }, {})).toBe(false);
    expect(matches({ reopenedAt: instant }, { reopenedAt: null })).toBe(false);
    expect(matches({ reopenedAt: instant }, { reopenedAt: "not a date" })).toBe(false);
    // A non-date field keeps the strict comparison it had: this change is about dates, not about
    // making the matcher lenient.
    expect(matches({ status: "decided" }, { status: "decided" })).toBe(true);
    expect(matches({ status: "decided" }, { status: "decided " })).toBe(false);
    // Two date STRINGS are still compared as strings, deliberately: the change is about a Date on
    // one side, and the database compares a string field's stored value as a string too. Making this
    // one lenient would be the double agreeing with a where clause the database would not.
    expect(matches({ reopenedAt: "2026-12-15T09:00:00.000Z" }, { reopenedAt: "2026-12-15T09:00:00Z" })).toBe(false);
  });
});

// The sentence the reopen refuses with when the release finds less than the case held.
//
// `releaseRefundedMinor` refuses with `nothing_to_release` for exactly one reason - the order's
// `refundedMinor` is below the amount it was asked to take off - so in every case this sentence is
// shown, the order records LESS than the case was holding. It used to say the order "still counts
// the N minor units this case was holding", which is the opposite of the state being described, on
// the screen where a person decides whether there is a hold to chase.
describe("the reopen's held-reservation refusal", () => {
  it("says the order records less than the case held, with both figures", async () => {
    // A decision reserves 250.00 on the order, then the order's committed figure drops below it -
    // the state the release refuses in, and the one the old sentence misdescribed.
    const decided = await decideCase({
      caseId: "case-1", actorId: "admin-1", outcome: "partial_refund", lineIds: ["line-1"], amountMinor: 250_00,
    });
    expect(decided).toMatchObject({ ok: true, refundStatus: "manual_pending" });
    store.orders[0].refundedMinor = 100_00;

    const reopened = jest.fn();
    const answer = reopenRes();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, answer, reopened);

    expect(reopened).not.toHaveBeenCalled();
    expect(answer.answers).toHaveLength(1);
    expect(answer.answers[0].status).toBe(409);
    const said = String(answer.answers[0].body?.message ?? JSON.stringify(answer.answers[0].body));
    // Both figures, and the direction: what the order records, and what the case held. In currency,
    // because this is the money screen and every figure beside it is formatted - "10000 minor units"
    // reads as ten thousand pounds to anyone glancing at it.
    expect(said).toContain("100.00 EGP");
    expect(said).toContain("250.00 EGP");
    expect(said).not.toMatch(/minor units/);
    expect(said).toMatch(/less than/);
    // And not the old claim, which asserted the order still carried the hold.
    expect(said).not.toMatch(/still counts/);
    // The reopen wrote nothing: the case is still the decided one.
    const row = store.order_cases.find((r: any) => r.id === "case-1");
    expect(row.refundStatus).toBe("manual_pending");
    expect(row.decidedAt).not.toBeNull();
  });
});
