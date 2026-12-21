import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";

// The cancellation body both callers run, tested for the one thing that differs between them: whether
// the order's units and coupon use were ever committed. A pending_payment order holds a reservation
// and a claim, so restocking it adds units nobody sold; a Paid order's units are committed, so
// skipping the restock strands them.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },} }));

import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";
import { rawCommandDouble } from "../helpers/raw-command";
import prisma from "@packages/libs/prisma";
import { guardSharedDouble } from "../helpers/shared-double-guard";

// The one shared double in this file is the module mock at the top - `order_cases.aggregateRaw`,
// `order_cases.findMany` and `ledger_entries.findFirst`, created once and never re-installed.
//
// The file has two other blocks that look like factories and neither is shared: `fakeTx` and
// `liveRow` each build their own transaction handle on every call (`asTransactionClient(
// asTransactionHandle({ ... }))`), so no member of theirs outlives the case that made it and none
// of them can leak. That is why they are not watched - not because they are fixtures, but because
// each call builds its own handle.
guardSharedDouble("order-cancel", prisma as any, [
  "order_cases.aggregateRaw",
  "order_cases.findMany",
  "ledger_entries.findFirst",
]);


type Call = { model: string; op: string; args: any };

const fakeTx = (options: { redemptions?: any[] } = {}) => {
  const calls: Call[] = [];
  const record = (model: string, op: string, args: any) => {
    calls.push({ model, op, args });
  };
  const tx = asTransactionClient(asTransactionHandle({
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      // The cancellation prices its cap against the settled marker, so it reads the
      // marker in the same transaction (row 1300).
      findUnique: async (args: any) => {
        record("orders", "findUnique", args);
        return { refundSettledMinor: 0 };
      },
      updateMany: async (args: any) => {
        record("orders", "updateMany", args);
        return { count: 1 };
      },
    },
    products: {
      updateMany: async (args: any) => {
        record("products", "updateMany", args);
        return { count: 1 };
      },
    },
    coupon_redemptions: {
      findMany: async (args: any) => {
        record("coupon_redemptions", "findMany", args);
        return options.redemptions ?? [];
      },
      deleteMany: async (args: any) => {
        record("coupon_redemptions", "deleteMany", args);
        return { count: 1 };
      },
    },
    coupon_user_usage: {
      updateMany: async (args: any) => {
        record("coupon_user_usage", "updateMany", args);
        return { count: 1 };
      },
    },
    discount_codes: {
      updateMany: async (args: any) => {
        record("discount_codes", "updateMany", args);
        return { count: 1 };
      },
    },

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },}));
  return { tx, calls };
};

const ITEMS = [{ productId: "p1", quantity: 2 }];

