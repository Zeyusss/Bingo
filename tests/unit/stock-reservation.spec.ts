// Stock reservation: checkout holds stock for the session window, and the
// session's rows are what make a release or a commit happen exactly once.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { updateMany: jest.fn(), findUnique: jest.fn() },
    stock_reservations: {
      count: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
    $runCommandRaw: jest.fn(),
  },
}));

jest.mock("@packages/libs/logs/structured-logger", () => {
  // One logger for the whole module, so a test can read what the code logged:
  // createLogger returns a fresh object per call otherwise, and the module calls
  // it at load time.
  const logger = {
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

import prisma from "@packages/libs/prisma";
import {
  commitReservation,
  releaseReservation,
  reserveCartStock,
  ReservationRaceError,
  transferHeldRows,
  RESERVATION_MINUTES,
} from "../../apps/order-service/src/utils/stock-reservation";
import { ValidationError } from "@packages/error-handler";
import { asTransactionClient } from "../helpers/interactive-transaction-fixture";

const db = prisma as any;

// The two raw commands the release makes, answered the way Mongo answers them: an
// update reports how many documents its filter matched, and the absence check is a
// find that returns the product only when its counter is absent.
const rawAnswers =
  ({ matched = 1, absentFor = [] as string[] } = {}) =>
  async (command: any) => {
    if (command.update) return { n: matched, nModified: matched, ok: 1 };
    const id = command.filter?._id?.$oid;
    return { cursor: { firstBatch: absentFor.includes(id) ? [{ _id: { $oid: id } }] : [] } };
  };
const rawUpdates = () => db.$runCommandRaw.mock.calls.filter((call: any[]) => call[0]?.update);

// Every reserve write carries this clause: a product the purge is deleting must
// not take a hold, because its document can be removed before the release runs.
// The reserve puts it in the where's AND list, not at the top level, so an OR the
// where grows later cannot replace it.
const purgeGuard = {
  OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
};

// Mongo's answer to the filter above, for the documents these tests hand in.
// The clause is read where the reserve puts it, inside the AND list, and both
// arms are interpreted: `{ not: true }` needs the field to be there - that is
// why the isSet arm exists - so an absent isDeleted matches through
// `isSet: false` only.
const matchesWhere = (where: any, doc: any): boolean => {
  if (where.id !== doc.id) return false;
  if (where.stock?.gte != null && !(doc.stock >= where.stock.gte)) return false;
  for (const clause of where.AND ?? []) {
    if (!Array.isArray(clause.OR)) continue;
    const ok = clause.OR.some((arm: any) => {
      if (arm.isDeleted?.not === true) return "isDeleted" in doc && doc.isDeleted !== true;
      if (arm.isDeleted?.isSet === false) return !("isDeleted" in doc);
      return false;
    });
    if (!ok) return false;
  }
  return true;
};

// A transaction handle that talks to the same mocked collections.
const tx = () => asTransactionClient({
  products: db.products,
  // The give-back and the absence check both run on the transaction handle: the
  // driver attaches the session, so the raw write rolls back with the claim.
  $runCommandRaw: db.$runCommandRaw,
  stock_reservations: {
    ...db.stock_reservations,
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: "row" }),
  },
});

// jest.clearAllMocks() above clears the CALL LOG and keeps implementations and queued once-values.
// A describe that queues one and does not consume it therefore hands it to the next case: this
// file's own "gives up after three attempts and reports the row as stuck" passed alone and failed in
// the file, because a queued mockImplementationOnce from the case above it shifted every answer
// below. The reset sits in the describes that queue rather than in the shared hook, so the trap stays
// where it was sprung and the next person sees it instead of inheriting a silently re-based file.
const resetSeededDoubles = () => {
  db.products.updateMany.mockReset();
  db.products.findUnique.mockReset();
  db.stock_reservations.count.mockReset();
  db.stock_reservations.findMany.mockReset();
  db.stock_reservations.updateMany.mockReset();
  db.$transaction.mockReset();
  db.$runCommandRaw.mockReset();
};

beforeEach(() => {
  jest.clearAllMocks();
  // A transaction hands the callback the same mocked collections, so a write made
  // inside it is still visible to the assertions below.
  db.$transaction.mockImplementation(async (fn: any) => fn(tx()));
  db.products.updateMany.mockResolvedValue({ count: 1 });
  // A product whose counter is there: the miss path distinguishes an absent
  // counter and a missing product from a counter that is merely short.
  db.products.findUnique.mockResolvedValue({ id: "product-1", reservedStock: 2 });
  // No product is missing its counter unless a test says so. Absence is asked
  // for with a raw command, because Prisma answers the schema default for an
  // absent field and cannot filter a required field for absence.
  db.$runCommandRaw.mockImplementation(rawAnswers());
  // No rows by default: a session from before the table existed.
  db.stock_reservations.count.mockResolvedValue(0);
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.stock_reservations.updateMany.mockResolvedValue({ count: 1 });
});

describe("reserveCartStock", () => {
  it("moves each line's quantity from stock into reservedStock", async () => {
    const t = tx();
    await reserveCartStock(
      t,
      [
        { id: "product-1", quantity: 2 },
        { id: "product-2", quantity: 1 },
      ],
      "session-1",
    );

    expect(db.products.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "product-1", stock: { gte: 2 }, AND: [purgeGuard] },
      data: { stock: { decrement: 2 }, reservedStock: { increment: 2 } },
    });
    expect(db.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "product-2", stock: { gte: 1 }, AND: [purgeGuard] },
      data: { stock: { decrement: 1 }, reservedStock: { increment: 1 } },
    });
    expect(t.stock_reservations.create).toHaveBeenCalledWith({
      data: {
        sessionId: "session-1",
        productId: "product-1",
        quantity: 2,
        state: "held",
      },
    });
  });

  it("refuses the whole reservation when one line is short", async () => {
    const t = tx();
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      reserveCartStock(t, [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(t.stock_reservations.create).toHaveBeenCalledTimes(1);
  });

  it("reserves nothing a second time when the same checkout is retried", async () => {
    const t = tx();
    // The row is already there: the read finds it, so the insert never runs.
    t.stock_reservations.findFirst.mockResolvedValue({
      id: "row-1",
      quantity: 2,
    });

    await reserveCartStock(t, [{ id: "product-1", quantity: 2 }], "session-1");

    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(t.stock_reservations.create).not.toHaveBeenCalled();
  });

  it("asks for a fresh transaction when the insert loses a race, and never reads the dead one", async () => {
    const t = tx();
    // Nothing in this transaction saw a row, so the insert runs, and another
    // request got there first. On MongoDB that duplicate key aborts the
    // transaction: reading it afterwards is what used to answer 500.
    t.stock_reservations.create.mockRejectedValue({ code: "P2002" });

    await expect(
      reserveCartStock(t, [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toMatchObject({ name: "ReservationRaceError" });

    // One read, the one before the insert. No read after the failure.
    expect(t.stock_reservations.findFirst).toHaveBeenCalledTimes(1);
    expect(db.products.updateMany).not.toHaveBeenCalled();
  });

  it("takes the read-first path on the retry after a lost race, so the counter moves once", async () => {
    // Attempt one loses the insert; the retry runs against a transaction where
    // the row is visible, and must not move the counter again.
    const loser = tx();
    loser.stock_reservations.create.mockRejectedValue({ code: "P2002" });
    await expect(
      reserveCartStock(loser, [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toMatchObject({ name: "ReservationRaceError" });

    const retry = tx();
    retry.stock_reservations.findFirst.mockResolvedValue({
      id: "row-1",
      quantity: 2,
    });
    await reserveCartStock(retry, [{ id: "product-1", quantity: 2 }], "session-1");

    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(retry.stock_reservations.create).not.toHaveBeenCalled();
  });

  it("raises a retry when the row it read is released under it", async () => {
    // The read found a held row, but a release claimed it before the bump: the
    // update matches nothing, and nothing must be reserved on a released row.
    const t = tx();
    t.stock_reservations.findFirst.mockResolvedValue({ id: "row-1", quantity: 1 });
    t.stock_reservations.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      reserveCartStock(t, [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toMatchObject({ name: "ReservationRaceError" });

    expect(db.products.updateMany).not.toHaveBeenCalled();
  });

  it("reserves the sum of two lines of one product, in one row and one move", async () => {
    // Two sizes of one shirt: two cart lines, one product id, one reservation
    // row. Reserving line by line kept the first line's units and lost the
    // second on the unique key.
    const t = tx();
    await reserveCartStock(
      t,
      [
        { id: "product-1", quantity: 2 },
        { id: "product-1", quantity: 3 },
      ],
      "session-1",
    );

    expect(t.stock_reservations.create).toHaveBeenCalledTimes(1);
    expect(t.stock_reservations.create).toHaveBeenCalledWith({
      data: {
        sessionId: "session-1",
        productId: "product-1",
        quantity: 5,
        state: "held",
      },
    });
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", stock: { gte: 5 }, AND: [purgeGuard] },
      data: { stock: { decrement: 5 }, reservedStock: { increment: 5 } },
    });
  });

  it("refuses the reservation when the summed quantity is above the stock left", async () => {
    const t = tx();
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      reserveCartStock(
        t,
        [
          { id: "product-1", quantity: 6 },
          { id: "product-1", quantity: 6 },
        ],
        "session-1",
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    // The check is against what the session takes, not against each line.
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", stock: { gte: 12 }, AND: [purgeGuard] },
      data: { stock: { decrement: 12 }, reservedStock: { increment: 12 } },
    });
  });

  it("throws when the counter cannot move, so the transaction drops the row", async () => {
    const t = tx();
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      reserveCartStock(t, [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toBeInstanceOf(ValidationError);
    // The insert came first; the throw is what takes it back.
    expect(t.stock_reservations.create).toHaveBeenCalledTimes(1);
  });

  it("refuses a line whose product the purge has marked deleted", async () => {
    // The purge marks a product deleted, then reads its reservation rows, then
    // deletes the document. A hold written after that read lands on a product
    // that is already going: the order is created, the buyer pays, and the
    // release has no product to give the units back to.
    const products = [{ id: "product-1", stock: 10, isDeleted: true }];
    db.products.updateMany.mockImplementation(async ({ where }: any) => ({
      count: products.filter((doc) => matchesWhere(where, doc)).length,
    }));

    await expect(
      reserveCartStock(tx(), [{ id: "product-1", quantity: 2 }], "session-1"),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("still holds a product whose isDeleted was never written", async () => {
    // Optional column: a product created before the field existed is not
    // deleted, and `{ not: true }` alone would match nothing for it.
    const products = [{ id: "product-1", stock: 10 }];
    db.products.updateMany.mockImplementation(async ({ where }: any) => ({
      count: products.filter((doc) => matchesWhere(where, doc)).length,
    }));

    await reserveCartStock(tx(), [{ id: "product-1", quantity: 2 }], "session-1");
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("releaseReservation", () => {
  afterEach(resetSeededDoubles);
  it("hands a held row back to the shelf", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-1", state: "held" },
      data: { state: "released" },
    });
    // One conditional write moves the counter and the stock together. The filter
    // matches a counter that covers the row or is not there at all, so a counter
    // created between the two steps of an older version of this change cannot be
    // left holding units that went back to the shelf.
    expect(rawUpdates()).toHaveLength(1);
    expect(rawUpdates()[0][0]).toEqual({
      update: "products",
      updates: [
        {
          q: {
            _id: { $oid: "product-1" },
            $or: [{ reservedStock: null }, { reservedStock: { $gte: 2 } }],
          },
          u: [
            {
              $set: {
                stock: { $add: ["$stock", 2] },
                reservedStock: {
                  $cond: [
                    { $in: [{ $type: "$reservedStock" }, ["missing", "null"]] },
                    "$$REMOVE",
                    { $subtract: ["$reservedStock", 2] },
                  ],
                },
                // Prisma applies @updatedAt client-side, so a raw write has to set
                // it or this product's counter moves without its timestamp moving.
                updatedAt: "$$NOW",
              },
            },
          ],
          multi: false,
          upsert: false,
        },
      ],
    });
  });

  it("claims the row and moves the counter in one transaction", async () => {
    // The row's transition is what makes a release happen once, so it cannot be
    // committed on its own: a release that marked the row and then failed to give
    // the units back lost that stock for good.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.stock_reservations.updateMany).toHaveBeenCalledTimes(1);
    expect(rawUpdates()).toHaveLength(1);
    // And the give-back went through the transaction handle, not the client, so it
    // commits with the claim or not at all.
    expect(db.products.updateMany).not.toHaveBeenCalled();
  });

  it("logs a counter move that fails inside the transaction and releases the next row", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
      { id: "row-2", productId: "product-2", quantity: 1 },
    ]);
    // Not a write conflict: that one is retried, and this test is about a failure
    // that is not going to clear on a second try.
    db.$runCommandRaw
      .mockRejectedValueOnce(new Error("db hiccup"))
      .mockImplementation(rawAnswers());

    await releaseReservation({
      sessionId: "session-1",
      items: [
        { productId: "product-1", quantity: 2 },
        { productId: "product-2", quantity: 1 },
      ],
      reason: "test release",
    });

    // The failed row is rolled back with its claim, and the other row still goes:
    // one give-back that threw, one that moved.
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(rawUpdates()).toHaveLength(2);
    expect(rawUpdates()[1][0].updates[0].q._id).toEqual({ $oid: "product-2" });
  });

  it("hands a write conflict to the caller's transaction instead of retrying it", async () => {
    // Inside a caller's transaction a conflict cannot be retried here: the retry has to abort that
    // transaction, and the caller's own attempt is what re-runs it. So the row is reported stuck and
    // no second attempt is made on a transaction that is already gone.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    const timeout = jest.spyOn(global, "setTimeout");
    const outer = tx();
    (outer.stock_reservations.updateMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }),
    );

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
      tx: outer,
    });

    expect(out).toEqual({ released: 0, stuck: 1 });
    // No transaction of its own was opened, and no retry was waited out.
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 20);
  });

  it("retries a release that loses a write race instead of calling the counter short", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    // The counter did cover the row. Another writer touched the product between
    // this transaction's read and its commit, which is what a conflict means, so
    // a retry releases it and the row is not an under-cover at all.
    const timeout = jest.spyOn(global, "setTimeout");
    db.$transaction
      .mockRejectedValueOnce(
        Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }),
      )
      .mockImplementationOnce(async (fn: any) => fn(tx()));

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    // A wait before the retry: three immediate attempts can collide with the
    // same in-flight writer and lose every one of them.
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 20);
    const logger = (globalThis as any).__logger;
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("lost a write race"));
    expect(logger.warning).not.toHaveBeenCalledWith(expect.stringContaining("does not cover it"));
  });

  it("retries a release that lost the race to a driver code 112, which carries no message", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    // The same conflict as the case above, in the driver's other spelling: a code and no
    // message. A predicate that reads only P2034 or the text calls this an under-cover and
    // reports the row stuck for a race a retry wins.
    db.$transaction
      .mockRejectedValueOnce({ code: 112 })
      .mockImplementationOnce(async (fn: any) => fn(tx()));

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
  });

  it("gives up after three attempts and reports the row as stuck", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    db.$transaction.mockRejectedValue(
      Object.assign(new Error("Write conflict during plan execution"), { code: "P2034" }),
    );

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 0, stuck: 1 });
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    const logger = (globalThis as any).__logger;
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to release reservation row row-1"),
    );
    // Every attempt rolled back, so the row is still held and still counted.
    expect(db.stock_reservations.updateMany).not.toHaveBeenCalled();
  });

  it("does not retry a counter that cannot cover the row", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    // The counter is there and does not cover the row: the conditional give-back
    // matches nothing.
    db.$runCommandRaw.mockImplementation(rawAnswers({ matched: 0 }));

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 0, stuck: 1 });
    // One attempt: this is the case the reconcile repairs, not a race.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // A write that matched nothing is only a short counter if the product is still
    // there, so the transaction looks it up once before aborting.
    expect(db.products.findUnique).toHaveBeenCalledTimes(1);
  });

  it("releases a row whose product is gone without writing any stock", async () => {
    // A row whose product no longer exists holds units that cannot exist. Left
    // held, it is the only thing keeping its order in the abandonment sweep, so
    // the order would be retried for ever and never finish.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    db.$runCommandRaw.mockImplementation(rawAnswers({ matched: 0 }));
    db.products.findUnique.mockResolvedValue(null);

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    // The give-back was attempted and was the only product write: there is nothing
    // to give the units back to, and no stock was invented for a product that is
    // not there.
    expect(rawUpdates()).toHaveLength(1);
    const logger = (globalThis as any).__logger;
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("released with no stock write"),
    );
  });

  it("releases a row whose product has no counter, and puts the units back on the shelf", async () => {
    // An absent reservedStock can never satisfy the conditional, so without this
    // the row would stay held for ever and the reconcile would keep counting the
    // product as unwritable.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    // The shape Prisma actually returns for a product with no reservedStock key:
    // the schema default, present as a number. A mock returning `null` would be
    // a shape this model cannot produce.
    db.products.findUnique.mockResolvedValue({ id: "product-1", reservedStock: 0 });
    db.$runCommandRaw.mockImplementation(rawAnswers({ absentFor: ["product-1"] }));

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    // The same conditional write as any other release, and it moved: the filter's
    // `reservedStock: null` arm is what matches a counter that was never written,
    // and `$$REMOVE` is what leaves it absent rather than writing a zero.
    expect(rawUpdates()).toHaveLength(1);
    const logger = (globalThis as any).__logger;
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("no reservedStock counter"),
    );
    // The absence check is a raw find on the same field, asked the way the
    // reconcile asks it - not a where-clause Prisma would reject for a required
    // Int - and it only decides which line is logged.
    expect(db.$runCommandRaw).toHaveBeenCalledWith(
      expect.objectContaining({
        find: "products",
        filter: { _id: { $oid: "product-1" }, reservedStock: null },
      }),
    );
  });

  it("keeps releasing the session's other rows when one row loses every race", async () => {
    // A release that rejects takes the whole session with it: the loop stops, and
    // nine of the ten callers bare-await the release, so the throw becomes a 500 on
    // a cancel path - in shared.ts it lands between closing the orders and telling
    // the buyer about a refund that was already recorded.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
      { id: "row-2", productId: "product-2", quantity: 1 },
    ]);
    const conflict = Object.assign(new Error("Write conflict during plan execution"), {
      code: "P2034",
    });
    db.$transaction
      // Row 1's three attempts.
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict)
      // Row 2 releases normally.
      .mockImplementationOnce(async (fn: any) => fn(tx()));

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [
        { productId: "product-1", quantity: 2 },
        { productId: "product-2", quantity: 1 },
      ],
      reason: "test release",
    });

    // The caller gets an outcome, not a rejection, and row 1's units are still
    // counted as reserved because its claim rolled back with every attempt.
    expect(out).toEqual({ released: 1, stuck: 1 });
    expect(db.$transaction).toHaveBeenCalledTimes(4);
    expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-2", state: "held" },
      data: { state: "released" },
    });
    const logger = (globalThis as any).__logger;
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to release reservation row row-1"),
    );
  });

  it("treats a refused raw write as a failure instead of a release", async () => {
    // $runCommandRaw answers ok: 1 with n: 0 when it rejects a pipeline and puts
    // the reason in writeErrors, which reads exactly like "nothing to release".
    // Inside a transaction the error aborts the transaction instead, but the check
    // is what keeps a refused write from counting as a release if the driver ever
    // stops attaching the session - the same failure the rollback spec guards.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    db.$runCommandRaw.mockImplementation(async (command: any) =>
      command.update
        ? {
            n: 0,
            nModified: 0,
            ok: 1,
            writeErrors: [{ index: 0, code: 168, errmsg: "Unrecognized expression" }],
          }
        : { cursor: { firstBatch: [] } },
    );

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 0, stuck: 1 });
    // Not retried: a refused pipeline is not a race.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    const logger = (globalThis as any).__logger;
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to release reservation row row-1"),
    );
  });

  it("does nothing the second time it is called for the same session", async () => {
    const held = [{ id: "row-1", productId: "product-1", quantity: 2 }];
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue(held);
    // The second call loses the state transition: the row is already released.
    db.stock_reservations.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const details = {
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "twice",
    };
    await releaseReservation(details);
    await releaseReservation(details);

    // The second call finds the row already released and never reaches the product.
    expect(rawUpdates()).toHaveLength(1);
  });

  it("releases nothing when the session's rows are all committed or released", async () => {
    // The session is tracked by the table but holds nothing: a second release
    // must not give anything back, and must not read as a session that never
    // reserved.
    db.stock_reservations.count.mockResolvedValue(2);
    db.stock_reservations.findMany.mockResolvedValue([]);

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "already settled",
    });

    expect(db.products.updateMany).not.toHaveBeenCalled();
  });

  it("writes no product when the session has no rows, and says so at error", async () => {
    // The legacy aggregate release is gone (row 281). A session the table has no
    // row for never took a hold through it, so there is nothing to give back and
    // the counter is not touched: the old path decremented reservedStock by the
    // lines it was handed, which on a live database took another buyer's hold.
    db.stock_reservations.findMany.mockResolvedValue([]);

    const result = await releaseReservation({
      sessionId: "session-legacy",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "legacy",
    });

    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ released: 0, stuck: 0 });
    const logger = (globalThis as any).__logger;
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("No reservation rows for session session-legacy (legacy); nothing was released."),
    );
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it("writes no product when the release names no session at all", async () => {
    // A release with no session id cannot be tied to a hold. It used to land in
    // the same aggregate decrement, so a caller that lost the id gave units back
    // it did not own; now it is an error line and no write.
    const result = await releaseReservation({
      sessionId: null,
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "no session",
    });

    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(db.stock_reservations.count).not.toHaveBeenCalled();
    expect(result).toEqual({ released: 0, stuck: 0 });
    expect((globalThis as any).__logger.error).toHaveBeenCalledWith(
      expect.stringContaining("No reservation rows for session (none) (no session); nothing was released."),
    );
  });

  it("only looks at the products it was given when a session is narrowed", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "one order cancelled",
    });

    expect(db.stock_reservations.findMany).toHaveBeenCalledWith({
      where: {
        sessionId: "session-1",
        state: "held",
        productId: { in: ["product-1"] },
      },
      select: { id: true, productId: true, quantity: true },
    });
  });

  it("skips a line whose reservation is not there instead of failing", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });

    // Nothing to work from reports no rows released and nothing stuck, rather
    // than throwing at the caller that is closing an order.
    await expect(
      releaseReservation({
        sessionId: "session-legacy",
        items: [{ productId: "product-1", quantity: 2 }],
        reason: "test",
      }),
    ).resolves.toEqual({ released: 0, stuck: 0 });
  });

});

