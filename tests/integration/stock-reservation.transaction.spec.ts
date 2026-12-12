/**
 * The release, against a real MongoDB replica set.
 *
 * Why this file exists: the release claims the row and gives the units back in one
 * transaction, and the give-back is a raw `update` command with a pipeline.
 * Whether that command runs inside the transaction is what makes the release
 * all-or-nothing, and it is not something Prisma documents: `$runCommandRaw` is
 * handed the session on this stack (client 6.13.0, engine 6.10.1, mongod 7.0.x),
 * and nothing promises the next version will keep doing it.
 *
 * If a driver ever stops attaching the session, the raw write still lands and every
 * other test in the suite still passes - the release would just stop being atomic.
 * The first test here is the only thing that would notice, which is why it asserts
 * on the stored document rather than on a return value.
 *
 * Needs a replica set, because transactions do:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { Prisma, PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: these tests empty the two
// collections they use, and a fallback would point them at whatever database the
// service is configured for. Unset means the suite fails, loudly.
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
// Which handle the release's raw commands went through. The transaction handle
// routes through the root client's method, so a spy on the client cannot tell them
// apart; the handle itself is what has to be watched.
let rawOnTransaction: any[];
let releaseReservation: (details: {
  sessionId?: string | null;
  items: Array<{ productId: string; quantity: number }>;
  reason: string;
}) => Promise<{ released: number; stuck: number }>;
let reserveCartStock: (tx: any, cart: Array<{ id: string; quantity: number }>, sessionId: string) => Promise<void>;
let commitReservation: (
  tx: any,
  details: { sessionId: string; orderId: string; items: Array<{ productId: string; quantity: number }> },
) => Promise<string[]>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const OLD = "2020-01-01T00:00:00Z";

const insertProduct = async (stock: number, reserved?: number | null) => {
  const _id = hexId();
  // The same shape as the coupon insert: raw EJSON, typed as JSON. The optional
  // counter is spread in because InputJsonObject's index signature is readonly.
  const document: Prisma.InputJsonObject = {
    _id: { $oid: _id },
    title: "test product",
    stock,
    // A real product document has the counter; the commit below increments it,
    // and a document written without it is not what the app stores.
    totalSales: 0,
    updatedAt: { $date: OLD },
    ...(reserved !== undefined ? { reservedStock: reserved } : {}),
  };
  const res: any = await prisma.$runCommandRaw({ insert: "products", documents: [document] });
  if (res.n !== 1) throw new Error(`insert failed: ${JSON.stringify(res)}`);
  return _id;
};

const readProduct = async (productId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "products",
    filter: { _id: { $oid: productId } },
  });
  return res.cursor.firstBatch[0];
};

const insertRow = async (sessionId: string, productId: string, quantity: number) => {
  const _id = hexId();
  const res: any = await prisma.$runCommandRaw({
    insert: "stock_reservations",
    documents: [
      {
        _id: { $oid: _id },
        sessionId,
        productId: { $oid: productId },
        quantity,
        state: "held",
        createdAt: { $date: OLD },
        updatedAt: { $date: OLD },
      },
    ],
  });
  if (res.n !== 1) throw new Error(`insert failed: ${JSON.stringify(res)}`);
  return _id;
};

const readRow = async (rowId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "stock_reservations",
    filter: { _id: { $oid: rowId } },
  });
  return res.cursor.firstBatch[0];
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/stock-reservation.transaction.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and the release is all-or-nothing.",
    );
  }
  // The client reads the URL when the module is loaded, so this has to be set first,
  // and both modules are required here rather than imported at the top of the file
  // for that reason.
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ releaseReservation, reserveCartStock, commitReservation } = require(
    "../../apps/order-service/src/utils/stock-reservation"
  ));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "products", deletes: [{ q: {}, limit: 0 }] });
  await prisma.$runCommandRaw({ delete: "stock_reservations", deletes: [{ q: {}, limit: 0 }] });

  // Watch both handles: the release has to send its give-back through the one the
  // transaction handed it, and a give-back on the root client autocommits outside
  // the transaction the claim is in.
  rawOnTransaction = [];
  const realTransaction = prisma.$transaction.bind(prisma);
  jest.spyOn(prisma, "$transaction").mockImplementation((async (arg: any, options?: any) => {
    if (typeof arg !== "function") return realTransaction(arg, options);
    return realTransaction(async (tx: any) => {
      // A proxy, not an assignment: writing to the transaction handle's own
      // property writes through to the client, and the client is then left holding a
      // method bound to a transaction that has already closed.
      const wrapped = new Proxy(tx, {
        get(target, property) {
          if (property === "$runCommandRaw") {
            return (command: any) => {
              rawOnTransaction.push(command);
              return target.$runCommandRaw(command);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return arg(wrapped);
    }, options);
  }) as any);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const expectGiveBackOnTheTransaction = () => {
  // At least one give-back, and every one of them went through the handle the
  // transaction handed over. Sending it to the client instead autocommits: the
  // units go back on the shelf and a claim that then rolls back leaves them counted
  // as reserved as well. A spy on the client cannot see the difference - the handle
  // routes through it - so the handle is what is wrapped above.
  //
  // The count is attempts, not writes. `releaseHeldRow` re-runs its transaction
  // when it loses a write race to another writer of the same product, and each
  // attempt issues the give-back again, so a correct release under contention
  // records two or three commands and exactly one of them commits. Asserting one
  // made a retry fail and a single uncontended attempt pass, which punished the
  // code for being resilient. What the guard has to catch is a give-back that
  // never reached the handle - that records zero.
  expect(rawOnTransaction.filter((command: any) => command?.update).length).toBeGreaterThan(0);
};

it("rolls a raw write back with the transaction it ran in", async () => {
  // Guards one thing only: that a raw command sent through a transaction handle
  // joins the session at all, which is a runtime property of the driver and not a
  // documented one. It does NOT catch the release sending its give-back to the root
  // client instead of the handle it was given - that write autocommits either way,
  // so this test still passes. `expectGiveBackOnTheTransaction` is what covers that,
  // and it is the assertion to keep when this file is edited.
  const productId = await insertProduct(10);

  await expect(
    prisma.$transaction(async (tx) => {
      const res: any = await tx.$runCommandRaw({
        update: "products",
        updates: [{ q: { _id: { $oid: productId } }, u: { $set: { stock: 999 } } }],
      });
      // It really ran inside the session, so the only question is whether the
      // abort takes it with it.
      expect(res.n).toBe(1);
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");

  expect((await readProduct(productId)).stock).toBe(10);
});

it("gives the units back and leaves an absent counter absent", async () => {
  const productId = await insertProduct(10);
  const rowId = await insertRow("session-absent", productId, 2);

  const out = await releaseReservation({
    sessionId: "session-absent",
    items: [{ productId, quantity: 2 }],
    reason: "integration",
  });

  expect(out).toEqual({ released: 1, stuck: 0 });
  expectGiveBackOnTheTransaction();
  const product = await readProduct(productId);
  expect(product.stock).toBe(12);
  // Still absent, not written as zero: absent reads as zero once the row holds
  // nothing, and writing a counter here would invent one.
  expect(product.reservedStock).toBeUndefined();
  // The counter moved, so the timestamp has to move with it.
  expect(new Date(product.updatedAt.$date).getTime()).toBeGreaterThan(new Date(OLD).getTime());
  expect((await readRow(rowId)).state).toBe("released");
});

it("decrements a counter that covers the row, in the same write", async () => {
  const productId = await insertProduct(10, 4);
  const rowId = await insertRow("session-covered", productId, 2);

  const out = await releaseReservation({
    sessionId: "session-covered",
    items: [{ productId, quantity: 2 }],
    reason: "integration",
  });

  expect(out).toEqual({ released: 1, stuck: 0 });
  expectGiveBackOnTheTransaction();
  const product = await readProduct(productId);
  expect(product.stock).toBe(12);
  expect(product.reservedStock).toBe(2);
  expect(new Date(product.updatedAt.$date).getTime()).toBeGreaterThan(new Date(OLD).getTime());
  expect((await readRow(rowId)).state).toBe("released");
});

it("writes nothing and keeps the row held when the counter is short", async () => {
  const productId = await insertProduct(10, 0);
  const rowId = await insertRow("session-short", productId, 2);

  const out = await releaseReservation({
    sessionId: "session-short",
    items: [{ productId, quantity: 2 }],
    reason: "integration",
  });

  // The reconcile raises short counters; the row stays held so the shortfall keeps
  // an owner, and the claim rolled back with the write that did not happen.
  expect(out).toEqual({ released: 0, stuck: 1 });
  expectGiveBackOnTheTransaction();
  const product = await readProduct(productId);
  expect(product.stock).toBe(10);
  expect(product.reservedStock).toBe(0);
  expect(product.updatedAt.$date).toBe(OLD);
  expect((await readRow(rowId)).state).toBe("held");
});

it("treats an explicitly null counter as absent rather than subtracting from null", async () => {
  // `$type` alone reports a null as present, and `$subtract: [null, 2]` would then
  // put the counter back to null while the stock went up.
  const productId = await insertProduct(10, null);
  const rowId = await insertRow("session-null", productId, 2);

  const out = await releaseReservation({
    sessionId: "session-null",
    items: [{ productId, quantity: 2 }],
    reason: "integration",
  });

  expect(out).toEqual({ released: 1, stuck: 0 });
  expectGiveBackOnTheTransaction();
  const product = await readProduct(productId);
  expect(product.stock).toBe(12);
  expect(product.reservedStock).toBeUndefined();
  expect((await readRow(rowId)).state).toBe("released");
});

describe("releaseReservation honours the quantities it is given", () => {
  // The tracked path used to release a whole row for any product the caller
  // named, whatever quantity it named. The units went back on sale while the
  // order they were held for still needed them, and another buyer took them.
  it("gives back only the units it was asked for, and keeps the rest held", async () => {
    // Three units held by one session, none of them available.
    const productId = await insertProduct(0, 3);
    const rowId = await insertRow("session-cut", productId, 3);

    const out = await releaseReservation({
      sessionId: "session-cut",
      items: [{ productId, quantity: 1 }],
      reason: "cart cut from three to two",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    const product = await readProduct(productId);
    expect(product.stock).toBe(1);
    expect(product.reservedStock).toBe(2);
    // The row is still the record of what the session holds: one unit given
    // back, two still held.
    const row = await readRow(rowId);
    expect(row.state).toBe("held");
    expect(row.quantity).toBe(2);
  });

  it("does not put the units it kept in front of another buyer, with both buyers at once", async () => {
    // The measured failure: three units, all held by session A. A's cart is cut
    // from three to one, so two go back and one is still A's.
    const productId = await insertProduct(0, 3);
    await insertRow("session-a", productId, 3);
    const released = await releaseReservation({
      sessionId: "session-a",
      items: [{ productId, quantity: 2 }],
      reason: "cart cut from three to one",
    });
    expect(released).toEqual({ released: 1, stuck: 0 });
    expect((await readProduct(productId)).stock).toBe(2);

    // B wants all three. Only the two that went back may be sold: the third is
    // still A's, and the product's conditional update is what decides it - the
    // same write that keeps two buyers from taking one last unit.
    await expect(
      prisma.$transaction((tx) =>
        reserveCartStock(tx, [{ id: productId, quantity: 3 }], "session-b"),
      ),
    ).rejects.toThrow(/not have enough stock/);

    // On the base tree that line is what fails: the release took all three,
    // B's three were allowed, and A's order then completed from available stock
    // with nothing reserved - four units sold from three.
    const committed = await prisma.$transaction((tx) =>
      commitReservation(tx, {
        sessionId: "session-a",
        orderId: "64b7f0f0f0f0f0f0f0f0f0a1",
        items: [{ productId, quantity: 1 }],
      }),
    );
    expect(committed).toEqual([productId]);

    // B takes the two that were released, and the product ends with exactly
    // three units sold, none reserved, none left.
    await prisma.$transaction((tx) =>
      reserveCartStock(tx, [{ id: productId, quantity: 2 }], "session-b"),
    );
    await prisma.$transaction((tx) =>
      commitReservation(tx, {
        sessionId: "session-b",
        orderId: "64b7f0f0f0f0f0f0f0f0f0b2",
        items: [{ productId, quantity: 2 }],
      }),
    );
    const product = await readProduct(productId);
    expect(product.totalSales).toBe(3);
    expect(product.reservedStock ?? 0).toBe(0);
    expect(product.stock).toBe(0);
  });

  it("releases what is there when the caller names more than the row holds", async () => {
    // A caller naming the whole order still works when the session holds less:
    // the row goes, and nothing is invented to make up the difference.
    const productId = await insertProduct(0, 2);
    const rowId = await insertRow("session-short-hold", productId, 2);

    const out = await releaseReservation({
      sessionId: "session-short-hold",
      items: [{ productId, quantity: 3 }],
      reason: "order of three, hold of two",
    });

    expect(out).toEqual({ released: 1, stuck: 0 });
    expect((await readProduct(productId)).stock).toBe(2);
    expect((await readRow(rowId)).state).toBe("released");
  });
});
