// A refund the provider created as succeeded can fail minutes later, and until now nothing
// in the tree consumed refund.failed or refund.updated: the order's settled marker kept
// counting money that never arrived, and every reader that prices money-that-moved off it
// - the hand payout's own price, the seller's revenue - was wrong for that order.
//
// These cases pin the two properties the fix lives or dies on. A lowering is a claim on one
// refund id, so a replayed failure takes nothing off twice. And a refund that failed before
// it ever raised cannot raise afterwards, because the failure writes a tombstone even when
// there is no money to take off.
//
// The row store is the shared double, so the where clauses these writers send are the ones
// that decide whether a row matches: a claim dropped from a where makes the row match and
// the figure move, which is what each case's mutation is for.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import {
  lowerSettledMarkerForFailedRefund,
  raiseRefundedMinorToTotal,
  recordRefundedMinor,
  settledMarkerFor,
  settledRefundRecord,
} from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor",
    "refundSettledAt", "refundSettledIds", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
    // The failure arm recomputes the derived identity from this column, so the double has to carry
    // it: a select the schema does not know is a Prisma error, not an empty answer.
    "paymentIntentId",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const row = (over: Record<string, any> = {}) => ({
  id: "order-lower-1",
  total: 300,
  status: "Cancelled",
  refundStatus: "refunded",
  refundedMinor: 30_000,
  refundSettledMinor: 30_000,
  refundSettledAt: new Date("2026-12-01T00:00:00Z"),
  refundSettledIds: ["re_1"],
  refundFailedIds: [],
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  refundNote: null,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const install = (initial: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...initial }], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return {
    double,
    tx: double.client,
    state: {
      get row() {
        return double.rows.orders[0];
      },
    },
  };
};

const orderWrites = (double: any) =>
  double.calls.filter((call: any) => call.model === "orders" && call.op === "updateMany");

describe("a refund the provider failed after it was counted under a derived identity", () => {
  // The list names what the marker counted. When the provider named no refund at raise time the
  // entry is derived - the order or the payment, and the figure the marker stood at - and this arm
  // used to answer nothing_to_release for it, because it only knew the provider's bare id. The
  // money stayed counted, the order read as having returned more than it had, and the seller's
  // revenue was understated by that amount. The derived figure is the marker's own, which is what
  // makes it recomputable here from the row.

  it("releases a movement the sweep named by the order and the figure", async () => {
    const { state, tx } = install(
      row({ refundSettledMinor: 10_000, refundSettledIds: ["order:order-lower-1:10000"] }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: true, settledMinor: 0 });
    expect(state.row.refundSettledMinor).toBe(0);
    expect(state.row.refundSettledIds).toEqual([]);
    // The tombstone is the provider's bare id whatever grain the money was counted at, because it
    // answers whether this refund may raise again.
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("releases a movement the raise named by the payment and the figure", async () => {
    const { state, tx } = install(
      row({
        paymentIntentId: "pi_1",
        refundSettledMinor: 30_000,
        refundSettledIds: ["charge:pi_1:30000"],
      }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 30_000,
    });

    expect(lowered).toEqual({ ok: true, settledMinor: 0 });
    expect(state.row.refundSettledIds).toEqual([]);
    expect(state.row.refundSettledMinor).toBe(0);
  });

  it("lets the same figure be recorded again after a release, instead of reading it as a duplicate", async () => {
    // The second consequence of the same immovability: while a lowering could not clean a derived
    // entry, the entry survived and a later raise to that figure was skipped as a duplicate - the
    // money unrecorded while the caller was told the order was refunded. Now the release removes
    // the key, so the next movement to land that figure records it.
    const { state, tx } = install(
      row({
        refundedMinor: 10_000,
        refundSettledMinor: 10_000,
        refundSettledIds: ["order:order-lower-1:10000"],
      }),
    );

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_1", amountMinor: 10_000 });
    expect(state.row.refundSettledIds).toEqual([]);

    const raised = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      paymentIntentId: null,
      amountRefundedMinor: null,
    });

    expect(raised.ok).toBe(true);
    expect(state.row.refundSettledMinor).toBe(30_000);
    // The key names the figure the marker lands on, and it is recorded again rather than refused.
    expect(state.row.refundSettledIds).toEqual(["order:order-lower-1:30000"]);
  });
});