describe("commitReservation", () => {
  afterEach(resetSeededDoubles);
  it("sells one order's hold and leaves the other shop's hold alone", async () => {
    // One cart, two shops: order A completes, order B is cancelled later.
    const t = tx();
    t.stock_reservations.findFirst.mockResolvedValue({ id: "row-a", quantity: 2 });

    const committed = await commitReservation(t, {
      sessionId: "session-1",
      orderId: "order-a",
      items: [{ productId: "product-a", quantity: 2 }],
    });

    expect(committed).toEqual(["product-a"]);
    expect(t.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-a", state: "held" },
      data: { state: "committed", orderId: "order-a" },
    });
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-a", reservedStock: { gte: 2 } },
      data: { reservedStock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
    // Order B's product is never touched by order A's commit.
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });

  it("commits a row only once when the same order is confirmed twice", async () => {
    const t = tx();
    t.stock_reservations.findFirst.mockResolvedValue({ id: "row-a", quantity: 2 });
    t.stock_reservations.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const details = {
      sessionId: "session-1",
      orderId: "order-a",
      items: [{ productId: "product-a", quantity: 2 }],
    };
    await commitReservation(t, details);
    await commitReservation(t, details);

    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });

  it("commits the row but reports nothing converted when the counter is short", async () => {
    // The row is sold; the counter had nothing to give up, so the caller takes
    // the units from available stock and the mismatch is logged.
    const t = tx();
    t.stock_reservations.findFirst.mockResolvedValue({ id: "row-a", quantity: 2 });
    db.products.updateMany.mockResolvedValue({ count: 0 });

    const committed = await commitReservation(t, {
      sessionId: "session-1",
      orderId: "order-a",
      items: [{ productId: "product-a", quantity: 2 }],
    });

    expect(committed).toEqual([]);
    expect(t.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-a", state: "held" },
      data: { state: "committed", orderId: "order-a" },
    });
    // The loss is recorded on the row, not only logged: the units this
    // reservation failed to convert stay in reservedStock with nothing behind
    // them, and this marker is what attributes them to an order and a product.
    expect(t.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-a" },
      data: { reservationLostAt: expect.any(Date) },
    });
  });

  it("reports nothing committed for a session from before the table existed", async () => {
    const t = tx();
    t.stock_reservations.findFirst.mockResolvedValue(null);

    const committed = await commitReservation(t, {
      sessionId: "session-legacy",
      orderId: "order-a",
      items: [{ productId: "product-a", quantity: 2 }],
    });

    expect(committed).toEqual([]);
    expect(db.products.updateMany).not.toHaveBeenCalled();
  });
});

