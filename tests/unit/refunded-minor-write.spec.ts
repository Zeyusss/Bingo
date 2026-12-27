// The one writer of an order's committed refund figure, and the two refusals it exists for.
//
// The row's finding: the column has many writers and no single one of them, and each site's safety
// is a claim in its own `where`. A claim about a clause is not a property of the figure, and the
// static scan that was meant to read these writes cannot judge a value at all.
//
// So the check moved to the write: a figure below the money that actually moved is refused with no
// argument, and a figure below the row's own is refused unless the caller states the floor it is
// lowering to and that floor is the settled marker this writer reads. The second rule is why a
// permission bit would not do - several sites lower legitimately, so the next one copying any of
// them would inherit a flag without inheriting the reasoning. A floor has to match the row, and a
// copied number does not.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {}, order_events: {}, ledger_entries: {} } }));

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { writeRefundedMinor } from "../../apps/order-service/src/utils/refunded-minor-write";
import type { Prisma } from "@prisma/client";
import { sameNumberAsRead } from "../../apps/order-service/src/utils/order-refund-record";

const row = (over: Record<string, any> = {}) => ({
  refundedMinor: 50000,
  refundSettledMinor: 0,
  ...over,
});

const transaction = (fresh: any, count = 1) => {
  const writes: any[] = [];
  const handle = asTransactionHandle({
    orders: {
      findUnique: jest.fn(async () => fresh),
      updateMany: jest.fn(async (args: any) => {
        writes.push(args);
        return { count };
      }),
    },
  });
  // The writer takes a `Prisma.TransactionClient`, so the double is cast to it rather than the
  // annotation being weakened to `any`: the annotation is what makes every write through this
  // handle checked against the real client, and a double that cannot satisfy it is the double's
  // problem.
  return { handle: handle as unknown as Prisma.TransactionClient, writes };
};

const CLAIM = { refundStatus: "manual_pending" };

describe("a lowering write of refundedMinor", () => {
  it("is refused without a floor, and writes nothing at all", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      data: { refundStatus: null },
      value: 20000,
    });

    expect(result).toMatchObject({ ok: false, reason: "lowered_without_a_floor", previousMinor: 50000 });
    // Not "the throw happened": the row is untouched. A refusal that leaves a partial write behind
    // is the failure the compare-and-set exists to prevent, so the assertion looks at the writes.
    expect(writes).toEqual([]);
    expect(handle.orders.updateMany).not.toHaveBeenCalled();
  });

  it("succeeds when the floor it states is the settled marker the row holds", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      data: { refundStatus: null },
      value: 20000,
      atLeastMinor: 10000,
    });

    expect(result).toMatchObject({ ok: true, previousMinor: 50000, writtenMinor: 20000, lowered: true });
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toEqual({ refundStatus: null, refundedMinor: 20000 });
    // The caller's claim is preserved verbatim as one arm, and the figures the writer read are arms
    // of their own, so a row that moved between the read and the write matches nothing.
    expect(writes[0].where).toEqual({
      id: "o1",
      AND: [
        sameNumberAsRead("refundedMinor", 50000),
        sameNumberAsRead("refundSettledMinor", 10000),
        // The claim the caller stated. On a row that did not move it is the same clause as the
        // first pin, and it repeats rather than replaces: the arm is asserted because the shape is
        // the thing being pinned, and a writer that dropped it would leave a site's claim unpinned.
        sameNumberAsRead("refundedMinor", 50000),
        CLAIM,
      ],
    });
  });

  it("is refused when the floor it states is not the row's settled marker", async () => {
    // The failure a permission bit cannot catch: a sibling's floor carried into a site where the
    // row holds a different marker. The number is plausible and the claim is false.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: 20000,
      atLeastMinor: 30000,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "floor_is_not_the_settled_marker",
      settledMinor: 10000,
      statedFloorMinor: 30000,
    });
    expect(writes).toEqual([]);
  });

  it("is refused below the money that moved, even with the floor stated correctly", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: 5000,
      atLeastMinor: 10000,
    });

    expect(result).toMatchObject({ ok: false, reason: "below_money_that_moved", settledMinor: 10000 });
    expect(writes).toEqual([]);
  });
});

