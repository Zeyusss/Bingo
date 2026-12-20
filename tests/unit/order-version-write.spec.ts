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
import { advanceVersion, recordOrderEvent, recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";
import { rawCommandDouble } from "../helpers/raw-command";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const orderId = "65f1a2b3c4d5e6f708192a3b";
const at = new Date("2026-12-01T10:00:00Z");

const event = { orderId, kind: "packed", actorType: "seller", discriminator: "unit-case", at } as any;
const projection = { where: { id: orderId }, data: { deliveryStatus: "Packed" } };

const fakeDb = (options: { raw?: jest.Mock } = {}) => {
  const orders = {
    findUnique: jest.fn(async () => ({
      stateVersion: null as number | null,
      stateProjection: null,
      lastEventAt: null,
    })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  };
  const orderEvents = {
    findUnique: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    create: jest.fn(async (args: any) => args?.data ?? {}),
  };
  const db: any = asTransactionHandle({ orders, order_events: orderEvents });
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

describe("the number the version write reports back", () => {
  // The reply is the post-image of this write, so it is the version the row holds. A number below the
  // one this call computed cannot be that: it is a reply about a row that was not this write's, and
  // reporting it would hand the caller a version nothing on the server holds.
  it("refuses a reply below the number the caller computed", async () => {
    // The seed is the row's own version, not a convenient number: 1 is what this order's row carries,
    // so the write lands on 2. The caller computed 9 because the event log is ahead of the row - the
    // state `order-events-seq-heal` exists for - and that is a real order: a row at 1 with the log's
    // highest at 8. So the reply, 2, is below the claim's 9 and cannot be the post-image of this
    // write. Both numbers are ones the fixture could really hold.
    const raw = rawCommandDouble({ [orderId]: 1 });
    const { db } = fakeDb({ raw });

    await expect(advanceVersion(db, orderId, 9)).rejects.toThrow(/answered 2, below the 9/);
  });

  it("refuses a row that is ahead of the caller, because the number it computed is one the log holds", async () => {
    // The row is at 12 and the caller computed 5, so the write lands on 13. A reply above the caller's
    // number means another writer moved this order between the read and the write and took a number in
    // the log at or past the caller's, so committing would append a second event under a seq the log
    // already holds. The reply is the only place inside the transaction where that is visible.
    const raw = rawCommandDouble({ [orderId]: 12 });
    const { db } = fakeDb({ raw });

    await expect(advanceVersion(db, orderId, 5)).rejects.toThrow(/answered 13, past the 5/);
  });

  it("refuses the append whose number another writer took between its read and its write", async () => {
    // The row is at 5 when this writer reads it, so the event is going to carry 6. Between that read
    // and its write another writer moved the row to 6 and its event took seq 6; the pipeline lands on
    // 7. Committing would put a second seq 6 in the log, which is the duplicate the projection cannot
    // resolve - it reads `orderBy seq desc take 1` and either row may answer.
    const raw = rawCommandDouble({ [orderId]: 6 });
    const { db, orders, orderEvents } = fakeDb({ raw });
    orders.findUnique.mockResolvedValue({ stateVersion: 5, stateProjection: null, lastEventAt: null });

    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/answered 7, past the 6/);
    // Nothing is appended: the refusal comes before the event row, and in production the transaction
    // it runs in goes with it.
    expect(orderEvents.create).not.toHaveBeenCalled();
  });

  it("passes the ordinary case, where the write lands on the number the caller computed", async () => {
    const raw = rawCommandDouble({ [orderId]: 6 });
    const { db } = fakeDb({ raw });

    await expect(advanceVersion(db, orderId, 7)).resolves.toBe(7);
  });
});

describe("the transaction the write belongs to", () => {
  // The guard is at the call site because of what happens when it is not: on a root client the claim
  // `updateMany` commits - the columns, the projection and `lastEventAt` - and only then does the
  // version write refuse, so the event row is never appended and the order is ahead of its log with
  // nothing saying why. These cases pin that a refusal writes NOTHING, which is the whole difference
  // between a refusal and a half-write, and the first of them reds on `updateMany` if the guard goes.
  const rootDb = () => {
    const orders = {
      findUnique: jest.fn(async () => ({ stateVersion: 1, stateProjection: null, lastEventAt: null })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    };
    const orderEvents = {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    };
    return { db: { orders, order_events: orderEvents } as any, orders, orderEvents };
  };

  it("refuses a root client before the claim, so the row does not move without its event", async () => {
    const { db, orders, orderEvents } = rootDb();

    // The message names this writer, so a case cannot pass on the version write's refusal instead.
    await expect(recordOrderEvent(db, event, projection)).rejects.toThrow(/recordOrderEvent was called with a client that is not an interactive transaction/);

    // The claim is the write that would have committed on its own. It is never made.
    expect(orders.updateMany).not.toHaveBeenCalled();
    expect(orderEvents.create).not.toHaveBeenCalled();
  });

  it("refuses a root client in the writer that appends without claiming", async () => {
    const { db, orderEvents } = rootDb();

    // Named, not just "not an interactive transaction": without this guard the refusal that arrives
    // is advanceVersion's, and an assertion on the outcome alone would pass on the wrong one.
    await expect(recordOrderEventOnly(db, event)).rejects.toThrow(/recordOrderEventOnly was called with a client that is not an interactive transaction/);

    // Its append runs before the version move, so without the guard the event row lands and the
    // version refuses - the mirror of the case above, on the other writer.
    expect(orderEvents.create).not.toHaveBeenCalled();
  });
});