describe("RESERVATION_MINUTES", () => {
  it("defaults to the 10-minute checkout window", () => {
    expect(RESERVATION_MINUTES).toBe(10);
  });
});

describe("releaseReservation when the counter cannot cover the row", () => {
  afterEach(resetSeededDoubles);
  it("returns the stock once and never twice", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });
    // The second call finds the row released and touches no stock.
    db.stock_reservations.updateMany.mockResolvedValueOnce({ count: 0 });
    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release again",
    });

    // One give-back for two releases: the second found the row already released
    // and never reached the product.
    expect(rawUpdates()).toHaveLength(1);
    expect(rawUpdates()[0][0].updates[0].q).toEqual({
      _id: { $oid: "product-1" },
      $or: [{ reservedStock: null }, { reservedStock: { $gte: 2 } }],
    });
  });

  it("leaves the row held when the counter has nothing to give back", async () => {
    // Marking it released would leave the units in reservedStock with no row
    // behind them: an excess, which the reconcile never lowers. Held, the
    // shortfall is what it repairs, and the next release completes.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
    ]);
    db.$runCommandRaw.mockImplementation(rawAnswers({ matched: 0 }));

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    const logger = (globalThis as any).__logger;
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("stays held: reservedStock does not cover it"),
    );
    // Nothing was handed back, so the counter and the row still agree that the
    // units are reserved.
    expect(rawUpdates()).toHaveLength(1);
  });
});

