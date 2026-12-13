import { planFeeRepair, splitSessionFee } from "../../packages/utils/platform-fee";
import {
  UNPRICED_NAMED_LIMIT,
  orphanedFeeWhere,
  orphanedFeeWriteWhere,
  sessionSplitRowsWhere,
  unpricedPopulationLine,
  unpricedRowLabel,
  unpricedRowsOf,
} from "../../apps/order-service/src/utils/platform-fee-repair-filters";

// A repair recomputes a fee that the checkout failed to write. Two things have to be true
// of it or it is worse than leaving the row alone: the number must be the one the charge
// actually took, and the split must be the one the live path would have written. The
// intent is a plain object here - the repair's arithmetic never needs the network.
const rows = [
  { id: "o1", total: 100, discountAmount: 0 },
  { id: "o2", total: 100, discountAmount: 0 },
];

describe("planFeeRepair", () => {
  it("records the application fee Stripe actually took, ahead of anything stamped", () => {
    const plan = planFeeRepair(
      { application_fee_amount: 2000, metadata: { platformFeeMinor: "500" } },
      rows,
      200,
    );
    expect(plan).toMatchObject({ ok: true, feeMinor: 2000, source: "application_fee_amount" });
  });

  it("falls back to the stamped fee when the charge carries no application fee", () => {
    const plan = planFeeRepair({ metadata: { platformFeeMinor: "2000" } }, rows, 200);
    expect(plan).toMatchObject({ ok: true, feeMinor: 2000, source: "metadata" });
  });

  it("refuses to invent a fee an intent does not carry", () => {
    expect(planFeeRepair({}, rows, 200)).toEqual({ ok: false, reason: "no_fee_on_intent" });
    expect(planFeeRepair({ metadata: {} }, rows, 200)).toEqual({
      ok: false,
      reason: "no_fee_on_intent",
    });
  });

  it("records a fee of zero the intent carries, because a waived commission is a real fee", () => {
    // A rate an admin can set to 0, and Stripe reports the fee it took as 0. Reading that
    // zero as "missing" would leave a waived order unknown for good: feeUnknownForShop keeps
    // listing it and the shop never earns it, for a fee that was never owed.
    expect(planFeeRepair({ application_fee_amount: 0 }, rows, 200)).toMatchObject({
      ok: true,
      feeMinor: 0,
      source: "application_fee_amount",
    });
    expect(planFeeRepair({ metadata: { platformFeeMinor: "0" } }, rows, 200)).toMatchObject({
      ok: true,
      feeMinor: 0,
      source: "metadata",
    });
  });

  it("says the seller holds the money when the charge was a destination charge", () => {
    const plan = planFeeRepair(
      { application_fee_amount: 2000, transfer_data: { destination: "acct_1" } },
      rows,
      200,
    );
    expect(plan).toMatchObject({ ok: true, fundsHeldBy: "seller" });
    expect(planFeeRepair({ application_fee_amount: 2000 }, rows, 200)).toMatchObject({
      fundsHeldBy: "platform",
    });
  });

  it("splits the fee the way the checkout splits it, and the shares sum to the fee", () => {
    const plan = planFeeRepair({ application_fee_amount: 2001 }, rows, 200);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(2001);
    expect(plan.shares).toEqual(splitSessionFee(rows, 2001, 200));
  });
});

describe("splitSessionFee", () => {
  it("weights a row on what it was worth before its own coupon", () => {
    // The second order carried a 100 code: it is worth 200 of the fee's denominator, not
    // 100, because that is what the fee was taken from.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 100 },
      ],
      3000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 1000 },
      { id: "b", feeMinor: 2000 },
    ]);
  });

  it("weights a coupon row even when the last row's remainder would hide the mistake", () => {
    // Two rows cannot tell a correct weight from a wrong one: whatever the weights are, the
    // remainder lands on the last row and the array comes out plausible. Three rows with the
    // coupon in the middle can, and the middle row's share is the weight doing the work.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 100 },
        { id: "c", total: 100, discountAmount: 0 },
      ],
      4000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 1333 },
      { id: "b", feeMinor: 2667 },
      { id: "c", feeMinor: 0 },
    ]);
  });

  it("puts the remainder on the last row when the session total exceeds its rows", () => {
    // With the rows summing to the session total the remainder is exactly zero, so "on the
    // last row" and "on the first row" produce the same array. A session total larger than
    // its rows leaves a remainder that says which one the code does.
    const shares = splitSessionFee(
      [
        { id: "a", total: 100, discountAmount: 0 },
        { id: "b", total: 100, discountAmount: 0 },
      ],
      2000,
      300,
    );
    expect(shares).toEqual([
      { id: "a", feeMinor: 666 },
      { id: "b", feeMinor: 1334 },
    ]);
  });

  it("rebuilds the denominator from the rows when the session total is gone", () => {
    const shares = splitSessionFee(rows, 2000, 0);
    expect(shares).toEqual([
      { id: "o1", feeMinor: 1000 },
      { id: "o2", feeMinor: 1000 },
    ]);
  });

  it("puts the rounding remainder on the last row, so the shares sum to the fee", () => {
    const shares = splitSessionFee(
      [
        { id: "a", total: 33.33, discountAmount: 0 },
        { id: "b", total: 33.33, discountAmount: 0 },
        { id: "c", total: 33.34, discountAmount: 0 },
      ],
      1000,
      100,
    );
    expect(shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(1000);
  });

  it("names no share for a session with no orders", () => {
    expect(splitSessionFee([], 2000, 200)).toEqual([]);
  });
});

