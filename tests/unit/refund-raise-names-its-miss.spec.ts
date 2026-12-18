// One word for five situations was the defect: the raise answered `conflict` whether the money was
// already recorded or nothing had recorded it, and the caller treated all of them the same way - an
// error and an admin alert. `charge.refunded` routinely lands during the provider round trip, so the
// marker moves, the guarded write misses, and an ordinary race alerted a person over money that was
// already on the row. An alert that fires on a race stops being read, and then the one that matters
// is not read either.
//
// These cases drive the real raise over one row and pin each of the five answers, plus the split the
// callers read: three are benign and two are a person's.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import { isBenignRaiseMiss, raiseRefundedMinorToTotal } from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor", "refundSettledAt",
    "refundSettledIds", "refundSettledMovements", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const row = (over: Record<string, any> = {}) => ({
  id: "order-raise-2",
  total: 50,
  status: "Cancelled",
  refundStatus: "refunded",
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundSettledAt: null,
  refundSettledIds: [],
  refundFailedIds: [],
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  refundNote: null,
  refundSettledMovements: [],
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const install = (initial: Record<string, any>, events: Record<string, any>[] = []) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...initial }], order_events: events });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return { tx: double.client, row: () => double.rows.orders[0] };
};

const raise = (tx: any, over: Record<string, any> = {}) =>
  raiseRefundedMinorToTotal({ tx, orderId: "order-raise-2", totalMinor: 5000, refundIds: ["re_1"], ...over });

describe("the five things a raise's miss can mean", () => {
  it("names an id already in the settled list, which is money recorded and correct", async () => {
    const { tx, row: read } = install(row({ refundedMinor: 2000, refundSettledMinor: 2000, refundSettledIds: ["re_1"] }));

    const outcome = await raise(tx);

    expect(outcome).toEqual({ ok: false, reason: "already_settled" });
    expect(isBenignRaiseMiss("already_settled")).toBe(true);
    // And nothing was written over it.
    expect(read().refundSettledMinor).toBe(2000);
  });

  it("names an id the provider already reported failed, which is not benign", async () => {
    const { tx } = install(row({ refundedMinor: 2000, refundSettledMinor: 2000, refundFailedIds: ["re_1"] }));

    const outcome = await raise(tx);

    expect(outcome).toEqual({ ok: false, reason: "already_failed" });
    // The one shape where a later raise would count again a refund that never landed.
    expect(isBenignRaiseMiss("already_failed")).toBe(false);
  });

  it("names the movement the row already counts, which is money recorded and correct", async () => {
    // The counting claim proves this movement is already on the row: the settled-movement entry
    // carries the provider's own id, so the raise found it rather than added it. This is the fifth
    // answer - the file whose sentence says it pins all five, and this is the one that was missing.
    const { tx, row: read } = install(
      row({
        // The column is short of the marker on purpose: at the total the early return answers
        // success before any claim is read, and this case is about the claim.
        refundedMinor: 3000,
        refundSettledMinor: 5000,
        refundSettledMovements: [
          { refundId: "re_1", amountMinor: 5000, landedMinor: 5000, paymentIntentId: null },
        ],
      }),
    );

    const outcome = await raise(tx);

    expect(outcome).toEqual({ ok: false, reason: "already_counted" });
    expect(isBenignRaiseMiss("already_counted")).toBe(true);
    // And nothing was written over it.
    expect(read().refundSettledMinor).toBe(5000);
  });

  it("names the one a person has to price: the write missed and the marker is short", async () => {
    const { tx } = install(row({ refundedMinor: 1000, refundSettledMinor: 1000 }));

    const outcome = await raise(tx, { guard: { refundSettledMinor: 500 } });

    expect(outcome).toEqual({ ok: false, reason: "conflict" });
    expect(isBenignRaiseMiss("conflict")).toBe(false);
  });

  it("names a marker that reached the total with the log behind it as benign", async () => {
    // The ordinary `charge.refunded` race: the webhook's own raise landed while this call was in
    // flight, and it appended the event, so the log already names this money.
    const { tx } = install(row({ refundedMinor: 2000, refundSettledMinor: 5000 }), [
      {
        id: "ev-1",
        orderId: "order-raise-2",
        seq: 1,
        at: new Date("2026-12-01T00:00:00Z"),
        kind: "refund_settled",
        actorType: "system",
        actorId: null,
        idempotencyKey: "provider-refund:re_1",
        data: { amountMinor: 5000, full: true },
      },
    ]);

    const outcome = await raise(tx, { guard: { status: "Paid" } });

    expect(outcome).toEqual({ ok: false, reason: "settled_elsewhere" });
    expect(isBenignRaiseMiss("settled_elsewhere")).toBe(true);
  });

  it("keeps a marker at the total loud when the log never named that money", async () => {
    // The state a writer leaves when it moves the column and appends no event. The marker alone would
    // call this benign; the log says no settlement ever happened, and that is the row a person has to
    // price. This is the case that reds if the guard goes back to reading the marker alone.
    const { tx } = install(row({ refundedMinor: 2000, refundSettledMinor: 5000 }));

    const outcome = await raise(tx, { guard: { status: "Paid" } });

    expect(outcome).toEqual({ ok: false, reason: "conflict" });
    expect(isBenignRaiseMiss("conflict")).toBe(false);
  });

  it("counts the healthy path and reports no miss at all", async () => {
    const { tx, row: read } = install(row());

    const outcome = await raise(tx);

    expect(outcome).toEqual({ ok: true, refundedTotal: 5000 });
    expect(read().refundSettledMinor).toBe(5000);
  });
});