describe("a write that does not lower the figure", () => {
  it("succeeds with no floor, which is the common case", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 10000, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      data: { refundStatus: "refunded" },
      value: 50000,
    });

    expect(result).toMatchObject({ ok: true, previousMinor: 10000, writtenMinor: 50000, lowered: false });
    expect(writes[0].data).toEqual({ refundStatus: "refunded", refundedMinor: 50000 });
  });

  it("treats a cleared column as the write to zero it is, and judges it as a lowering", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    const refused = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: null,
    });
    expect(refused).toMatchObject({ ok: false, reason: "lowered_without_a_floor" });
    expect(writes).toEqual([]);

    const allowed = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: null,
      atLeastMinor: 0,
    });
    expect(allowed).toMatchObject({ ok: true, writtenMinor: null, lowered: true });
    expect(writes[0].data).toEqual({ refundedMinor: null });
  });
});

describe("a row that moves between the read and the write", () => {
  it("is refused rather than overwritten", async () => {
    // The whole reason for the read-and-set shape: the update is a compare-and-set on the figures
    // the read returned, so a write landing in between makes it match nothing.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }), 0);

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: 20000,
      atLeastMinor: 10000,
    });

    expect(result).toMatchObject({ ok: false, reason: "conflict", previousMinor: 50000 });
    expect(writes).toHaveLength(1);
    // The claim it lost on names both figures it was priced from, so the caller can say which
    // number moved rather than "something changed".
    expect(writes[0].where).toEqual({
      id: "o1",
      AND: [
        sameNumberAsRead("refundedMinor", 50000),
        sameNumberAsRead("refundSettledMinor", 10000),
        // The claim the caller stated. On a row that did not move it is the same clause as the
        // first pin, and it repeats rather than replaces: the arm is asserted because the shape is
        // the thing being pinned, and a writer that dropped it would leave a site's claim unpinned.
        sameNumberAsRead("refundedMinor", 50000),
        CLAIM,
      ],
    });
  });

  it("keeps both pins when both figures were absent at the read", async () => {
    // The absent-figure arm. An absent figure is an `{ OR: [...] }` term, so a writer that spreads
    // both pins into one object keeps only the second: the pin on `refundedMinor` disappears, and a
    // concurrent write that sets the figure matches this where and is overwritten. Asserted through
    // the call's own argument, because the shape is the thing being pinned.
    const { handle } = transaction(row({ refundedMinor: null, refundSettledMinor: null }));

    const result = await writeRefundedMinor({ expectMinor: null, tx: handle, orderId: "o1", value: 50000 });

    expect(result).toMatchObject({ ok: true, previousMinor: 0, writtenMinor: 50000, lowered: false });
    expect(handle.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "o1",
        // Both figures absent, and the caller's claim is the third absent arm: `null` is a claim
        // like any other, and it is pinned the same way the writer pins what it read.
        AND: [
          sameNumberAsRead("refundedMinor", null),
          sameNumberAsRead("refundSettledMinor", null),
          sameNumberAsRead("refundedMinor", null),
        ],
      },
      data: { refundedMinor: 50000 },
    });
  });

  it("refuses a caller whose own claim names a figure this writer pins, and writes nothing", async () => {
    // The caller-names-a-figure arm. Three of the eleven sites PR 2 routes carry `refundedMinor` in
    // their own where. Inside the AND list such a claim can only agree with the pin, which is
    // redundant, or disagree, which makes a write that never matches and reads as a conflict nobody
    // can clear - so it is refused by name instead, which is what tells PR 2 to drop the field
    // rather than leave a redundant conjunct behind.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: { refundedMinor: 0, refundSettledMinor: 0 },
      value: 50000,
    });

    // Both fields, so narrowing the refusal to one of them is caught rather than passing quietly.
    expect(result).toMatchObject({
      ok: false,
      reason: "where_names_a_figure",
      namedFields: ["refundedMinor", "refundSettledMinor"],
    });
    expect(writes).toEqual([]);
    expect(handle.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a caller who nests the figure inside its own AND clause", async () => {
    // The refusal reads through a top-level `AND`, because a nested clause would otherwise go out as
    // a third conjunct that can never match: it fails closed, but it answers `conflict` and tells
    // the caller nothing about why.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      where: { AND: [{ refundedMinor: 0 }] },
      value: 50000,
    });

    expect(result).toMatchObject({ ok: false, reason: "where_names_a_figure", namedFields: ["refundedMinor"] });
    expect(writes).toEqual([]);
  });

  it.each([
    ["a plain figure", 50000],
    ["a set operator", { set: 50000 }],
    ["an increment, which is what the record write itself uses", { increment: 40000 }],
    ["a value that is not a number at all", "50000"],
  ])("refuses a call whose data writes the settled marker, given %s", async (_label, marker) => {
    // Rule 1 compares the figure with the marker the row held at the read, so a call that writes
    // the marker through `data` leaves the row below the money that moved. Refused by name, so an
    // operator shape cannot slip through a read of the value: `Number({ increment })` is NaN and
    // every comparison against it is false.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      value: 20000,
      atLeastMinor: 10000,
      data: { refundSettledMinor: marker as any },
    });

    expect(result).toMatchObject({ ok: false, reason: "data_names_the_marker" });
    expect(writes).toEqual([]);
    expect(handle.orders.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["an operator object", { increment: 1 }],
    ["a string", "abc"],
  ])("refuses a figure that is %s, rather than writing NaN through the guard", async (_label, value) => {
    // `Number()` coerces both of these to NaN, and every comparison against NaN is false, so a
    // value-shaped rule passes them and the write lands a figure no rule judged. Refused by name.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({ expectMinor: 50000, tx: handle, orderId: "o1", value: value as any });

    expect(result).toMatchObject({ ok: false, reason: "value_is_not_a_figure" });
    expect(writes).toEqual([]);
  });

  it.each([
    ["an operator object", { increment: 1 }],
    ["a string", "abc"],
  ])("refuses a floor that is %s", async (_label, floor) => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      value: 20000,
      atLeastMinor: floor as any,
    });

    expect(result).toMatchObject({ ok: false, reason: "floor_is_not_a_figure" });
    expect(writes).toEqual([]);
  });

  it.each([
    ["a set operator landing on the figure", { set: 50000 }],
    ["an increment of zero", { increment: 0 }],
  ])("refuses the marker written as %s, even though it would land on the figure", async (_label, marker) => {
    // The allowance is a plain finite number equal to the figure, and nothing else: an operator's
    // landed value is not knowable from the argument, which is the shape this whole class started
    // from. Judging it would mean evaluating it.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      value: 50000,
      data: { refundSettledMinor: marker as any },
    });

    expect(result).toMatchObject({ ok: false, reason: "data_names_the_marker" });
    expect(writes).toEqual([]);
  });

  it("refuses a marker that rounds to the figure but is not the figure", async () => {
    // The allowance is equality, not "rounds to": a marker written as 20000.4 beside a figure of
    // 20000 leaves the row 0.4 below its marker, through the branch whose whole purpose is to leave
    // it at the floor. Prisma does not reject a Float for that column, so the guard has to.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      value: 20000,
      atLeastMinor: 10000,
      data: { refundSettledMinor: 20000.4 },
    });

    expect(result).toMatchObject({ ok: false, reason: "data_names_the_marker" });
    expect(writes).toEqual([]);
  });

  it("writes when the same call sets the marker to the figure it writes, which is a routed arm's shape", async () => {
    // The one shape allowed through: the marker set to the figure leaves the row at rule 1's floor,
    // not below it. `providerRefundWrite` writes exactly this, and clearing the marker through
    // `data: null` must keep working too.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
      expectMinor: 50000,
      tx: handle,
      orderId: "o1",
      value: 50000,
      data: { refundSettledMinor: 50000 },
    });
    expect(result).toMatchObject({ ok: true, writtenMinor: 50000 });
    expect(writes).toHaveLength(1);

    const cleared = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));
    const clearedResult = await writeRefundedMinor({
      expectMinor: 50000,
      tx: cleared.handle,
      orderId: "o1",
      value: 50000,
      data: { refundSettledMinor: null },
    });
    expect(clearedResult).toMatchObject({ ok: true });
    expect(cleared.writes).toHaveLength(1);
  });

  it("keeps a caller's claim that names no figure as an arm of the same AND list", async () => {
    // The other side of that refusal: a claim about anything else is combined, never spread beside
    // the pins, so nothing in the object can override what the writer read.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    await writeRefundedMinor({ expectMinor: 50000, tx: handle, orderId: "o1", where: CLAIM, value: 50000 });

    expect(writes[0].where).toEqual({
      id: "o1",
      AND: [
        sameNumberAsRead("refundedMinor", 50000),
        sameNumberAsRead("refundSettledMinor", 0),
        sameNumberAsRead("refundedMinor", 50000),
        CLAIM,
      ],
    });
    expect(Object.keys(writes[0].where).sort()).toEqual(["AND", "id"]);
  });

  it("refuses an order that is not there, having judged nothing", async () => {
    const { handle, writes } = transaction(null);

    const result = await writeRefundedMinor({ expectMinor: 50000, tx: handle, orderId: "missing", value: 100, atLeastMinor: 0 });

    expect(result).toEqual({ ok: false, reason: "order_missing" });
    expect(writes).toEqual([]);
  });

