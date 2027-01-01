// The commission restatement, at the boundary the rule rests on: a seller who has already been
// paid out.
//
// The correction is a debit when the rate rose, and a debit needs a balance to come out of. Once
// the seller's money has left the wallet there is nothing there, and the platform cannot take back
// fee from money it no longer holds. The rule refuses the whole debit in that case - not part of it,
// which would restate the fee by an amount nobody decided - and records the refusal under its own
// reason so a person can see what is owed and decide what to do about it.
//
// This file also pins the fact the rule is built on: the fee recorded at the mint is never
// overwritten. `platformFeeMinor` says what the platform took, and a rate change afterwards does not
// make that untrue.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const { ledgerRefusalsDouble } = require("../helpers/ledger-refusals-double");
  const state: any = {
    order: null,
    rows: [],
    refusals: [],
    rate: 0.15,
    // How the settings read answers: a rate, a thrown read, or a stored value outside the band.
    rateMode: "ok",
  };
  const api = {
    orders: {
      findUnique: async () => (state.order ? { ...state.order } : null),
      findMany: async () => [{ id: state.order?.id, total: state.order?.total, discountAmount: 0 }],
      count: async () => 1,
      aggregateRaw: async () => [],
    },
    shops: {
      findUnique: async (args: any) =>
        args?.where?.sellerId
          ? {
              id: "shop-1",
              isDeleted: false,
              sellers: { isVerified: true, isBlocked: false, isDeleted: false },
            }
          : { sellers: { releaseDelayDays: null } },
    },
    products: { count: async () => 1 },
    site_config: {
      // The rate in force. The writer reads it on every sync rather than caching it, so a test that
      // changes this is a test that changes the rate for the next pass.
      findFirst: async () => {
        if (state.rateMode === "throw") throw new Error("the settings read failed");
        if (state.rateMode === "out-of-band") return { platformFeeRate: 10 };
        return { platformFeeRate: state.rate };
      },
    },
    chargeback_disputes: { findMany: async () => [] },
    chargeback_caps: {
      upsert: async () => null,
      findUnique: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
    $runCommandRaw: async (command: any) => {
      if (command?.findAndModify !== "ledger_entries") {
        throw new Error(`the ledger double does not answer ${JSON.stringify(Object.keys(command ?? {}))}`);
      }
      const key = command?.query?.idempotencyKey;
      if (typeof key !== "string" || !key) {
        throw new Error("ledger_entries.findAndModify was called without a query on idempotencyKey");
      }
      const existing = state.rows.find((row: any) => row.idempotencyKey === key);
      if (existing) return { value: existing, lastErrorObject: { updatedExisting: true, n: 1 }, ok: 1 };
      const set = command.update.$setOnInsert;
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(`availableAt arrived as ${JSON.stringify(set.availableAt)}; a raw write sends { $date }`);
      }
      if (typeof set?.createdAt?.$date !== "string") {
        throw new Error("createdAt arrived without { $date }; the model defaults it, so a raw insert has to write it");
      }
      if (typeof set?.currency !== "string") {
        throw new Error("currency arrived unset; the model defaults it to EGP");
      }
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        createdAt: set?.createdAt?.$date ? new Date(set.createdAt.$date) : new Date(),
        _id: `le_${state.rows.length + 1}`,
      };
      state.rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row._id, n: 1 }, ok: 1 };
    },
    ledger_entries: {
      upsert: async function (this: any, args: any) {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        const existing = state.rows.find((row: any) => row.idempotencyKey === key);
        if (existing) return existing;
        return this.create({ data: args.create });
      },
      findFirst: async ({ where }: any) =>
        state.rows.find((row: any) => row.idempotencyKey === where?.idempotencyKey) ?? null,
      // The writer's own read of this order's corrections. The filter is honoured, because the case
      // that matters is a second rate change reading the first correction back.
      findMany: async ({ where }: any) =>
        state.rows
          .filter((row: any) => row.orderId === where?.orderId)
          .filter((row: any) => (where?.entryType ? row.entryType === where.entryType : true))
          .map((row: any) => ({ ...row })),
      // The shop's balance read: `readShopLedger` asks the collection for its rows and sums nothing
      // itself, so the double hands back what it holds, already projected.
      aggregateRaw: async () => state.rows.map((row: any) => ({ ...row })),
      create: async ({ data }: any) => {
        if (state.rows.some((row: any) => row.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data });
        return data;
      },
    },
    ledger_refusals: ledgerRefusalsDouble(() => state.refusals),
  };
  (globalThis as any).__fee = state;
  return { __esModule: true, default: api };
});

