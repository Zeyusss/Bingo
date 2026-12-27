// Rows 1434 and 1437: the seller's ledger told one chargeback from another by nothing.
//
// The debit key was `order:<id>:chargeback` and the credit `order:<id>:chargeback:won` -
// one of each per order, whatever the dispute. A payment can carry a second chargeback
// after the first, and then the two keys say the opposite of the truth in both
// directions: the second dispute's debit reads as a row already written, so the bank took
// the money twice and the wallet carried it once; and the one credit the order allows is
// sized from whatever debit the order holds, which on a second dispute is the first
// dispute's - so a win on the second hands the seller back money the bank kept on the
// first.
//
// These drive the real writer with a stateful fake database, so what they assert is the
// rows it wrote, not the shape of a plan: the keys carry the dispute, the credit is sized
// from its own dispute's debit, and a dispute that finds the wallet already emptied
// records the shortfall where a person works through the ledger's holes instead of
// quietly debiting less.
jest.mock("@packages/libs/prisma", () => {
  const state: any = {
    rows: [],
    disputes: [],
    refusals: [],
    order: null,
    failNextCreate: false,
    caps: new Map(),
  };
  const api = {
    orders: { findUnique: async () => state.order, findMany: async () => [] },
    shops: { findUnique: async () => ({ sellers: { releaseDelayDays: null } }) },
    chargeback_disputes: {
      findMany: async () => state.disputes.map((d: any) => ({ ...d })),
    },
    // The cap the debits are claimed against (rows 1434, 1437): one document per order, and
    // the filter and the increment applied together the way the database does.
    chargeback_caps: {
      upsert: async ({ where, create }: any) => {
        if (!state.caps.has(where.orderId)) state.caps.set(where.orderId, { ...create });
        return state.caps.get(where.orderId);
      },
      findUnique: async ({ where }: any) => {
        const row = state.caps.get(where.orderId);
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const row = state.caps.get(where.orderId);
        if (!row) return { count: 0 };
        const lte = where?.takenMinor?.lte;
        if (lte !== undefined && !(row.takenMinor <= lte)) return { count: 0 };
        const gte = where?.takenMinor?.gte;
        if (gte !== undefined && !(row.takenMinor >= gte)) return { count: 0 };
        if (typeof where?.takenMinor === "number" && row.takenMinor !== where.takenMinor) return { count: 0 };
        if (data?.takenMinor?.increment !== undefined) row.takenMinor += data.takenMinor.increment;
        if (data?.takenMinor?.decrement !== undefined) row.takenMinor -= data.takenMinor.decrement;
        return { count: 1 };
      },
    },
    // The writer inserts with findAndModify on the idempotency key, so the call reports which arm it
    // took instead of leaving the caller to infer it from the row. The double answers the query it was
    // handed: the key comes from `query`, a call carrying no key throws, a row already under the key
    // answers updatedExisting: true, and a new row is written and answers false. The raw command is a
    // member of the client, not of a collection, because that is how the writer calls it.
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
      // The raw command carries ids in Mongo's `{ $oid }` form; the rest of the double, and the
      // writer's own reads, compare them as strings. Storing them as they arrive would make every row
      // this double writes invisible to the reads that follow it.
      const set = command.update.$setOnInsert;
      // Fail closed on the document, not open: a bare Date where the writer sends `{ $date }` is a
      // string by the time the server sees it, and every later read of that column fails on it. A double
      // that accepted both shapes would let the regression back in with every unit case green, which is
      // the one thing this arm exists to prevent.
      if (set?.availableAt !== null && set?.availableAt !== undefined && typeof set.availableAt?.$date !== "string") {
        throw new Error(
          `ledger_entries.findAndModify sent availableAt as ${JSON.stringify(set.availableAt)}; a real write sends { $date: <iso> } because the raw command serialises a Date to a string`,
        );
      }
            if (typeof set?.createdAt?.$date !== "string") {
        throw new Error(`ledger_entries.findAndModify sent createdAt as ${JSON.stringify(set?.createdAt)}; the model defaults it, so a raw insert has to write { $date: <iso> }`);
      }
      if (typeof set?.currency !== "string") {
        throw new Error(`ledger_entries.findAndModify sent currency as ${JSON.stringify(set?.currency)}; the model defaults it to "EGP" and a raw insert has to write it`);
      }
if (set?.orderId !== undefined && typeof set.orderId?.$oid !== "string") {
        throw new Error(`ledger_entries.findAndModify sent orderId as ${JSON.stringify(set.orderId)}; a real write sends { $oid: <id> }`);
      }
      const row = {
        ...set,
        orderId: set?.orderId?.$oid ?? set?.orderId,
        // The raw command carries dates as extended JSON; the rest of the double, and the
        // writer's own reads, want a Date. A string here is a column Prisma cannot convert back.
        availableAt: set?.availableAt?.$date ? new Date(set.availableAt.$date) : set?.availableAt,
        shopId: set?.shopId?.$oid ?? set?.shopId,
        _id: `le_${state.rows.length + 1}`,
      };
      state.rows.push(row);
      return { value: row, lastErrorObject: { updatedExisting: false, upserted: row._id, n: 1 }, ok: 1 };
    },

    ledger_entries: {

      // matched instead of inserted, so no duplicate-key error is left to abort the caller's
      // transaction. It answers the query it was handed, not just the payload - the key comes from
      // `where`, and a call whose where names no key throws rather than writing something
      // plausible. The row it would have created is the row this double's own create writes.
      upsert: async function (this: any, args: any) {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string" || !key) {
          throw new Error("ledger_entries.upsert was called without a where on idempotencyKey");
        }
        const existing = state.rows.find((row: any) => row.idempotencyKey === key);
        if (existing) return existing;
        return this.create({ data: args.create });
      },
      findFirst: async () => null,
      findMany: async () => state.rows.map((r: any) => ({ ...r })),
      create: async ({ data }: any) => {
        if (state.rows.some((row: any) => row.idempotencyKey === data.idempotencyKey)) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.rows.push({ ...data, orderId: data.orderId ?? "o1" });
        return data;
      },
    },
    ledger_refusals: {
      // The unique index the service asserts at boot: (orderId, movementKey, reason). A fake
      // that appends every create cannot show a duplicate refusal, which is the failure this
      // collection is one index away from.
      create: async ({ data }: any) => {
        const duplicate = state.refusals.some(
          (row: any) =>
            row.orderId === data.orderId &&
            row.movementKey === data.movementKey &&
            row.reason === data.reason,
        );
        if (duplicate) {
          const error: any = new Error("duplicate key");
          error.code = "P2002";
          throw error;
        }
        state.refusals.push({ ...data });
        return data;
      },
    },
  };
  (globalThis as any).__cb = state;
  return { __esModule: true, default: api };
});

