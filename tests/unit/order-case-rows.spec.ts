// One reader for an order's cases, for a column that holds two types of id.
//
// `order_cases.orderId` is `@db.ObjectId`, so a typed filter cannot see a row holding a plain
// string - and every read that uses it decides something about money, in the permissive
// direction: a release that counts zero holding cases pays out, a close that sees no other
// holding case pools a figure. This pins the match, the parser and the count.
// The module imports the client for its default, which these cases never use: each one
// passes the client it wants, which is the property under test.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { orderIdEitherType, parseMongoValue, readOrderCases, countOrderCasesWhere } from "../../apps/order-service/src/utils/order-case-rows";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";

const client = (rows: any[]) => ({ order_cases: { aggregateRaw: caseRowsAggregateRaw(rows) } }) as any;

it("asks for the id in both types the column can hold", () => {
  // A copy of this line that spells only { $oid } is a filter that answers "no case" about a
  // case that exists.
  expect(orderIdEitherType("abc")).toEqual({ $in: [{ $oid: "abc" }, "abc"] });
});

it("reads a case whose order id is a plain string, which a typed filter cannot see", async () => {
  const rows = await readOrderCases(client([{ id: "case-1", orderId: "order-1", status: "open" }]), "order-1");

  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe("case-1");
  expect(rows[0].status).toBe("open");
});

it("counts by the caller's own predicate, and only over that order's rows", async () => {
  const store = [
    { id: "case-1", orderId: "order-1", status: "open" },
    { id: "case-2", orderId: "order-1", status: "decided", refundStatus: "manual_settled" },
    { id: "case-3", orderId: "order-2", status: "open" },
  ];

  expect(await countOrderCasesWhere(client(store), "order-1", (row) => row.status === "open")).toBe(1);
  expect(await countOrderCasesWhere(client(store), "order-1", (row) => row.refundStatus === "manual_settled")).toBe(1);
  expect(await countOrderCasesWhere(client(store), "order-1", () => true)).toBe(2);
  expect(await countOrderCasesWhere(client(store), "order-3", () => true)).toBe(0);
});

it("parses the database's own encoding back into values a caller can compare", async () => {
  expect(parseMongoValue({ $oid: "x" })).toBe("x");
  expect(parseMongoValue({ $date: "2026-12-01T00:00:00.000Z" })).toEqual(new Date("2026-12-01T00:00:00.000Z"));
  expect(parseMongoValue({ $date: { $numberLong: "1764547200000" } })).toEqual(new Date(1764547200000));
  expect(parseMongoValue({ $numberLong: "42" })).toBe(42);
  expect(parseMongoValue([{ $oid: "a" }, { $numberInt: "7" }])).toEqual(["a", 7]);
  expect(parseMongoValue({ fileId: "f1", path: "/case_photos/p1.webp" })).toEqual({ fileId: "f1", path: "/case_photos/p1.webp" });
});

it("keeps a Date a Date, rather than emptying it into an object", () => {
  // A Date has no enumerable keys, so the object branch would return {} - the one input that
  // quietly loses the value the readers sort and compare on.
  const now = new Date("2026-12-01T00:00:00.000Z");
  expect(parseMongoValue(now)).toBe(now);
  expect((parseMongoValue([now]) as unknown[])[0]).toBe(now);
  expect(parseMongoValue({ decidedAt: now })).toEqual({ decidedAt: now });
});

it("fails the read on a $date it cannot read, instead of returning Invalid Date", () => {
  // Every comparison against Invalid Date is false, which is a silent wrong answer.
  expect(() => parseMongoValue({ $date: "1764547200000" })).toThrow(/unreadable \$date/);
});

it("fails the read on a BSON value it cannot decode, rather than passing it to a caller", () => {
  // A { $timestamp } compared with > against a date answers false and a { $numberLong } added
  // to a total answers NaN, both with nothing thrown - the silent class this module removes.
  expect(() => parseMongoValue({ $timestamp: { t: 1, i: 1 } })).toThrow(/unmodelled BSON value \$timestamp/);
});

it("reads a row's dates as dates, so a comparison against a threshold is about the date", async () => {
  const rows = await readOrderCases(
    client([{ id: "case-1", orderId: "order-1", status: "decided", decidedAt: "2026-12-05T09:00:00.000Z" }]),
    "order-1"
  );

  expect(rows[0].decidedAt).toBeInstanceOf(Date);
  expect(rows[0].decidedAt.getTime()).toBe(new Date("2026-12-05T09:00:00.000Z").getTime());
});

it("treats an empty reply as no cases and any other non-list reply as a failed read", async () => {
  expect(await readOrderCases({ order_cases: { aggregateRaw: jest.fn(async () => null) } } as any, "order-1")).toEqual([]);
  expect(await readOrderCases({ order_cases: { aggregateRaw: jest.fn(async () => []) } } as any, "order-1")).toEqual([]);
  await expect(
    readOrderCases({ order_cases: { aggregateRaw: jest.fn(async () => ({ n: 0 })) } } as any, "order-1")
  ).rejects.toThrow(/was not a list of rows/);
});

it("keeps the two arms apart, so a string row cannot match the ObjectId arm", async () => {
  // The double is named for the match, so it has to be able to fail on it: a store row whose
  // orderId is a plain string must match only the string arm, and a row whose orderId is
  // { $oid } only the ObjectId arm. Flattening both through String() would let a string row
  // answer the typed arm, and a mutation that dropped the string arm would stay green.
  // The same order, stored twice: one row holds the id as a plain string, the other as an
  // ObjectId. That is exactly the mixed column, and the two arms have to answer differently.
  const order = "5f2b8c1e9a7d4b0012ab34cd";
  const store = [
    { id: "case-plain", orderId: order, status: "open" },
    { id: "case-oid", orderId: { $oid: order }, status: "open" },
  ];
  const aggregate = caseRowsAggregateRaw(store);

  const bothArms = (await aggregate({ pipeline: [{ $match: { orderId: orderIdEitherType(order) } }] })) as any[];
  expect(bothArms.map((row) => row._id.$oid).sort()).toEqual(["case-oid", "case-plain"]);

  const typedArmOnly = (await aggregate({
    pipeline: [{ $match: { orderId: { $in: [{ $oid: order }] } } }],
  })) as any[];
  expect(typedArmOnly.map((row) => row._id.$oid)).toEqual(["case-oid"]);

  const stringArmOnly = (await aggregate({
    pipeline: [{ $match: { orderId: { $in: [order] } } }],
  })) as any[];
  expect(stringArmOnly.map((row) => row._id.$oid)).toEqual(["case-plain"]);
});

it("fails closed when the driver would refuse the ObjectId literal", async () => {
  // "order-1" is not a 24-hex string, so the driver refuses `{ $oid: "order-1" }` and the read
  // throws: the case is undecidable rather than decided the wrong way. Fixtures use readable
  // ids, so the double models this only when a case asks for it.
  const aggregate = caseRowsAggregateRaw([{ id: "case-1", orderId: "order-1", status: "open" }], {
    strictObjectIdRequest: true,
  });

  await expect(aggregate({ pipeline: [{ $match: { orderId: orderIdEitherType("order-1") } }] })).rejects.toThrow(
    /not a valid ObjectId/
  );
});

