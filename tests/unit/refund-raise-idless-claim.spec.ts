// The raise's own claim, driven where it can fire. A row can hold a movement of the full total that
// carries no provider id while its settled marker stands below it: the movement is what a case
// recorded when it cleared an unattributed refund, and a later failure arm can lower the marker
// without touching an entry it did not match. The raise then computes `movedMinor` as the whole total,
// which is the one amount the claim may suppress on, and without the movements read it adds that
// money to a row that already counted it.
//
// This is the site the reviewer asked to see measured rather than argued, and the measurement is what
// says the claim is live here rather than inert.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import { raiseRefundedMinorToTotal } from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor", "refundSettledAt",
    "refundSettledIds", "refundSettledMovements", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const row = (over: Record<string, any> = {}) => ({
  id: "order-raise-1",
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
  refundSettledMovements: [
    { refundId: null, amountMinor: 5000, landedMinor: 5000, paymentIntentId: "pi_1" },
  ],
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const install = (initial: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...initial }], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return { tx: double.client, row: () => double.rows.orders[0] };
};

describe("the raise against a movement of the full total it cannot name", () => {
  it("counts the release shape and corrects the marker in the same write", async () => {
    // The entry stands, the marker is below it, and the provider moved the whole total. That entry is
    // the record a release left behind rather than evidence the money is counted, so the raise counts
    // and moves the marker with it. Suppressing here would leave the row reading as though nothing had
    // moved, with nobody told.
    const { tx, row: read } = install(row());

    const outcome = await raiseRefundedMinorToTotal({
      tx,
      orderId: "order-raise-1",
      totalMinor: 5000,
      refundIds: ["re_1"],
      paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, refundedTotal: 5000 });
    expect(read().refundedMinor).toBe(5000);
    expect(read().refundSettledMinor).toBe(5000);
  });

  it("still raises a row whose marker already holds the movement, because there is nothing to add", async () => {
    const { tx, row: read } = install(row({ refundedMinor: 5000, refundSettledMinor: 5000 }));

    const outcome = await raiseRefundedMinorToTotal({
      tx,
      orderId: "order-raise-1",
      totalMinor: 5000,
      refundIds: ["re_1"],
      paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, refundedTotal: 5000 });
    expect(read().refundedMinor).toBe(5000);
  });
});