import { SELLER_ENTRY } from "@packages/utils/seller-ledger";
import { feeRestatementKeyOf } from "@packages/utils/fee-restatement";
import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";

const state = () => (globalThis as any).__fee;

/** A 1,000.00 card order the platform held the money for, charged 10% (100.00). */
const order = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 1000,
  // The sale the release ladder's clock starts at. Without it the order has no date to release
  // from and earns nothing, which is why it is here and not only on the dashboard row.
  createdAt: new Date("2026-11-20T10:00:00Z"),
  platformFeeMinor: 10000,
  platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
  paymentIntentId: "pi_1",
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  chargebackLostAt: null,
  chargebackLostMinor: null,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-11-25T10:00:00Z"),
  deliveryConfirmedAt: new Date("2026-11-25T10:00:00Z"),
  cashRemittedAt: null,
  ...over,
});

const reset = (over: Record<string, unknown> = {}, rows: any[] = [], rate = 0.15) => {
  const s = state();
  s.order = order(over);
  s.rows = rows;
  s.refusals = [];
  s.rate = rate;
  s.rateMode = "ok";
};

/** The shop as it looks once the seller has been paid out: the earning, and a payout of all of it. */
const paidOutRows = () => [
  {
    _id: "le_earning",
    orderId: "o1",
    shopId: "shop-1",
    entryType: SELLER_ENTRY.earning,
    direction: "credit",
    amountMinor: 90_000,
    availableAt: new Date("2026-11-26T10:00:00Z"),
    createdAt: new Date("2026-11-25T10:00:00Z"),
    idempotencyKey: "order:o1:earning",
    currency: "EGP",
  },
  {
    _id: "le_payout",
    orderId: null,
    shopId: "shop-1",
    entryType: SELLER_ENTRY.withdrawal,
    direction: "debit",
    amountMinor: 90_000,
    availableAt: new Date("2026-12-01T10:00:00Z"),
    createdAt: new Date("2026-12-01T10:00:00Z"),
    idempotencyKey: "withdrawal:w1",
    currency: "EGP",
  },
];

beforeEach(() => reset());

it("writes the correction as a debit when the rate rose and the wallet can cover it", async () => {
  const result = await syncSellerLedgerForOrder("o1");

  const correction = state().rows.find((row: any) => row.entryType === SELLER_ENTRY.feeRestated);
  expect(correction).toBeDefined();
  expect(correction.direction).toBe("debit");
  // 1,000 at 15% is 150.00 against the 100.00 charged.
  expect(correction.amountMinor).toBe(5000);
  expect(correction.idempotencyKey).toBe(feeRestatementKeyOf("o1", 0.15));
  expect(result.written).toContain(feeRestatementKeyOf("o1", 0.15));
  // The minted fee is a fact about what was taken, and it is not rewritten by a later rate.
  expect(state().order.platformFeeMinor).toBe(10000);
  expect(state().refusals).toEqual([]);
});

it("refuses the debit whole once the seller has been paid out, and records why", async () => {
  reset({}, paidOutRows());
  const result = await syncSellerLedgerForOrder("o1");

  // No correction row: the wallet holds nothing to take it from.
  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
  expect(result.written).not.toContain(feeRestatementKeyOf("o1", 0.15));
  // And it is recorded rather than dropped, on the key the debit would have carried.
  expect(state().refusals).toHaveLength(1);
  const refusal = state().refusals[0];
  expect(refusal.reason).toBe("fee-restated-unfunded");
  expect(refusal.entryType).toBe(SELLER_ENTRY.feeRestated);
  expect(refusal.movementKey).toBe(feeRestatementKeyOf("o1", 0.15));
  expect(refusal.amountMinor).toBe(5000);
  expect(refusal.amountUnknown).toBeFalsy();
  expect(refusal.detail).toContain("paid-out seller");
});