describe("planFeeRepair over a session that has already been paid", () => {
  // The rows the repair reads are paid orders - that is the state it runs in - and the split
  // must still account for the whole fee across them. An empty row list here is the failure
  // that matters: no shares, nothing written, and a report that looks like a guard working.
  it("gives the paid rows their shares and sums to the fee", () => {
    const paid = [
      { id: "p1", total: 500, discountAmount: 0, status: "Paid" },
      { id: "p2", total: 500, discountAmount: 0, status: "Paid" },
    ];
    const plan = planFeeRepair({ application_fee_amount: 10000 }, paid, 1000);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.shares).toEqual([
      { id: "p1", feeMinor: 5000 },
      { id: "p2", feeMinor: 5000 },
    ]);
    expect(plan.shares.reduce((sum, share) => sum + share.feeMinor, 0)).toBe(10000);
  });
});

// The split population, measured through the clause itself and then the real planFeeRepair.
//
// WHICH THING DOES THE WORK: `matches` below is a small interpreter for the shapes these where
// clauses use (AND, OR, scalar equality, null, { isSet }, { not }). It is not Mongo, and no mongod
// ran. It answers by reading the clause, so a case here fails when the clause's selection
// changes, and it says nothing about whether Prisma runs the clause. That check was done by the
// reviewer against a real mongod and is not repeated here. The exact shape of the clause is
// pinned separately in optional-column-filters.spec.ts.
type FeeRow = {
  id: string;
  sessionId: string;
  paymentIntentId: string | null;
  platformFeeMinor?: number;
  platformFeeRecordedAt?: Date | null;
  isDeleted: boolean;
  total: number;
  discountAmount: number;
};

const matches = (row: Record<string, any>, where: Record<string, any>): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === "AND") return (want as any[]).every((arm) => matches(row, arm));
    if (key === "OR") return (want as any[]).some((arm) => matches(row, arm));
    const have = row[key];
    if (want && typeof want === "object" && "isSet" in want) {
      return want.isSet ? have !== undefined : have === undefined;
    }
    if (want && typeof want === "object" && "not" in want) return have !== want.not;
    if (want === null) return have === null;
    return have === want;
  });

const order = (id: string, over: Partial<FeeRow> = {}): FeeRow => ({
  id,
  sessionId: "s1",
  paymentIntentId: "pi_1",
  platformFeeMinor: 0,
  isDeleted: false,
  total: 500,
  discountAmount: 0,
  ...over,
});
const recorded = (fee: number) => ({ platformFeeMinor: fee, platformFeeRecordedAt: new Date() });

// What the script does for one intent: the denominator is sessionSplitRowsWhere, the rows it may
// write are the candidates orphanedFeeWhere selects on that intent, each re-guarded at the write.
const repair = (db: FeeRow[], intentId: string, fee: number) => {
  const split = db.filter((row) => matches(row, sessionSplitRowsWhere("s1", intentId)));
  const preCoupon = split.reduce((sum, row) => sum + row.total + row.discountAmount, 0);
  const plan = planFeeRepair({ application_fee_amount: fee }, split, preCoupon);
  if (!plan.ok) throw new Error("no plan");
  const targets = db.filter(
    (row) => matches(row, orphanedFeeWhere("s1")) && row.paymentIntentId === intentId,
  );
  const written = plan.shares.filter((share) => {
    const row = db.find((r) => r.id === share.id)!;
    return targets.some((t) => t.id === share.id) && matches(row, orphanedFeeWriteWhere(share.id));
  });
  // The script is sequential: each pass writes before the next pass reads its denominator. Apply
  // the writes to the rows so the next call sees what the real next pass would see.
  for (const share of written) {
    const row = db.find((r) => r.id === share.id)!;
    row.platformFeeMinor = share.feeMinor;
    row.platformFeeRecordedAt = new Date();
  }
  return { denominator: split.map((r) => r.id), shares: plan.shares, written };
};