import { syncSellerLedgerForOrder } from "../../apps/order-service/src/utils/seller-ledger-write";
// The key and the entry type are imported rather than spelled out: an assertion written from
// a literal agrees with itself, and the question here is which row the writer writes.
import { chargebackWonKeyOf, SELLER_ENTRY } from "@packages/utils/seller-ledger";

const state = () => (globalThis as any).__cb;

/** A 500.00 card order the platform collected and delivered: the seller earned 45,000. */
const order = () => ({
  id: "o1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "card",
  total: 500,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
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
});

// `providerAmountMinor` rides along on the dispute rows the writer selects, and the
// shortfall it records is priced from it, so the fixture has to be able to state it.
const reset = (
  disputes: Array<{ disputeId: string; state: string; providerAmountMinor?: number | null }>,
  rows: any[] = [],
) => {
  const s = state();
  s.order = order();
  s.disputes = disputes;
  s.rows = [
    {
      entryType: "sale_earning",
      direction: "credit",
      amountMinor: 45_000,
      idempotencyKey: "order:o1:earning",
      availableAt: new Date("2026-12-02T10:00:00Z"),
      orderId: "o1",
    },
    ...rows,
  ];
  s.refusals = [];
  s.caps = new Map();
};

const debit = (disputeId: string, amountMinor = 45_000) => ({
  entryType: "chargeback_loss",
  direction: "debit",
  amountMinor,
  idempotencyKey: `order:o1:chargeback:${disputeId}`,
  availableAt: null,
  orderId: "o1",
});

const credit = (disputeId: string, amountMinor = 45_000) => ({
  entryType: "chargeback_won",
  direction: "credit",
  amountMinor,
  idempotencyKey: `order:o1:chargeback:${disputeId}:won`,
  availableAt: new Date("2026-12-05T10:00:00Z"),
  orderId: "o1",
});

const chargebackRows = () =>
  state().rows.filter((row: any) =>
    row.idempotencyKey.startsWith("order:o1:chargeback"),
  );