describe("cancelOrderClaim", () => {
  it("restocks and releases the redemption for an order whose completion ran", async () => {
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "Paid", stateVersion: 1, couponCode: "CODE", userId: "u1", total: 450, refundSettledMinor: null };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    expect(result).not.toBe(false);
    expect(calls.filter((c) => c.model === "products")).toHaveLength(1);
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "findMany")).toBeTruthy();
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "deleteMany")).toBeTruthy();
    const write = calls.find((c) => c.model === "orders" && c.op === "updateMany")!.args.data;
    // The delivery column is not written by a cancellation any more: the ending is the
    // log's own fact, and the column keeps the step the parcel reached.
    expect(write).toMatchObject({ status: "Cancelled", refundStatus: "pending" });
    expect(write.deliveryStatus).toBeUndefined();
    // The cap carries the marker it was measured from, so the reader prices it against
    // this obligation rather than against the order's whole history (row 1300).
    expect(write).toHaveProperty("refundSettledBaseMinor", 0);
  });

  // The file's own sentence, applied: a cancelled order must not burn the buyer's
  // one-time code. The rows are keyed by the order, so an order whose coupon text is
  // empty still has uses to give back - the text was never what found them, and skipping
  // the release on it left the buyer's use spent on the one path that returns it.
  it("releases the redemption for an order that records no coupon text", async () => {
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "Paid", stateVersion: 1, couponCode: null, userId: "u1", total: 450, refundSettledMinor: null };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    expect(result).not.toBe(false);
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "findMany")).toBeTruthy();
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "deleteMany")).toBeTruthy();
    // The counter comes off the row the redemption names, by id, never by the text.
    expect(calls.find((c) => c.model === "discount_codes" && c.op === "updateMany")!.args).toMatchObject({
      where: { id: "c1", usedCount: { gte: 1 } },
      data: { usedCount: { decrement: 1 } },
    });
    // And the undo has the rows it needs to put back.
    expect((result as any).releasedRedemptions).toHaveLength(1);
    expect((result as any).releasedRedemptions[0]).toMatchObject({ id: "r1", couponId: "c1" });
  });

  it("restocks nothing and touches no redemption for an order that never completed", async () => {
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "pending_payment", stateVersion: 1, couponCode: "CODE", userId: "u1", total: 450, refundSettledMinor: null };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: true });

    expect(result).not.toBe(false);
    // The writer reads the row before it claims it, so the write is the orders call
    // that carries data - not the first orders call in the list.
    const write = calls.find((c) => c.model === "orders" && c.args?.data)!.args.data;
    expect(write).toMatchObject({ status: "Cancelled" });
    expect(write.deliveryStatus).toBeUndefined();
    expect(write).not.toHaveProperty("refundStatus");
    expect(calls.filter((c) => c.model === "products")).toHaveLength(0);
    expect(calls.filter((c) => c.model === "coupon_redemptions")).toHaveLength(0);
    expect(calls.filter((c) => c.model === "discount_codes")).toHaveLength(0);
  });

  it("releases the redemption on the code alone, as the route always did", async () => {
    // An order row with no buyer on it still names the coupon: the row written for this order is this
    // order's to give back. The allowance below is per buyer and simply does nothing without one.
    const { tx, calls } = fakeTx({ redemptions: [{ id: "r1", couponId: "c1", createdAt: new Date() }] });
    const order = { id: "o1", status: "Paid", stateVersion: 1, couponCode: "CODE", total: 450, refundSettledMinor: null };

    await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    const read = calls.find((c) => c.model === "coupon_redemptions" && c.op === "findMany")!;
    // The buyer is not part of the filter: an order row without one must still release its rows.
    expect(read.args.where).not.toHaveProperty("userId");
    expect(calls.find((c) => c.model === "coupon_redemptions" && c.op === "deleteMany")).toBeTruthy();
    expect(calls.find((c) => c.model === "coupon_user_usage")).toBeUndefined();
  });

  it("answers false when the claim lost, before any of the giving back", async () => {
    const { tx, calls } = fakeTx();
    // One member of a double, replaced: the same seam asTransactionClient names, applied to a
    // property instead of the whole fixture.
    (tx.orders as unknown as { updateMany: () => Promise<{ count: number }> }).updateMany = async () => ({ count: 0 });
    const order = { id: "o1", status: "Paid", stateVersion: 1, total: 450, refundSettledMinor: null };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: false });

    expect(result).toBe(false);
    expect(calls.filter((c) => c.model === "products")).toHaveLength(0);
  });
});

// A row the claim actually reaches, and a fake that evaluates the where against it the way
// the database would - equality, null, `isSet`, `not`, `in`, the comparisons, AND/OR/NOT,
// and a throw on a condition it does not know. The fake above records what it was handed;
// that fake cannot say no, and a guard that cannot be refused by the fake is a guard no case
// here can prove.
//
// What this is for: the cancellation prices the cap it queues (`refundOwedMinor`, the total
// minus what the row has refunded) and the base it records (`refundSettledBaseMinor`) from
// the caller's row, so a settlement landing between that read and this write would leave a
// cap priced from a figure the row has moved past. The arms that pin those two figures are
// the only thing that stops it, and this is where they are exercised.
const matches = (where: any, row: Record<string, any>): boolean => {
  if (where === undefined || where === null) return true;
  if (typeof where !== "object") throw new Error(`not a where document: ${JSON.stringify(where)}`);
  const present = (field: string) =>
    Object.prototype.hasOwnProperty.call(row, field) && row[field] !== null && row[field] !== undefined;
  const fieldMatches = (field: string, condition: any): boolean => {
    if (condition === null) return !present(field);
    if (typeof condition !== "object") return row[field] === condition;
    for (const [op, value] of Object.entries(condition)) {
      const actual = row[field];
      switch (op) {
        case "isSet":
          if ((value === true) !== present(field)) return false;
          break;
        case "not":
          if (value === null) {
            if (!present(field)) return false;
          } else if (actual === value) return false;
          break;
        case "in":
          if (!(value as any[]).includes(actual)) return false;
          break;
        case "lt":
          if (!(actual < (value as number))) return false;
          break;
        case "lte":
          if (!(actual <= (value as number))) return false;
          break;
        case "gt":
          if (!(actual > (value as number))) return false;
          break;
        case "gte":
          if (!(actual >= (value as number))) return false;
          break;
        case "equals":
          if (actual !== value) return false;
          break;
        default:
          throw new Error(`the fake does not know the condition ${op} on ${field}`);
      }
    }
    return true;
  };
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as any[]).every((part) => matches(part, row));
    if (key === "OR") return (condition as any[]).some((part) => matches(part, row));
    if (key === "NOT") return !matches(condition, row);
    return fieldMatches(key, condition);
  });
};