describe("the split population (clause E): the session's unrecorded rows, or rows carrying this intent", () => {
  it("two paid rows on one intent: both in, 5000 each, both written, summing to the fee", () => {
    const out = repair([order("a"), order("b")], "pi_1", 10000);
    expect(out.denominator).toEqual(["a", "b"]);
    expect(out.shares).toEqual([{ id: "a", feeMinor: 5000 }, { id: "b", feeMinor: 5000 }]);
    expect(out.written.map((w) => w.id)).toEqual(["a", "b"]);
    expect(out.written.reduce((n, w) => n + w.feeMinor, 0)).toBe(10000);
  });

  it("a survivor and a soft-deleted sibling: both in the denominator, only the survivor written, at 5000", () => {
    const out = repair([order("live"), order("gone", { isDeleted: true })], "pi_1", 10000);
    expect(out.denominator).toEqual(["live", "gone"]);
    expect(out.shares.find((s) => s.id === "live")?.feeMinor).toBe(5000);
    expect(out.written).toEqual([{ id: "live", feeMinor: 5000 }]);
  });

  it("a row recorded on an earlier intent plus an orphan on this one: the earlier row is out, the orphan gets 5000", () => {
    const earlier = order("old", { paymentIntentId: "pi_0", ...recorded(5000) });
    const out = repair([earlier, order("orphan")], "pi_1", 5000);
    expect(out.denominator).toEqual(["orphan"]);
    expect(out.written).toEqual([{ id: "orphan", feeMinor: 5000 }]);
  });

  it("an orphan plus an intent-less sibling: both in, 2500 each, only the orphan written", () => {
    const sibling = order("sib", { paymentIntentId: null });
    const out = repair([order("orphan"), sibling], "pi_1", 5000);
    expect(out.denominator).toEqual(["orphan", "sib"]);
    expect(out.shares).toEqual([{ id: "orphan", feeMinor: 2500 }, { id: "sib", feeMinor: 2500 }]);
    expect(out.written).toEqual([{ id: "orphan", feeMinor: 2500 }]);
  });

  // THE STATED LIMIT, run in the order the script runs it. The pi_1 pass writes the orphan; the
  // pi_dead pass then reads its denominator, and the orphan is now recorded and on another intent,
  // so it drops out. The row on the dead intent is written 5000, not the 2500 it had in the first
  // pass's denominator. The distribution is not what the checkout would have written, because a row
  // already recorded on one intent drops out of the other intent's denominator. Without applying
  // the first pass's writes this case would report 2500 and 2500, a state the clause cannot produce.
  it("the replacement path, passes in order: the orphan gets 2500 from pi_1, then the dead-intent row gets 5000 from pi_dead", () => {
    const db = [order("pending", { paymentIntentId: "pi_dead" }), order("orphan")];
    const live = repair(db, "pi_1", 5000);
    expect(live.denominator).toEqual(["pending", "orphan"]);
    expect(live.written).toEqual([{ id: "orphan", feeMinor: 2500 }]);
    const dead = repair(db, "pi_dead", 5000);
    expect(dead.denominator).toEqual(["pending"]);
    expect(dead.written).toEqual([{ id: "pending", feeMinor: 5000 }]);
  });

  // The case the clause exists for. The checkout's recordPlatformFee writes the shares one
  // updateMany at a time; a throw on the second leaves R1 recorded and R2 not. A guard-only
  // population gives the whole fee to R2 (10000). With the intent arm R1 stays in the
  // denominator, R2 gets 5000, and R1 is not written again.
  it("PARTIAL CHECKOUT WRITE: R1 recorded on this intent, R2 unrecorded on the same intent - R2 gets 5000, not 10000, and only R2 is written", () => {
    const r1 = order("r1", recorded(5000));
    const out = repair([r1, order("r2")], "pi_1", 10000);
    expect(out.denominator).toEqual(["r1", "r2"]);
    expect(out.shares).toEqual([{ id: "r1", feeMinor: 5000 }, { id: "r2", feeMinor: 5000 }]);
    expect(out.written).toEqual([{ id: "r2", feeMinor: 5000 }]);

    // The same db under the guard alone, to show what the intent arm is for.
    const guardOnly = [r1, order("r2")].filter((row) =>
      matches(row, { sessionId: "s1", AND: (sessionSplitRowsWhere("s1", "pi_1") as any).OR[0].AND }),
    );
    expect(guardOnly.map((r) => r.id)).toEqual(["r2"]);
  });

  it("fee-0 unrecorded rows stay selected, and a recorded row is never written again", () => {
    const zeroFee = order("z", { platformFeeMinor: 0 });
    expect(matches(zeroFee, orphanedFeeWhere("s1") as any)).toBe(true);
    const done = order("done", recorded(5000));
    expect(matches(done, orphanedFeeWhere("s1") as any)).toBe(false);
    expect(matches(done, orphanedFeeWriteWhere("done") as any)).toBe(false);
  });
});

