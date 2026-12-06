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
    warn: jest.fn(),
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
  RESERVATION_MINUTES,
} from "../../apps/order-service/src/utils/stock-reservation";
import { ValidationError } from "@packages/error-handler";

const db = prisma as any;

// A transaction handle that talks to the same mocked collections.
const tx = () => ({
  products: db.products,
  stock_reservations: {
    ...db.stock_reservations,
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: "row" }),
  },
});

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
  db.$runCommandRaw.mockResolvedValue({ cursor: { firstBatch: [] } });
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
      where: { id: "product-1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, reservedStock: { increment: 2 } },
    });
    expect(db.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "product-2", stock: { gte: 1 } },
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
      where: { id: "product-1", stock: { gte: 5 } },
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
      where: { id: "product-1", stock: { gte: 12 } },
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
});

describe("releaseReservation", () => {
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
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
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
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });

  it("logs a counter move that fails inside the transaction and releases the next row", async () => {
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "product-1", quantity: 2 },
      { id: "row-2", productId: "product-2", quantity: 1 },
    ]);
    // Not a write conflict: that one is retried now, and this test is about a
    // failure that is not going to clear on a second try.
    db.products.updateMany.mockRejectedValueOnce(new Error("db hiccup"));

    await releaseReservation({
      sessionId: "session-1",
      items: [
        { productId: "product-1", quantity: 2 },
        { productId: "product-2", quantity: 1 },
      ],
      reason: "test release",
    });

    // The failed row is rolled back with its claim, and the other row still goes.
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.products.updateMany).toHaveBeenCalledTimes(2);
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
    db.products.updateMany.mockResolvedValue({ count: 0 });

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 0, stuck: 1 });
    // One attempt: this is the case the reconcile repairs, not a race.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // The miss path looks the product up once to tell a short counter from a
    // missing product or an absent one, and only then decides.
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
    db.products.updateMany.mockResolvedValue({ count: 0 });
    db.products.findUnique.mockResolvedValue(null);

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    // The conditional counter move was the only product write: there is nothing
    // to give the units back to.
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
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
    db.products.updateMany.mockResolvedValueOnce({ count: 0 });
    // The shape Prisma actually returns for a product with no reservedStock key:
    // the schema default, present as a number. A mock returning `null` would be
    // a shape this model cannot produce.
    db.products.findUnique.mockResolvedValue({ id: "product-1", reservedStock: 0 });
    db.$runCommandRaw.mockResolvedValue({
      cursor: { firstBatch: [{ _id: { $oid: "product-1" } }] },
    });

    const out = await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "test release",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    expect(db.products.updateMany).toHaveBeenLastCalledWith({
      where: { id: "product-1" },
      data: { stock: { increment: 2 } },
    });
    const logger = (globalThis as any).__logger;
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("no reservedStock counter"),
    );
    // Asked the way the reconcile asks it: a raw find filtered on the field
    // being absent, not a where-clause Prisma would reject for a required Int.
    expect(db.$runCommandRaw).toHaveBeenCalledWith(
      expect.objectContaining({
        find: "products",
        filter: { _id: { $oid: "product-1" }, reservedStock: null },
      }),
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

    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });

  it("releases nothing when the session's rows are all committed or released", async () => {
    // The session is tracked by the table but holds nothing: a second release
    // must not fall through to the aggregate counter.
    db.stock_reservations.count.mockResolvedValue(2);
    db.stock_reservations.findMany.mockResolvedValue([]);

    await releaseReservation({
      sessionId: "session-1",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "already settled",
    });

    expect(db.products.updateMany).not.toHaveBeenCalled();
  });

  it("falls back to the counter for a session that has no rows", async () => {
    db.stock_reservations.findMany.mockResolvedValue([]);

    await releaseReservation({
      sessionId: "session-legacy",
      items: [{ productId: "product-1", quantity: 2 }],
      reason: "legacy",
    });

    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
    });
  });

  it("gives a legacy hold back once when the cart held two lines of one product", async () => {
    // No rows to work from, so the counter is the only record. Two lines of one
    // product are one hold: releasing them line by line would give the second
    // line's units back twice.
    db.stock_reservations.findMany.mockResolvedValue([]);

    await releaseReservation({
      sessionId: "session-legacy",
      items: [
        { productId: "product-1", quantity: 2 },
        { productId: "product-1", quantity: 3 },
      ],
      reason: "legacy",
    });

    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 5 } },
      data: { stock: { increment: 5 }, reservedStock: { decrement: 5 } },
    });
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

    // The legacy aggregate path has no row that can be stuck, so it reports no
    // rows released and nothing stuck.
    await expect(
      releaseReservation({
        sessionId: "session-legacy",
        items: [{ productId: "product-1", quantity: 2 }],
        reason: "test",
      }),
    ).resolves.toEqual({ released: 0, stuck: 0 });
  });

  it("keeps releasing the rest when one legacy line errors", async () => {
    db.products.updateMany
      .mockRejectedValueOnce(new Error("db hiccup"))
      .mockResolvedValueOnce({ count: 1 });

    await releaseReservation({
      sessionId: "session-legacy",
      items: [
        { productId: "product-1", quantity: 2 },
        { productId: "product-2", quantity: 1 },
      ],
      reason: "test",
    });

    expect(db.products.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe("commitReservation", () => {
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

    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "product-1", reservedStock: { gte: 2 } },
      data: {
        stock: { increment: 2 },
        reservedStock: { decrement: 2 },
      },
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
    db.products.updateMany.mockResolvedValue({ count: 0 });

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
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
  });
});