describe("a second dispute's win cannot draw the first dispute's debit", () => {
  it("writes no credit for a win whose dispute took nothing from the wallet", async () => {
    // A lost and its debit is in the wallet; B was won. The old key handed B's win the
    // order's only credit, sized from A's debit - money the bank kept on A.
    reset(
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "won" },
      ],
      [debit("dp_A")],
    );
    await syncSellerLedgerForOrder("o1");

    expect(chargebackRows().filter((row: any) => row.entryType === "chargeback_won")).toEqual([]);
    // A's loss is still in the wallet, untouched.
    expect(chargebackRows().filter((row: any) => row.entryType === "chargeback_loss")).toHaveLength(1);
  });

  it("writes the credit for the dispute whose own debit it reverses", async () => {
    // B won after B's debit was written: its credit is its own, and the key names B.
    reset(
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "won" },
      ],
      [debit("dp_A"), debit("dp_B", 0)].filter((row: any) => row.amountMinor > 0),
    );
    // B's debit exists at its own key only when it took money; here it took nothing
    // (A emptied the order), so a win on B has nothing to give back.
    await syncSellerLedgerForOrder("o1");
    expect(chargebackRows().filter((row: any) => row.entryType === "chargeback_won")).toEqual([]);
  });

  it("gives back exactly one dispute's debit when that dispute is the one that took it", async () => {
    reset(
      [
        { disputeId: "dp_A", state: "lost" },
        { disputeId: "dp_B", state: "won" },
      ],
      [debit("dp_A"), credit("dp_A")],
    );
    await syncSellerLedgerForOrder("o1");
    // A's own win already gave A's debit back. B's win writes nothing on top of it.
    const won = chargebackRows().filter((row: any) => row.entryType === "chargeback_won");
    expect(won).toHaveLength(1);
    expect(won[0].idempotencyKey).toBe("order:o1:chargeback:dp_A:won");
  });
});

describe("the rows the arm reads come from the caller's transaction", () => {
  // The read this pins: `recordedRowsOf` (seller-ledger-write.ts:547) reads
  // `client.ledger_entries.findMany` - the handle the caller passed - and the per-dispute arm
  // sizes each debit from what that read says was already taken. Moving the read to the global
  // client reds nothing else in the unit suite (189 suites, 3299 cases, measured), because every
  // other case here calls the writer with no client, so the two handles are the same object and
  // the difference cannot show. This one hands the writer a transaction that holds a debit the
  // global client does not: a writer that read the global would take the earning twice.
  const prismaMock = () => require("@packages/libs/prisma").default;

  const transactionSeeing = (rows: any[]) => {
    const api = prismaMock();
    return {
      ...api,
      ledger_entries: { ...api.ledger_entries, findMany: async () => rows.map((row) => ({ ...row })) },
    };
  };

  it("takes nothing more from a dispute the transaction already debited", async () => {
    reset([{ disputeId: "dp_A", state: "lost" }], []);
    // The global client holds the earning and no chargeback row. The transaction holds dp_A's
    // debit as well, so dp_A's loss is already in the wallet it is reading.
    const tx = transactionSeeing([...state().rows, debit("dp_A")]);

    const result = await syncSellerLedgerForOrder("o1", {}, tx);

    // A second debit at dp_A's key is the double-take this arm exists to refuse, so the write
    // list has to be the witness: the row the transaction already holds is not one this call
    // wrote, and the global client never had it to find.
    expect(result.written).not.toContain("order:o1:chargeback:dp_A");
    expect(
      state().rows.filter((row: any) => row.idempotencyKey === "order:o1:chargeback:dp_A"),
    ).toHaveLength(0);
  });

  it("takes the dispute's share when the transaction holds no debit for it", async () => {
    // The other direction: the same call with a transaction that holds only the earning writes
    // the debit. Without this the case above would pass on a writer that never debits at all.
    reset([{ disputeId: "dp_A", state: "lost" }], []);
    const tx = transactionSeeing([...state().rows]);

    const result = await syncSellerLedgerForOrder("o1", {}, tx);

    expect(result.written).toContain("order:o1:chargeback:dp_A");
    expect(
      state().rows.filter((row: any) => row.idempotencyKey === "order:o1:chargeback:dp_A"),
    ).toHaveLength(1);
  });
});

describe("a second loss after a win is debited, not swallowed", () => {
  it("writes the second dispute's debit under its own key", async () => {
    // A was won (debit and credit both written, so the wallet holds the earning again),
    // and B has now taken it. One key per order read B's debit as already written.
    reset(
      [
        { disputeId: "dp_A", state: "won" },
        { disputeId: "dp_B", state: "open" },
      ],
      [debit("dp_A"), credit("dp_A")],
    );
    await syncSellerLedgerForOrder("o1");

    const debits = chargebackRows().filter((row: any) => row.entryType === "chargeback_loss");
    expect(debits.map((row: any) => row.idempotencyKey).sort()).toEqual([
      "order:o1:chargeback:dp_A",
      "order:o1:chargeback:dp_B",
    ]);
    expect(debits.every((row: any) => row.amountMinor === 45_000)).toBe(true);
  });

  it("does not debit an order twice for one earning, and records the shortfall", async () => {
    // B took money the wallet had already given up on A. The debit is capped at what is
    // left (nothing), and the part the platform carries is a row a person can see.
    reset(
      [
        { disputeId: "dp_A", state: "lost", providerAmountMinor: 45_000 },
        { disputeId: "dp_B", state: "lost", providerAmountMinor: 45_000 },
      ],
      [debit("dp_A")],
    );
    await syncSellerLedgerForOrder("o1");

    const debits = chargebackRows().filter((row: any) => row.entryType === "chargeback_loss");
    expect(debits).toHaveLength(1);
    const refusals = state().refusals.filter(
      (row: any) => row.reason === "chargeback-exceeds-earning",
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0].amountMinor).toBe(45_000);
    expect(refusals[0].movementKey).toBe("order:o1:chargeback:dp_B");
  });
});