// The repair cannot price a row with no intent, so the run names those rows and a person prices
// them. That printed line is what the operator acts on: it has to say who to ask, it has to be
// readable when the row carries nothing but its id, and its count and its list have to agree.
describe("the line the fee repair prints for rows no intent can price", () => {
  const at = new Date("2026-12-05T09:14:00.000Z");

  it("names the row, its shop, its total and the day it was placed", () => {
    expect(unpricedRowLabel({ id: "ORD-1099", shopId: "65f0a1", total: 80, createdAt: at })).toBe(
      "ORD-1099 (shop 65f0a1, 80 on 2026-12-05)",
    );
  });

  it("prints words rather than null when the row carries nothing to print", () => {
    expect(unpricedRowLabel({ id: "ORD-1" })).toBe("ORD-1 (shop unknown, no total on no date)");
    expect(
      unpricedRowLabel({ id: "ORD-2", shopId: null, total: null, createdAt: null }),
    ).toBe("ORD-2 (shop unknown, no total on no date)");
  });

  it("says there is nothing to price when the population is empty", () => {
    expect(unpricedPopulationLine([])).toBe(
      "No paid order carries a missing fee with no intent: nothing to price by hand.",
    );
  });

  // The cap is a fact here, not the constant read back: the rows and the ordinals are literal,
  // so changing the constant fails this test. A test built from UNPRICED_NAMED_LIMIT agrees with
  // whatever the constant says and pins nothing - the first version of this test was that, and
  // raising the cap to 25 left it green.
  it("names the first twenty rows when there are exactly twenty, and adds no tail", () => {
    expect(UNPRICED_NAMED_LIMIT).toBe(20);
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: `ORD-${index}`,
      shopId: "shop-1",
      total: 10,
      createdAt: at,
    }));
    const line = unpricedPopulationLine(rows);
    expect(line.startsWith("20 paid order(s) carry no recorded fee")).toBe(true);
    expect(line).toContain("ORD-0 (shop shop-1, 10 on 2026-12-05)");
    expect(line).toContain("ORD-19 (shop shop-1, 10 on 2026-12-05)");
    // The tail is the only place " more" appears; ", and " would also match the sentence that
    // follows the list ("and the order total does not answer it"), which is not a count.
    expect(line).not.toContain(" more");
  });

  it("stops naming at twenty and counts the rest, so the count and the list cannot disagree", () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      id: `ORD-${index}`,
      shopId: "shop-1",
      total: 10,
      createdAt: at,
    }));
    const line = unpricedPopulationLine(rows);
    expect(line.startsWith("21 paid order(s) carry")).toBe(true);
    expect(line).toContain("ORD-19 (");
    expect(line).not.toContain("ORD-20 (");
    expect(line).toContain(", and 1 more");
  });

  // The whole sentence, not fragments: the claim that the amount exists nowhere is the one that
  // justifies asking a person to supply it, and a fragment test leaves it invertible. Rewriting
  // "the order total does not answer it" to "the order total is a fair starting point" leaves
  // every fragment assertion above green.
  //
  // The wallet clause states its three bounds because the report's population has none of them:
  // feeUnknownForShop (seller-ledger-write.ts:1389-1393) returns zero for a shop with no ledger
  // entries and otherwise counts only rows created at or after ledgerStartOf, while this pass
  // has no date bound. A sentence that said "the wallet counts each one" would be false for
  // exactly the rows the report adds, which is the clause the reviewer refused.
  it("says, in full, that the wallet counts the row as unknown and the total does not answer it", () => {
    const rows = [{ id: "ORD-1099", shopId: "65f0a1", total: 80, createdAt: at }];
    expect(unpricedPopulationLine(rows)).toBe(
      "1 paid order(s) carry no recorded fee and no payment intent, so no intent holds their " +
        "fee and this run cannot plan them: ORD-1099 (shop 65f0a1, 80 on 2026-12-05). The " +
        "seller's wallet counts an order placed since the shop's ledger began as an unknown " +
        "fee, counts none before that, and counts none at all for a shop with no ledger " +
        "entries yet. The order total does not answer what the fee was, so each row needs a " +
        "person to price it.",
    );
  });

  // The decision the pass makes, held by a test: cash on delivery never had a fee, so it is not
  // a row to price by hand. Written as a filter inline at the print, deleting it left every gate
  // green - the sentence in the doc said COD was dropped and nothing held it.
  it("drops cash on delivery and keeps every row that could have carried a fee", () => {
    const kept = unpricedRowsOf([
      { id: "ORD-1", paymentMethod: "Credit Card" },
      { id: "ORD-2", paymentMethod: "Cash on Delivery" },
      { id: "ORD-3", paymentMethod: "COD" },
      { id: "ORD-4", paymentMethod: null },
    ]);
    expect(kept.map((row) => row.id)).toEqual(["ORD-1", "ORD-4"]);
  });
});
