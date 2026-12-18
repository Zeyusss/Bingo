// A fake that is missing a model is a mistake in the test, and it has to say so.
//
// Sixteen suites went red in CI on one cut because a prisma double written before
// `order_events` existed answered `Cannot read properties of undefined (reading
// 'findUnique')` from inside the writer. That message names neither the model nor
// the caller, so it read as a behaviour change in the code under test. These cases
// pin the sentence that replaces it.

import { recordOrderEvent } from "../../apps/order-service/src/utils/order-events";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const projection = { where: { id: "o1", status: "Placed" }, data: { status: "Cancelled" } };

const event = {
  orderId: "o1",
  kind: "cancelled" as const,
  actorType: "buyer" as const,
  discriminator: "spec",
};

const completeDouble = () => ({
  $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
  order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (a: any) => a?.data ?? {}) },
  orders: {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    // The row before the write and after it: the claim increments, so a double that answers the
    // same version both times is not modelling the write it is standing in for.
    findUnique: jest.fn().mockResolvedValueOnce({ stateVersion: 0 }).mockResolvedValue({ stateVersion: 1 }),
  },
});

describe("a double that is missing a model", () => {
  it("names the missing order_events model and the caller instead of a TypeError three frames deep", async () => {
    const db: any = asTransactionHandle(completeDouble());
    delete db.order_events;

    const call = recordOrderEvent(db, event, projection);
    await expect(call).rejects.toThrow(/no "order_events" model/);
    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/add order_events to the fake/);
    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/Called from at /);
  });

  it("names the missing orders model on the claim", async () => {
    const db: any = asTransactionHandle(completeDouble());
    delete db.orders;

    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/no "orders" model/);
  });

  it("still writes when the double carries both models, so the guard is not the thing being tested", async () => {
    const db = asTransactionHandle(completeDouble());

    await expect(recordOrderEvent(db, event, projection)).resolves.toEqual({ count: 1, seq: 1 });
    expect(db.order_events.create).toHaveBeenCalledTimes(1);
  });
});
