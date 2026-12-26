// The one writer of an order's committed refund figure, and the two refusals it exists for.
//
// The row's finding: eleven statements across five files write `refundedMinor`, five of them
// lowering arithmetic and six absolute sets, and each absolute set is safe only because its own
// `where` carries a claim. A claim about a clause is not a property of the figure, and the static
// scan that was meant to read these writes cannot judge a value at all.
//
// So the check moved to the write: a figure below the money that actually moved is refused with no
// argument, and a figure below the row's own is refused unless the caller states the floor it is
// lowering to and that floor is the settled marker this writer reads. The second rule is why a
// permission bit would not do - five of the eleven writes lower legitimately, so a sixth site
// copying one of them would inherit a flag without inheriting the reasoning. A floor has to match
// the row, and a copied number does not.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {}, order_events: {}, ledger_entries: {} } }));

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { writeRefundedMinor } from "../../apps/order-service/src/utils/refunded-minor-write";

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
  return { handle, writes };
};

const CLAIM = { refundStatus: "manual_pending" };

describe("a lowering write of refundedMinor", () => {
  it("is refused without a floor, and writes nothing at all", async () => {
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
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
    // The caller's claim is preserved verbatim, and the figures the writer read are added to it so
    // a row that moved between the read and the write matches nothing.
    expect(writes[0].where).toMatchObject({ id: "o1", refundStatus: "manual_pending", refundedMinor: 50000 });
  });

  it("is refused when the floor it states is not the row's settled marker", async () => {
    // The failure a permission bit cannot catch: a sibling's floor carried into a site where the
    // row holds a different marker. The number is plausible and the claim is false.
    const { handle, writes } = transaction(row({ refundedMinor: 50000, refundSettledMinor: 10000 }));

    const result = await writeRefundedMinor({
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
      tx: handle,
      orderId: "o1",
      where: CLAIM,
      value: null,
    });
    expect(refused).toMatchObject({ ok: false, reason: "lowered_without_a_floor" });
    expect(writes).toEqual([]);

    const allowed = await writeRefundedMinor({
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
    expect(writes[0].where).toMatchObject({ id: "o1", refundedMinor: 50000 });
    expect(Object.keys(writes[0].where)).toEqual(
      expect.arrayContaining(["refundedMinor", "refundSettledMinor", "refundStatus"]),
    );
  });

  it("refuses an order that is not there, having judged nothing", async () => {
    const { handle, writes } = transaction(null);

    const result = await writeRefundedMinor({ tx: handle, orderId: "missing", value: 100, atLeastMinor: 0 });

    expect(result).toEqual({ ok: false, reason: "order_missing" });
    expect(writes).toEqual([]);
  });
});