// The row as the database holds it, and the write that lands on it only when the where
// answers yes. `data` is applied on success, so a case can read the row afterwards and see
// exactly what the cancellation wrote.
const liveRow = (fields: Record<string, any>) => {
  const row: Record<string, any> = {
    id: "o1",
    status: "Paid",
    deliveryStatus: "Delivered",
    total: 250,
    refundStatus: null,
    stateVersion: 0,
    chargebackLostAt: null,
    chargebackLostMinor: null,
    fundsFrozenAt: null,
    openCaseId: null,
    ...fields,

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },};
  const calls: any[] = [];
  const tx = asTransactionClient(asTransactionHandle({
    // The claim writes the order through recordOrderEvent, which needs the event model on the
    // client it is handed: without it the writer refuses rather than writing a status with no
    // event behind it. Same shape as the module mock above, so a case that reads the courtesy
    // answer and a case that only cares about the claim both get a working fake.
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: async () => null, create: async (args: any) => args?.data ?? {} },
    $runCommandRaw: rawCommandDouble(),
    orders: {
      // recordOrderEvent reads the row's position before it claims the transition, and asks for
      // that one column: a fake that answers the whole row would let a select-shaped read pass
      // here and fail in production, so this answers exactly what was asked for.
      findUnique: async (args: any) => {
        if (args?.where?.id !== row.id) return null;
        return args?.select?.stateVersion ? { stateVersion: row.stateVersion } : { ...row };
      },
      updateMany: async (args: any) => {
        calls.push(args);
        if (!matches(args.where, row)) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    products: { updateMany: async () => ({ count: 1 }) },
    coupon_redemptions: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
    coupon_user_usage: { updateMany: async () => ({ count: 1 }) },
    discount_codes: { updateMany: async () => ({ count: 1 }) },

    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },}));
  return { row, calls, tx };
};

describe("the cancellation's refund cap, when money moves under it", () => {
  // The interleave: the caller reads the order, another writer moves the two figures the cap
  // is priced from, and the cancellation then tries to write. The writer is recordRefundedMinor
  // (order-refund-record.ts:255), which adds to refundedMinor and moves the settled marker and
  // does not write refundStatus at all - so the status arm the claim already had cannot see it.
  // Its cap is the total minus refundedMinor, so a write that lands here queues 250.00 owed on
  // an order that has already had 60.00 refunded, and writes the settled base back to nothing.
  it("refuses the claim when a settlement landed between the read and the write", async () => {
    const { row, tx } = liveRow({ refundedMinor: 0, refundSettledMinor: null });
    // What the caller read, before the settlement.
    const order = { id: "o1", status: "Paid", deliveryStatus: "Delivered", total: 250, refundedMinor: 0, refundSettledMinor: null };
    // The settlement, which is the whole point: the row is a different row now.
    row.refundedMinor = 6000;
    row.refundSettledMinor = 6000;

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: true });

    expect(result).toBe(false);
    // And nothing was written: the cap is still absent, not 25000.
    expect(row.refundOwedMinor).toBeUndefined();
    expect(row.refundStatus).toBeNull();
  });

  // The other half of the same pin: a row that has not moved still cancels, and its cap is
  // the figure the row prices - so the arms refuse a stale write without refusing a fresh one.
  it("queues the cap the row's own figures price when nothing moved", async () => {
    const { row, tx } = liveRow({ refundedMinor: 6000, refundSettledMinor: 6000 });
    const order = { id: "o1", status: "Paid", deliveryStatus: "Delivered", total: 250, refundedMinor: 6000, refundSettledMinor: 6000 };

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: true });

    expect(result).not.toBe(false);
    expect(row.refundOwedMinor).toBe(19000);
    expect(row.refundSettledBaseMinor).toBe(6000);
  });

  // A lost payment's write prices nothing - it records nulls and reads neither figure - so it
  // must not be refused because a figure moved. Pinning there would refuse a cancellation over
  // a number the write never uses.
  it("does not pin the figures a lost payment's write never prices", async () => {
    const { row, tx } = liveRow({
      refundedMinor: 0,
      chargebackLostAt: new Date("2026-01-01T00:00:00Z"),
      chargebackLostMinor: 25000,
    });
    // The caller read the row with the loss on it, which is what makes this write the loss
    // shape in the first place.
    const order = {
      id: "o1",
      status: "Paid",
      deliveryStatus: "Delivered",
      total: 250,
      refundedMinor: 0,
      refundSettledMinor: null,
      chargebackLostAt: new Date("2026-01-01T00:00:00Z"),
      chargebackLostMinor: 25000,
    };
    // A settlement lands here too, and the loss write does not care.
    row.refundedMinor = 6000;

    const result = await cancelOrderClaim(tx, order, ITEMS, { unitsAlreadyReturned: true });

    expect(result).not.toBe(false);
    expect(row.refundStatus).toBeNull();
    expect(row.refundOwedMinor).toBeNull();
  });
});
