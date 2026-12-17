// Money counted as a movement with no refund id, and then named by a provider refund of the same
// amount on the same payment. The two id lists cannot name an id-less movement, so this record used
// to count the money a second time: on a 5,000 order it took the figure to 10,000 and the marker with
// it, and the only signal was `overTotal`, which nothing refuses on.
//
// The id arm is reachable by nobody today - no caller passes a refund id - and that is exactly why it
// is pinned here: the next caller who does the natural thing with a parameter named refundId must find
// it safe rather than find a double count. The row store is the shared double, so the read this
// record makes is the one that decides, and the mutation for each case is the movements read itself.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import { recordRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor", "refundSettledAt",
    "refundSettledIds", "refundSettledMovements", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

// One order, 5,000 minor units, with the whole of it already counted as a movement that carries no
// provider id: the shape `clearUnattributedRefund` writes when a case attributes money the provider
// never named for it.
const countedWithoutAnId = (over: Record<string, any> = {}) => ({
  id: "order-idless-1",
  total: 50,
  status: "Cancelled",
  refundStatus: "refunded",
  refundedMinor: 5000,
  refundSettledMinor: 5000,
  refundSettledAt: new Date("2026-12-01T00:00:00Z"),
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
  return { double, tx: double.client, row: () => double.rows.orders[0] };
};

describe("a provider refund naming money already counted without an id", () => {
  it("refuses it instead of counting the same 5,000 twice", async () => {
    const { tx, row } = install(countedWithoutAnId());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: "order-idless-1",
      amountMinor: 5000,
      orderTotalMinor: 5000,
      moneyMoved: true,
      refundId: "re_1",
      paymentIntentId: "pi_1",
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.reason).toBe("already_counted");
    // The figures are the point: a refusal that still moved the money is no refusal.
    expect(row().refundedMinor).toBe(5000);
    expect(row().refundSettledMinor).toBe(5000);
  });

  it("counts a refund of that amount on another payment, because the movement there is not this one", async () => {
    // Two orders for the same figure with one refunded is the ordinary coincidence the payment
    // excludes. Suppressing here would drop money that moved, which is the worse direction.
    const { tx, row } = install(countedWithoutAnId());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: "order-idless-1",
      amountMinor: 5000,
      orderTotalMinor: 10000,
      moneyMoved: true,
      refundId: "re_2",
      paymentIntentId: "pi_2",
    });

    expect(outcome.ok).toBe(true);
    expect(row().refundedMinor).toBe(10000);
  });

  it("counts when the caller brings no payment, because the amount alone is not proof", async () => {
    // Not a suppression and not an absence: the caller could not look, and this arm records the money
    // rather than dropping it. The fourth arm of countedMovementClaim is what says so.
    const { tx, row } = install(countedWithoutAnId());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: "order-idless-1",
      amountMinor: 5000,
      orderTotalMinor: 10000,
      moneyMoved: true,
      refundId: "re_1",
    });

    expect(outcome.ok).toBe(true);
    expect(row().refundedMinor).toBe(10000);
  });
});
