// The version move goes through the server whenever the client can run a raw command.
//
// `recordOrderEvent` claims the row with a typed `updateMany` and then moves the version with one
// raw `findAndModify` whose `$set` is `$add: [{ $ifNull: ["$stateVersion", 0] }, 1]`. That
// expression is what keeps a row with no version - absent, or BSON null - from staying that way,
// because Prisma's own `{ increment: 1 }` compiles to `$add` alone and `$add` on null yields null.
//
// These cases pin the arm, not the answer: the raw command is used, its pipeline carries the
// `$ifNull`, and the typed update no longer writes `stateVersion` at all. A change that put the
// increment back would leave every unit suite green if only the outcome were asserted, because a
// double's `updateMany` never computes anything - which is how the null write survived this long.
import { recordOrderEvent } from "../../apps/order-service/src/utils/order-events";

const orderId = "65f1a2b3c4d5e6f708192a3b";
const at = new Date("2026-12-01T10:00:00Z");

const event = { orderId, kind: "packed", actorType: "seller", discriminator: "unit-case", at } as any;
const projection = { where: { id: orderId }, data: { deliveryStatus: "Packed" } };

const fakeDb = (options: { raw?: jest.Mock } = {}) => {
  const orders = {
    findUnique: jest.fn(async () => ({ stateVersion: null, stateProjection: null, lastEventAt: null })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  };
  const orderEvents = {
    findUnique: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    create: jest.fn(async (args: any) => args?.data ?? {}),
  };
  const db: any = { orders, order_events: orderEvents };
  if (options.raw) db.$runCommandRaw = options.raw;
  return { db, orders, orderEvents };
};

describe("the version move on an append", () => {
  it("uses one raw findAndModify with $ifNull when the client can run a command", async () => {
    const raw = jest.fn(async () => ({ value: { stateVersion: 1 } }));
    const { db, orders } = fakeDb({ raw });

    const result = await recordOrderEvent(db, event, projection);

    expect(result).toEqual({ count: 1, seq: 1 });
    expect(raw).toHaveBeenCalledTimes(1);
    const command = (raw.mock.calls[0] as any[])[0];
    expect(command.findAndModify).toBe("orders");
    expect(command.query).toEqual({ _id: { $oid: orderId } });
    expect(command.update).toEqual([{ $set: { stateVersion: { $add: [{ $ifNull: ["$stateVersion", 0] }, 1] } } }]);
    expect(command.new).toBe(true);

    // The claim still happens, and it no longer carries the version: the increment that compiled to
    // a null-preserving `$add` is gone from the typed write.
    expect(orders.updateMany).toHaveBeenCalledTimes(1);
    expect((orders.updateMany.mock.calls[0] as any[])[0].data).not.toHaveProperty("stateVersion");
  });

  it("refuses a reply that carries no row rather than reporting a version it did not write", async () => {
    const raw = jest.fn(async () => ({ value: null }));
    const { db } = fakeDb({ raw });

    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/answered without a row/);
  });

  it("keeps a claim that matched nothing from moving the version at all", async () => {
    const raw = jest.fn(async () => ({ value: { stateVersion: 1 } }));
    const { db, orders } = fakeDb({ raw });
    orders.updateMany.mockResolvedValue({ count: 0 });

    const result = await recordOrderEvent(db, event, projection);

    expect(result).toEqual({ count: 0, seq: null });
    expect(raw).not.toHaveBeenCalled();
  });
});