it("takes the debit out of a balance the seller has not withdrawn", async () => {
  // The same order, but the payout has not happened: the earning is in the wallet, so the
  // correction is money the wallet can give up.
  reset({}, [paidOutRows()[0]]);
  const result = await syncSellerLedgerForOrder("o1");

  const correction = state().rows.find((row: any) => row.entryType === SELLER_ENTRY.feeRestated);
  expect(correction).toBeDefined();
  expect(correction.amountMinor).toBe(5000);
  expect(result.refusals).toEqual([]);
});

it("writes nothing at all when the rate has not moved", async () => {
  reset({}, [], 0.1);
  const result = await syncSellerLedgerForOrder("o1");

  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
  expect(result.written).toEqual([`order:o1:earning`]);
  expect(state().refusals).toEqual([]);
});

it("does not restate a cash order's commission", async () => {
  // A cash order's commission is not a card fee, and the platform never held the money. The rate
  // change says nothing about it.
  reset({ paymentMethod: "cod", cashRemittedAt: new Date("2026-11-27T10:00:00Z"), fundsHeldBy: "platform" });
  await syncSellerLedgerForOrder("o1");

  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
});

it("does not restate an order whose fee was never recorded", async () => {
  // The fee column defaults to 0, so a fee nobody recorded and a waived commission both read 0.
  // The marker is what separates them, and a correction computed from an unknown fee would be an
  // invented figure.
  reset({ platformFeeRecordedAt: null, platformFeeMinor: 0 });
  await syncSellerLedgerForOrder("o1");

  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
  expect(state().refusals.map((row: any) => row.reason)).not.toContain("fee-restated-unfunded");
});

it("writes nothing at all when the rate cannot be read", async () => {
  // The charge falls back to the default so a buyer is never refused at the checkout. A correction
  // must not: 0.10 guessed while the setting says 0.15 writes a real credit keyed at the wrong rate
  // version, and the next working sync writes the debit back - and a seller who withdraws between
  // them makes that debit unfundable. The gap is recorded instead, on a key of its own.
  state().rateMode = "throw";
  const result = await syncSellerLedgerForOrder("o1");

  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
  expect(result.written).toEqual([`order:o1:earning`]);
  expect(state().refusals).toHaveLength(1);
  expect(state().refusals[0].reason).toBe("fee-restated-unwritable");
  expect(state().refusals[0].movementKey).toBe(`order:o1:fee_restated:rate-unknown`);
  expect(state().refusals[0].amountUnknown).toBe(true);
  expect(state().refusals[0].detail).toContain("could not be read");
});

it("writes nothing when the stored rate is not a rate this platform charges", async () => {
  // A stored 10 where 0.10 was meant is a setting somebody has to fix. Planning against it would
  // compute a correction on a rate the platform would never charge, keyed under a version of it.
  state().rateMode = "out-of-band";
  const result = await syncSellerLedgerForOrder("o1");

  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toEqual([]);
  expect(result.written).toEqual([`order:o1:earning`]);
  expect(state().refusals).toHaveLength(1);
  expect(state().refusals[0].reason).toBe("fee-restated-unwritable");
  expect(state().refusals[0].detail).toContain("not a rate this platform charges");
});

it("writes one row per rate, and a second change is measured from the first", async () => {
  // First pass at 15%: a 50.00 debit.
  await syncSellerLedgerForOrder("o1");
  const first = state().rows.find((row: any) => row.entryType === SELLER_ENTRY.feeRestated);
  expect(first.amountMinor).toBe(5000);

  // The rate goes to 20%. The fee should be 200.00; 100.00 was charged and 50.00 already taken.
  state().rate = 0.2;
  await syncSellerLedgerForOrder("o1");
  const corrections = state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated);
  expect(corrections).toHaveLength(2);
  const second = corrections.find((row: any) => row.idempotencyKey === feeRestatementKeyOf("o1", 0.2));
  expect(second.amountMinor).toBe(5000);

  // And a replay of the same rate is absorbed: still two rows, still the same figures.
  await syncSellerLedgerForOrder("o1");
  expect(state().rows.filter((row: any) => row.entryType === SELLER_ENTRY.feeRestated)).toHaveLength(2);
});