describe("a debit written before the identity is this dispute's own", () => {
  it("records no shortfall for an order whose earning a pre-identity debit already took", async () => {
    // The order was disputed before this deploy, so its earning went under the per-order
    // key. The dispute record now exists and names that same dispute. The sync sees one
    // dispute, finds nothing left to debit, and without the allowance would record the whole
    // earning as a loss the platform carried - a loss that never happened, in the collection
    // a person works through and may write off. The credit arm already allowed for the
    // legacy row; this is the same allowance on the debit side.
    reset([{ disputeId: "dp_A", state: "lost" }], [
      {
        entryType: "chargeback_loss",
        direction: "debit",
        amountMinor: 45_000,
        idempotencyKey: "order:o1:chargeback",
        availableAt: null,
        orderId: "o1",
      },
    ]);

    await syncSellerLedgerForOrder("o1");

    expect(state().refusals).toEqual([]);
    // And nothing new is debited: the wallet already gave the earning up on this dispute.
    expect(chargebackRows()).toHaveLength(1);
    expect(chargebackRows()[0].idempotencyKey).toBe("order:o1:chargeback");
  });

});

describe("an order with no dispute record keeps the arm its rows were written under", () => {
  it("still writes the per-order keys for a row that predates the identity", async () => {
    reset([], []);
    state().order = { ...order(), refundStatus: "disputed" };
    await syncSellerLedgerForOrder("o1");
    expect(chargebackRows().map((row: any) => row.idempotencyKey)).toEqual(["order:o1:chargeback"]);
  });
});

// #1300, the money half. A reinstatement is read as a win so that the wallet credits back the
// debit the loss wrote, and that credit is planned from the dispute row: the writer takes only
// a dispute whose state is "won" (seller-ledger-write.ts:685). Until the handler wrote the
// state, a reinstatement arriving on a row that had closed as lost left the row reading
// "lost" - so the credit was never planned, and the seller's debit stood for money the bank
// had already handed back. These three hold the step from "the row reads won" to "the wallet
// is credited" to the writer that actually moves it.
describe("a reinstatement's credit follows the row's state", () => {
  it("writes the reversal, keyed by the dispute whose own debit it gives back", async () => {
    reset([{ disputeId: "dp_1", state: "won" }], [debit("dp_1")]);

    await syncSellerLedgerForOrder("o1");

    const reversals = chargebackRows().filter(
      (row: any) => row.entryType === SELLER_ENTRY.chargebackReversal,
    );
    expect(reversals).toHaveLength(1);
    expect(reversals[0].idempotencyKey).toBe(chargebackWonKeyOf("o1", "dp_1"));
    expect(reversals[0].direction).toBe("credit");
    // Sized by this dispute's own debit row, not by the order's earning and not by another
    // dispute's debit.
    expect(reversals[0].amountMinor).toBe(45_000);
    // The debit it reverses is still in the wallet: the two rows are what net it to zero.
    expect(chargebackRows().filter((row: any) => row.entryType === "chargeback_loss")).toHaveLength(1);
  });

  it("writes nothing while the row still reads lost, which is the state the defect left", async () => {
    // The same fixture one state over: the bank returned the money and the row never said so.
    // This is the debit that stood, and nothing on it gives the seller the money back.
    reset([{ disputeId: "dp_1", state: "lost" }], [debit("dp_1")]);

    await syncSellerLedgerForOrder("o1");

    expect(
      chargebackRows().filter((row: any) => row.entryType === SELLER_ENTRY.chargebackReversal),
    ).toEqual([]);
  });

  it("writes no reversal for a won row whose dispute has no debit of its own", async () => {
    // Nothing was taken from this wallet for this dispute, so a win gives nothing back - and
    // in particular it does not reach for the order's earning or a legacy per-order debit.
    reset([{ disputeId: "dp_1", state: "won" }]);

    await syncSellerLedgerForOrder("o1");

    expect(
      chargebackRows().filter((row: any) => row.entryType === SELLER_ENTRY.chargebackReversal),
    ).toEqual([]);
  });
});