describe("moving a replaced session's holds", () => {
  const tx = () => asTransactionClient({
    stock_reservations: {
      findMany: jest.fn(async () => [{ id: "row-1", quantity: 2 }]),
      updateMany: jest.fn(async () => ({ count: 1 })),
      count: jest.fn(async () => 0),
      create: jest.fn(async () => ({ id: "row-2" })),
    },
  });

  it("names the marker's duplicate key as a race, so the checkout retries instead of 500ing", async () => {
    // Two tabs replacing the same old session both find it empty and both write its marker for
    // the same product; the unique key refuses the second, and inside a MongoDB transaction that
    // aborts it. It is a race the next attempt wins, not a fault, so it travels as the named error
    // the retry loop reads - the same one the reservation create throws.
    const client = tx();
    const duplicate: any = new Error("Unique constraint failed on the fields: (`sessionId`,`productId`)");
    duplicate.code = "P2002";
    client.stock_reservations.create.mockRejectedValueOnce(duplicate);

    await expect(
      transferHeldRows(client as any, "old-session", "new-session", [
        { id: "product-a", quantity: 2 },
      ]),
    ).rejects.toBeInstanceOf(ReservationRaceError);
  });

  it("leaves anything that is not a duplicate key alone", async () => {
    // A missing column or a bad value is a defect, and naming it a race would hide it behind a
    // retry that cannot help.
    const client = tx();
    const fault: any = new Error("Unknown argument `sessionId`");
    client.stock_reservations.create.mockRejectedValueOnce(fault);

    await expect(
      transferHeldRows(client as any, "old-session", "new-session", [
        { id: "product-a", quantity: 2 },
      ]),
    ).rejects.toBe(fault);
  });
});
