// The boot assertion: the order number's guard is on the database, or the service does not
// start.
//
// The unique index is what makes a duplicate number impossible, Prisma cannot declare a
// partial index, and `prisma db push` therefore never creates it. A deploy that skips the
// script serves with no guard at all, and nothing in the schema notices. This assertion is
// what turns that into a service that refuses to start - and these cases pin what it accepts
// and what it refuses, because a matcher that accepts the wrong shape is a guard that reports
// green over a database with no guard on it.
import {
  ORDER_NUMBER_INDEX,
  assertOrderNumberIndex,
} from "../../apps/order-service/src/utils/order-number-index";

const partial = (overrides: Record<string, any> = {}) => ({
  name: ORDER_NUMBER_INDEX,
  key: { orderNumber: 1 },
  unique: true,
  partialFilterExpression: { orderNumber: { $gt: "" } },
  ...overrides,
});

const client = (
  indexes: any[],
  counter: any = { _id: "order_number", seq: 1042 },
  highest: number | null = null,
  unreadable: string | null = null,
) => ({
  $runCommandRaw: jest.fn(async (command: any) =>
    command?.aggregate === "orders"
      ? {
          cursor: {
            firstBatch:
              highest === null && unreadable === null
                ? []
                : [{ highest, unreadable: unreadable === null ? 0 : 1, unreadableSample: unreadable }],
          },
        }
      : { cursor: { firstBatch: indexes } },
  ),
  order_number_counter: {
    findUnique: jest.fn(async () => counter),
    upsert: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
});

it("accepts the partial unique index over the rows that carry a number", async () => {
  const db = client([{ name: "_id_", key: { _id: 1 } }, partial()]);
  await expect(assertOrderNumberIndex(db as any)).resolves.toEqual({
    index: ORDER_NUMBER_INDEX,
    seededCounter: false,
  });
  expect(db.order_number_counter.upsert).not.toHaveBeenCalled();
});

it("accepts a hand-written index under another name, matched by shape", async () => {
  // A person with a shell may have created the same guard under a name of their own. That is a
  // correct database, and refusing it would stop a service over nothing.
  const db = client([partial({ name: "orders_orderNumber_1" })]);
  await expect(assertOrderNumberIndex(db as any)).resolves.toMatchObject({
    index: "orders_orderNumber_1",
  });
});

it("refuses a plain unique index, which allows exactly one order without a number", async () => {
  // MongoDB indexes a missing field as null, so a plain unique key on the column cannot even be
  // built over a collection of legacy orders - and where it exists it means something else.
  const db = client([partial({ partialFilterExpression: undefined })]);
  await expect(assertOrderNumberIndex(db as any)).rejects.toThrow(/no partial unique index/);
});

it("refuses a sparse index, which skips exactly the rows the guard is for", async () => {
  const db = client([partial({ sparse: true })]);
  await expect(assertOrderNumberIndex(db as any)).rejects.toThrow(/no partial unique index/);
});

it("refuses a unique index on another field, and one that is not unique", async () => {
  await expect(
    assertOrderNumberIndex(client([partial({ key: { orderId: 1 } })]) as any),
  ).rejects.toThrow(/no partial unique index/);
  await expect(
    assertOrderNumberIndex(client([partial({ unique: false })]) as any),
  ).rejects.toThrow(/no partial unique index/);
});

it("refuses a filter that does not cover exactly the rows carrying a number", async () => {
  // `$exists: true` admits an explicit null, which is not a number; a filter on another field
  // leaves the guard over the wrong set of documents.
  await expect(
    assertOrderNumberIndex(client([partial({ partialFilterExpression: { orderNumber: { $exists: true } } })]) as any),
  ).rejects.toThrow(/no partial unique index/);
});

it("names the deploy step when the collection cannot be read at all", async () => {
  const db = {
    $runCommandRaw: jest.fn(async () => {
      throw new Error("ns does not exist");
    }),
    order_number_counter: { findUnique: jest.fn(), upsert: jest.fn() },
  };
  await expect(assertOrderNumberIndex(db as any)).rejects.toThrow(
    /create-order-number-index\.mjs/,
  );
});

it("seeds the counter when the row is missing, at one below the first number", async () => {
  const db = client([partial()], null);
  await expect(assertOrderNumberIndex(db as any)).resolves.toEqual({
    index: ORDER_NUMBER_INDEX,
    seededCounter: true,
  });
  expect(db.order_number_counter.upsert).toHaveBeenCalledWith({
    where: { id: "order_number" },
    create: { id: "order_number", seq: 1000 },
    // Never a reset: a boot that found the row does not move it, and one that raced another
    // instance loses on the key rather than lowering the sequence.
    update: {},
  });
});

it("resumes above the highest number already written, not at the start", async () => {
  // The counter dropped on a database that has orders: seeding at 1000 would hand out numbers
  // already on orders, every checkout would fail on the unique index, and the service would be
  // down. It continues from what is there.
  const db = client([partial()], null, 1042);
  await expect(assertOrderNumberIndex(db as any)).resolves.toMatchObject({ seededCounter: true });
  expect(db.order_number_counter.upsert).toHaveBeenCalledWith({
    where: { id: "order_number" },
    create: { id: "order_number", seq: 1042 },
    update: {},
  });
});

it("refuses to seed over a number this platform does not write", async () => {
  const db = client([partial()], null, null, "hand-made");
  await expect(assertOrderNumberIndex(db as any)).rejects.toThrow(/not a number this platform writes/);
  expect(db.order_number_counter.upsert).not.toHaveBeenCalled();
});

it("recovers the highest NUMBER, not the highest label", async () => {
  // "ORD-9999" sorts above "ORD-10000" as a string, so a $max over the label answers 9999 on a
  // database that has reached 10000 - and seeding there makes the next checkout collide with a
  // number already in use. The pipeline is the fix, so the pipeline is what this pins: the
  // digits are converted and the maximum is taken over the number.
  const db = client([partial()], null, 10000);
  await expect(assertOrderNumberIndex(db as any)).resolves.toMatchObject({ seededCounter: true });
  expect(db.order_number_counter.upsert).toHaveBeenCalledWith({
    where: { id: "order_number" },
    create: { id: "order_number", seq: 10000 },
    update: {},
  });
  const aggregate = db.$runCommandRaw.mock.calls
    .map((call: any[]) => call[0])
    .find((command: any) => command?.aggregate === "orders");
  const pipeline = JSON.stringify(aggregate?.pipeline);
  expect(pipeline).toContain('"$convert"');
  // The maximum is guarded by the shape test, so a label that is not canonical cannot be the
  // high-water even on the path where an unreadable label is only a warning. The real proof of
  // what this returns is tests/integration/order-number-recovery-pipeline.spec.ts, which seeds
  // rows and asks a server; a fragment assertion cannot see a pipeline that does not run.
  expect(pipeline).toContain('"$max":{"$cond":["$shaped","$seq",null]}');
  expect(pipeline).not.toContain('"$max":"$seq"');
  expect(pipeline).not.toContain('"$max":"$orderNumber"');
});

it("treats losing the seeding race as success, because the row is what matters", async () => {
  const db = client([partial()], null);
  db.order_number_counter.upsert.mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "P2002" }));
  // The row is there, which is the requirement. The flag stays false because this boot did not
  // create it, and the log line it drives says "seeded" only when it did.
  await expect(assertOrderNumberIndex(db as any)).resolves.toEqual({
    index: ORDER_NUMBER_INDEX,
    seededCounter: false,
  });
});