describe("a refund the provider failed after it was counted as settled", () => {
  it("takes its money off once, and a replayed failure takes nothing", async () => {
    // 300.00 order settled by one 100.00 refund and other money: the refund that failed is
    // worth 100.00, so the marker goes to 200.00 and stays there on the second delivery.
    const { state, tx } = install(row({ refundSettledIds: ["re_1", "re_0"] }));

    const first = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(first).toEqual({ ok: true, settledMinor: 20_000 });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundSettledIds).toEqual(["re_0"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    const replay = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    // The id is no longer in the settled list, so there is nothing to take: this is the
    // claim, and it is why a redelivery cannot subtract the same refund twice.
    expect(replay).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("writes the tombstone even when it lowers nothing, so a later raise cannot count it", async () => {
    // The refund failed before anything counted it. There is no money to take off, and the
    // row still has to say the refund is dead: without the tombstone the next raise would
    // count money the provider never sent.
    const { state, tx } = install(
      row({ refundedMinor: 20_000, refundSettledIds: ["re_0"], refundSettledMinor: 20_000 }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    // The raise that would have counted it is refused, and the figure it would have raised
    // is untouched. This is the mutation's target: drop the failed-id clause from the raise's
    // where and the row matches, taking the order to its total over a refund that failed.
    const raised = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      refundIds: ["re_1"],
    });
    expect(raised).toEqual({ ok: false, reason: "conflict" });
    expect(state.row.refundedMinor).toBe(20_000);
    expect(state.row.refundSettledMinor).toBe(20_000);
  });

  it("tombstones one refund without blocking another", async () => {
    // The tombstone is per refund. A failure of re_1 says nothing about re_2, which is a
    // different refund of the same order.
    const { state, tx } = install(row({ refundedMinor: 20_000, refundSettledMinor: 20_000, refundSettledIds: ["re_1"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_1", amountMinor: 10_000 });
    const raised = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      refundIds: ["re_2"],
    });

    expect(raised).toEqual({ ok: true, refundedTotal: 30_000 });
    expect(state.row.refundSettledIds).toEqual(["re_2"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("lowers two refunds of the same amount once each", async () => {
    const { state, tx } = install(row({ refundSettledIds: ["re_1", "re_2"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_1", amountMinor: 10_000 });
    expect(state.row.refundSettledMinor).toBe(20_000);

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_2", amountMinor: 10_000 });
    expect(state.row.refundSettledMinor).toBe(10_000);
    expect(state.row.refundFailedIds).toEqual(["re_1", "re_2"]);
  });

  it("floors at zero rather than going negative", async () => {
    // The marker holds less than the refund was worth - a partial that was already lowered,
    // or a row whose marker never reached the refund's amount. Subtracting the refund would
    // read a negative settled figure, which every reader prices as money back twice.
    const { state, tx } = install(row({ refundedMinor: 5_000, refundSettledMinor: 5_000, refundSettledIds: ["re_1"] }));

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: true, settledMinor: 0 });
    expect(state.row.refundSettledMinor).toBe(0);
  });

  it("never lowers a marker that predates the id lists", async () => {
    // The row was written before the lists existed, so its empty settled list says "money I
    // cannot name" rather than "no money". A failure must not be read as a licence to lower
    // it, and the refusal is what the caller logs.
    const { state, tx, double } = install(
      row({ refundSettledIds: undefined, refundFailedIds: undefined }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(30_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
    // The only write is the tombstone: no figure was touched on a row whose list cannot say
    // what it counted.
    const writes = orderWrites(double);
    expect(writes).toHaveLength(1);
    expect(writes[0].args.data.refundSettledMinor).toBeUndefined();
  });

  it("writes only the tombstone when there is nothing to take off", async () => {
    const { double, tx, state } = install(row({ refundSettledIds: ["re_0"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_9", amountMinor: 1_000 });

    const writes = orderWrites(double);
    expect(writes).toHaveLength(1);
    expect(writes[0].args.data).toEqual({
      // A single id pushes as a value; Prisma takes either shape.
      refundFailedIds: { push: "re_9" },
      updatedAt: expect.any(Date),
    });
  });
});

describe("a refund recorded with its id, then failed", () => {
  it("leaves the row where it started, and refuses to count the refund again", async () => {
    // The whole path in one row: the raise records the money and names the refund in the same
    // write, the failure takes that money back off, and a later raise of the same refund is
    // refused because the tombstone is on the row. Net zero, once, in both directions.
    const { state, tx } = install(
      row({ refundStatus: "pending", refundedMinor: 0, refundSettledMinor: null, refundSettledIds: [] }),
    );

    const recorded = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 10_000,
      orderTotalMinor: 30_000,
      moneyMoved: true,
      refundId: "re_1",
    });
    expect(recorded).toEqual({ ok: true, refundedTotal: 10_000, overTotal: false });
    expect(state.row.refundSettledMinor).toBe(10_000);
    expect(state.row.refundSettledIds).toEqual(["re_1"]);

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(lowered).toEqual({ ok: true, settledMinor: 0 });
    expect(state.row.refundSettledMinor).toBe(0);
    expect(state.row.refundSettledIds).toEqual([]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    // The same refund cannot be counted again: the raise's refusal is the failed list, not the
    // figure, because a refusal on the figure would block a legitimate later refund.
    const again = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 10_000,
      orderTotalMinor: 30_000,
      moneyMoved: true,
      refundId: "re_1",
    });
    expect(again).toEqual({
      ok: false,
      reason: "conflict",
      alreadyRefunded: 10_000,
      remaining: 20_000,
    });
    expect(state.row.refundSettledMinor).toBe(0);
  });
});

/** Every NOT in a where, wherever it sits, so a claim can be checked as a shape. */
const notsIn = (node: any, out: any[] = []): any[] => {
  if (!node || typeof node !== "object") return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "NOT") out.push(value);
    else notsIn(value, out);
  }
  return out;
};

describe("how a refusal is written", () => {
  it("decides every id refusal in code, so no write carries a list condition", () => {
    // The invariant inverted. These refusals used to be NOT clauses in the where; that form cannot
    // be expressed against a document whose list field is absent - which an omitted String[] is,
    // on most rows - so a write carrying it refuses the rows it exists to let through. Every
    // refusal is now decided in code, from the row the write's own transaction read, and this case
    // is what keeps the where free of them.
    const { tx, double, state } = install(
      row({ refundedMinor: 20_000, refundStatus: "pending", refundSettledIds: ["re_0"] }),
    );

    return (async () => {
      await raiseRefundedMinorToTotal({
        tx,
        orderId: state.row.id,
        totalMinor: 30_000,
        refundIds: ["re_2"],
      });
      await recordRefundedMinor({
        tx,
        orderId: state.row.id,
        amountMinor: 1_000,
        orderTotalMinor: 30_000,
        moneyMoved: true,
        refundId: "re_3",
      });

      const nots = orderWrites(double).flatMap((write: any) => notsIn(write.args.where));
      expect(nots).toHaveLength(0);
    })();
  });

  it("refuses an id the row already reported failed, at the allocation", () => {
    // The failed half of the allocation's claim, which is the half that was live: nothing else on
    // that path reads refundFailedIds, so without this refusal a charge.refunded could count a
    // refund the provider already failed. The settled half is unreachable - the plan excludes ids
    // the marker holds - which is why the case drives the failed one.
    const { tx, double, state } = install(
      row({ refundedMinor: 10_000, refundStatus: "pending", refundFailedIds: ["re_failed"] }),
    );

    return (async () => {
      const out = await recordRefundedMinor({
        tx,
        orderId: state.row.id,
        amountMinor: 5_000,
        orderTotalMinor: 30_000,
        moneyMoved: true,
        refundId: "re_failed",
      });

      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toBe("conflict");
      expect(orderWrites(double)).toHaveLength(0);
    })();
  });
});

describe("an id enters the settled list only with the money it names", () => {
  it("names nothing on a record that adds nothing, at the second door as well", () => {
    // The same rule holds where the ids are decided, not only in the write the clear uses: the
    // four checkout-refund arms call settledRefundRecord with ids and pin no id claim of their
    // own, so a push there on a row already at its total would be the same defect by another
    // door - an id that a later failure can subtract, for money this write did not add.
    const atTotal = settledRefundRecord(
      { total: 300, refundStatus: "pending", refundSettledMinor: 30_000 },
      new Date("2026-12-11T00:00:00Z"),
      ["re_9"],
    );
    expect(atTotal.refundSettledMinor).toEqual({ increment: 0 });
    expect(atTotal).not.toHaveProperty("refundSettledIds");

    // And the other direction: a record that does add money names the refund it added.
    const below = settledRefundRecord(
      { total: 300, refundStatus: "pending", refundSettledMinor: 10_000 },
      new Date("2026-12-11T00:00:00Z"),
      ["re_9"],
    );
    expect(below.refundSettledMinor).toEqual({ increment: 20_000 });
    expect(below.refundSettledIds).toEqual({ push: ["re_9"] });
  });
});

describe("a raise that has no provider refund behind it", () => {
  it("records no id claim, so a failure can never take its money off", () => {
    // The three sites whose money a provider refund cannot reverse - the admin clear of an
    // unattributed refund, the hand payout and its remainder - must not invent an id: an id
    // recorded for money no refund moved would let a failure of that refund subtract it.
    const without = settledMarkerFor({
      currentMarker: null,
      statusBefore: "manual_pending",
      amountMovedMinor: 30_000,
      committedTotalAfterMinor: 30_000,
      now: new Date("2026-12-11T00:00:00Z"),
    }).data;
    expect(without).not.toHaveProperty("refundSettledIds");

    // And a site that does know its refunds carries them in the same data object as the
    // figure they explain, so the two cannot be written apart.
    const withIds = settledMarkerFor({
      currentMarker: 10_000,
      statusBefore: "pending",
      amountMovedMinor: 5_000,
      committedTotalAfterMinor: 15_000,
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
    }).data;
    expect(withIds).toMatchObject({
      refundSettledMinor: { increment: 5_000 },
      refundSettledIds: { push: ["re_1", "re_2"] },
    });
  });
});