describe("the figure the caller priced from", () => {
  it("pins it in the same AND list, so the write lands only on the row the caller read", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      tx: handle,
      orderId: "o1",
      expectMinor: 40000,
      value: 55000,
    });

    // The claim is a conjunct of the same list, not a second key beside it: a caller's clause can
    // narrow this write and never replace the figures it was priced from. It is stated even when it
    // repeats the writer's own read - the duplicate narrows nothing and hides nothing, and the
    // alternative is a test on the value, which is the shape this file argues against.
    expect(writes[0].where).toEqual({
      id: "o1",
      AND: [
        sameNumberAsRead("refundedMinor", 50000),
        sameNumberAsRead("refundSettledMinor", 0),
        sameNumberAsRead("refundedMinor", 40000),
      ],
    });
    expect(result).toMatchObject({ ok: true });
  });

  it("refuses a claim that is not a figure, rather than pinning NaN", async () => {
    // `sameNumberAsRead` throws on a shape that is not a finite number, and a writer that throws
    // answers 500 where the caller needs a refusal it can read.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      tx: handle,
      orderId: "o1",
      expectMinor: Number.NaN,
      value: 50000,
    });

    expect(result).toMatchObject({ ok: false, reason: "claim_is_not_a_figure" });
    expect(writes).toEqual([]);
  });

  it("pins an absent claim as the unset-or-null clause, the way the sites spelled it", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: null, refundSettledMinor: 0 }));

    const result = await writeRefundedMinor({
      tx: handle,
      orderId: "o1",
      expectMinor: null,
      value: 5000,
    });

    expect(writes[0].where.AND).toEqual([
      sameNumberAsRead("refundedMinor", null),
      sameNumberAsRead("refundSettledMinor", 0),
      sameNumberAsRead("refundedMinor", null),
    ]);
    expect(result).toMatchObject({ ok: true });
  });
});
});