it("raises a counter that exists but is behind the orders, and only upward", async () => {
  // The outage the index does not prevent: the counter reads 1000 while an order already carries
  // ORD-1001, so the first checkout proposes a number the index refuses, the increment rolls back
  // to 1000, and every attempt after that is stuck on the same duplicate.
  const db = client([partial()], { _id: "order_number", seq: 1000 }, 1001);
  await expect(assertOrderNumberIndex(db as any)).resolves.toMatchObject({ seededCounter: false });

  // Monotonic by construction: the guard is on the value, so two instances raising at once
  // cannot move it backwards and the loser matches nothing.
  expect(db.order_number_counter.updateMany).toHaveBeenCalledWith({
    where: { id: "order_number", seq: { lt: 1001 } },
    data: { seq: 1001 },
  });
});

it("leaves a counter that is ahead of the orders exactly where it is", async () => {
  // A gap in the sequence is cosmetic. Moving a counter backwards is how a number gets handed
  // out twice, so an ahead counter is never lowered.
  const db = client([partial()], { _id: "order_number", seq: 2000 }, 1042);
  await expect(assertOrderNumberIndex(db as any)).resolves.toMatchObject({ seededCounter: false });
  expect(db.order_number_counter.updateMany).not.toHaveBeenCalled();
});

it("reads the whole label when it decides which numbers it can trust", async () => {
  // ORD-1001-extra and ORD-0001 pass a test that only compares the first segment to the prefix
  // and converts the second, and both are labels this platform never writes.
  const db = client([partial()], null, 1042);
  await assertOrderNumberIndex(db as any);
  const aggregate = db.$runCommandRaw.mock.calls
    .map((call: any[]) => call[0])
    .find((command: any) => command?.aggregate === "orders");
  const pipeline = JSON.stringify(aggregate?.pipeline);
  expect(pipeline).toContain("$regexMatch");
  expect(pipeline).toContain("^ORD-[1-9][0-9]*$");
});
