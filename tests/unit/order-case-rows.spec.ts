// One reader for an order's cases, for a column that holds two types of id.
//
// `order_cases.orderId` is `@db.ObjectId`, so a typed filter cannot see a row holding a plain
// string - and every read that uses it decides something about money, in the permissive
// direction: a release that counts zero holding cases pays out, a close that sees no other
// holding case pools a figure. This pins the match, the parser and the count.
// The module imports the client for its default, which these cases never use: each one
// passes the client it wants, which is the property under test.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import {
  caseIdFromProjectedRow,
  countOrderCasesWhere,
  newestDecidedCaseFirst,
  newestOpenedCaseFirst,
  orderIdEitherType,
  parseMongoValue,
  readOrderCases,
  readOrderCasesForOrders,
  readWaitingCaseIds,
} from "../../apps/order-service/src/utils/order-case-rows";
import { caseRowsAggregateRaw, waitingCasesAggregateRaw, type CaseRowFixture } from "./helpers/order-case-rows-double";

const client = (rows: any[]) => ({ order_cases: { aggregateRaw: caseRowsAggregateRaw(rows) } }) as any;

it("asks for the id in both types the column can hold", () => {
  // A copy of this line that spells only { $oid } is a filter that answers "no case" about a
  // case that exists.
  expect(orderIdEitherType("abc")).toEqual({ $in: [{ $oid: "abc" }, "abc"] });
});

it("reads a case whose order id is a plain string, which a typed filter cannot see", async () => {
  const rows = await readOrderCases(client([{ id: CASE_A, orderId: "order-1", status: "open" }]), "order-1");

  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe(CASE_A);
  expect(rows[0].status).toBe("open");
});

it("counts by the caller's own predicate, and only over that order's rows", async () => {
  const store = [
    { id: CASE_A, orderId: "order-1", status: "open" },
    { id: CASE_B, orderId: "order-1", status: "decided", refundStatus: "manual_settled" },
    { id: CASE_C, orderId: "order-2", status: "open" },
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
    client([{ id: CASE_A, orderId: "order-1", status: "decided", decidedAt: "2026-12-05T09:00:00.000Z" }]),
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
  const aggregate = caseRowsAggregateRaw([{ id: CASE_A, orderId: "order-1", status: "open" }], {
    strictObjectIdRequest: true,
  });

  await expect(aggregate({ pipeline: [{ $match: { orderId: orderIdEitherType("order-1") } }] })).rejects.toThrow(
    /not a valid ObjectId/
  );
});


// The waiting read: the one whose zero is a permission. The seller-answer route records an
// answer when nothing is waiting, so every case below is about a way that answer could be
// recorded on a case that was waiting for it - a row the match cannot see, a condition dropped,
// or a reply shape read as empty.
const ORDER = "65f1a2b3c4d5e6f7a8b9c0d1";
const SHOP = "65f1a2b3c4d5e6f7a8b9c0d2";
const OTHER_SHOP = "65f1a2b3c4d5e6f7a8b9c0d3";
// Real ObjectId strings: the read hands its ids to a typed `where: { id }`, so a fixture id
// that is not one would be rejected by the parser this spec is about.
const CASE_A = "65f1a2b3c4d5e6f7a8b9c0e1";
const CASE_B = "65f1a2b3c4d5e6f7a8b9c0e2";
const CASE_C = "65f1a2b3c4d5e6f7a8b9c0e3";
const CASE_D = "65f1a2b3c4d5e6f7a8b9c0e4";

const waitingFixture = (over: Partial<CaseRowFixture> = {}): CaseRowFixture => ({
  id: CASE_A,
  orderId: { $oid: ORDER },
  shopId: { $oid: SHOP },
  status: "awaiting_seller",
  ...over,
});

const clientOf = (aggregateRaw: unknown) => ({ order_cases: { aggregateRaw } }) as any;

it("asks the waiting question in one bounded pipeline, in both types of both id columns", async () => {
  const aggregateRaw = waitingCasesAggregateRaw([waitingFixture()]);
  await readWaitingCaseIds(clientOf(aggregateRaw), ORDER, SHOP);

  expect(aggregateRaw.mock.calls[0][0].pipeline).toEqual([
    {
      $match: {
        orderId: { $in: [{ $oid: ORDER }, ORDER] },
        shopId: { $in: [{ $oid: SHOP }, SHOP] },
        status: "awaiting_seller",
        decidedAt: null,
      },
    },
    { $sort: { _id: -1 } },
    { $limit: 2 },
    { $project: { _id: 1 } },
  ]);
});

it("finds a waiting case whose order and shop ids are plain strings, which a typed filter cannot see", async () => {
  const aggregateRaw = waitingCasesAggregateRaw([waitingFixture({ orderId: ORDER, shopId: SHOP })]);

  expect(await readWaitingCaseIds(clientOf(aggregateRaw), ORDER, SHOP)).toEqual([CASE_A]);
});

it("does not count another shop's case, a case at another status, or one carrying a decision stamp", async () => {
  const rows = [
    waitingFixture({ id: CASE_A }),
    waitingFixture({ id: CASE_B, shopId: { $oid: OTHER_SHOP } }),
    waitingFixture({ id: CASE_C, status: "open" }),
    waitingFixture({ id: CASE_D, decidedAt: new Date("2026-12-07T09:00:00.000Z") }),
  ];

  expect(await readWaitingCaseIds(clientOf(waitingCasesAggregateRaw(rows)), ORDER, SHOP)).toEqual([CASE_A]);
});

it("keeps both arms of the decision stamp: a null one and an absent one are both undecided", async () => {
  // `unset("decidedAt")` spelled those two arms for the typed client, and on the raw pipeline
  // `{decidedAt: null}` is the same pair. Reading only one of them decides a case the other way.
  const rows = [waitingFixture({ id: CASE_A, decidedAt: null }), waitingFixture({ id: CASE_B })];

  expect(await readWaitingCaseIds(clientOf(waitingCasesAggregateRaw(rows)), ORDER, SHOP)).toEqual([
    CASE_A,
    CASE_B,
  ]);
});

it("stops at the two candidates a caller can act on", async () => {
  const rows = [waitingFixture({ id: CASE_A }), waitingFixture({ id: CASE_B }), waitingFixture({ id: CASE_C })];

  expect(await readWaitingCaseIds(clientOf(waitingCasesAggregateRaw(rows)), ORDER, SHOP)).toHaveLength(2);
});

it("answers an empty list as nothing waiting, which is the one shape that is a zero", async () => {
  expect(await readWaitingCaseIds(clientOf(waitingCasesAggregateRaw([])), ORDER, SHOP)).toEqual([]);
});

it("reads an absent or non-list reply as a failed read, not as nothing waiting", async () => {
  // The shared reader treats a null reply as empty, because its callers read empty as "this
  // order has no case". Here empty means "record the answer", so the two cannot be the same
  // shape: a reply nobody can read must not answer the question.
  for (const reply of [null, undefined, "not a list", { rows: [] }]) {
    const aggregateRaw = waitingCasesAggregateRaw([], { answer: () => reply });
    await expect(readWaitingCaseIds(clientOf(aggregateRaw), ORDER, SHOP)).rejects.toThrow(/not a list of rows/);
  }
});

it("reads a reply with more rows than the limit as a failed read", async () => {
  // The pipeline stops at two, so three rows is a reply the read did not ask for - not a longer
  // list to sort through.
  const rows = [waitingFixture({ id: CASE_A }), waitingFixture({ id: CASE_B }), waitingFixture({ id: CASE_C })];

  await expect(
    readWaitingCaseIds(clientOf(waitingCasesAggregateRaw(rows, { ignoreLimit: true })), ORDER, SHOP),
  ).rejects.toThrow(/answered 3 rows for a read limited to 2/);
});

describe("the projected id", () => {
  it("takes both shapes the driver answers with, and only an ObjectId string", () => {
    expect(caseIdFromProjectedRow({ _id: { $oid: ORDER } }, ORDER)).toBe(ORDER);
    expect(caseIdFromProjectedRow({ _id: ORDER }, ORDER)).toBe(ORDER);
    // Hex is case-insensitive to the client, and the value comes back as it arrived.
    expect(caseIdFromProjectedRow({ _id: { $oid: ORDER.toUpperCase() } }, ORDER)).toBe(ORDER.toUpperCase());
    // Everything else is a failed read rather than a candidate: `String()` on any of these would
    // hand the caller's typed `where: { id }` something it either refuses or cannot match.
    for (const bad of [undefined, null, "", "not-hex", "65f1a2b3c4d5e6f7a8b9c0", "65f1a2b3c4d5e6f7a8b9c0d1ff", 42, true, {}, [], { $oid: 42 }, { $oid: "not-hex" }, { $oid: { $oid: ORDER } }]) {
      expect(() => caseIdFromProjectedRow(bad, ORDER)).toThrow(/not an ObjectId the typed client can use/);
      expect(() => caseIdFromProjectedRow({ _id: bad }, ORDER)).toThrow(/not an ObjectId the typed client can use/);
    }
  });
});

it("rejects a row whose id the typed client cannot use, instead of stringifying it", async () => {
  for (const bad of [42, true, "", "not-hex", { $oid: 42 }, { $oid: "not-hex" }, {}]) {
    const aggregateRaw = jest.fn(async () => [{ _id: bad }]);
    await expect(readWaitingCaseIds(clientOf(aggregateRaw), ORDER, SHOP)).rejects.toThrow(
      /not an ObjectId the typed client can use/,
    );
  }
});

// The two orderings, by name.
//
// The call site says which one it wants, so a site that means "the case the seller is looking
// at" and one that means "the case the refund evidence is on" cannot be swapped by a mistyped
// key string: a wrong key sorts stably and plausibly, and on a money read that is a wrong
// answer with no red anywhere.
describe("the orderings a caller sorts with", () => {
  it("newest-opened first, with the id breaking a tie", () => {
    const rows = [
      { id: "a", openedAt: new Date("2026-12-01T10:00:00Z") },
      { id: "c", openedAt: new Date("2026-12-03T10:00:00Z") },
      { id: "b", openedAt: new Date("2026-12-03T10:00:00Z") },
      // No opened date sorts last: a row without the field cannot be the newest of anything.
      { id: "d", openedAt: null },
    ];
    expect([...rows].sort(newestOpenedCaseFirst).map((row) => row.id)).toEqual(["c", "b", "a", "d"]);
  });

  it("newest-decided first, then opened, then the id", () => {
    const rows = [
      // Decided later than everything else, opened before it: the decision is the first key.
      { id: "new-decision", decidedAt: new Date("2026-12-04T10:00:00Z"), openedAt: new Date("2026-11-01T10:00:00Z") },
      // Same millisecond as the row above, opened earlier: the second key decides.
      { id: "same-ms-older-case", decidedAt: new Date("2026-12-04T10:00:00Z"), openedAt: new Date("2026-10-01T10:00:00Z") },
      // Decided before both, opened after both: still last, because the decision comes first.
      { id: "old-decision", decidedAt: new Date("2026-12-01T10:00:00Z"), openedAt: new Date("2026-12-05T10:00:00Z") },
    ];
    expect([...rows].sort(newestDecidedCaseFirst).map((row) => row.id)).toEqual([
      "new-decision",
      "same-ms-older-case",
      "old-decision",
    ]);
  });

  it("sorts the same rows the same way whatever order they arrive in", () => {
    const rows = [
      { id: "a", decidedAt: new Date("2026-12-02T10:00:00Z"), openedAt: new Date("2026-12-01T10:00:00Z") },
      { id: "b", decidedAt: new Date("2026-12-02T10:00:00Z"), openedAt: new Date("2026-12-01T10:00:00Z") },
      { id: "c", decidedAt: new Date("2026-12-02T10:00:00Z"), openedAt: new Date("2026-12-01T10:00:00Z") },
    ];
    const once = [...rows].sort(newestDecidedCaseFirst).map((row) => row.id);
    const twice = [...rows].reverse().sort(newestDecidedCaseFirst).map((row) => row.id);
    expect(once).toEqual(["c", "b", "a"]);
    expect(twice).toEqual(once);
  });
});

describe("the counter a caller may pass in", () => {
  // The shared double normalises `$oid` back to a string, which is what makes it a good double
  // for a read and a bad one for counting the stored form: these cases hand the accessor the
  // engine's own encoding, so the difference between a string row and an ObjectId row survives.
  const rawClient = (rows: any[]) => ({ order_cases: { aggregateRaw: jest.fn(async () => rows) } }) as any;

  it("counts the string-keyed rows it matched, on the single-id read", async () => {
    const counter = { stringKeyed: 0 };
    const rows = await readOrderCases(
      rawClient([
        { id: "case-a", orderId: "order-1" },
        { id: "case-b", orderId: { $oid: "order-1" } },
        { id: "case-c", orderId: "order-1" },
      ]),
      "order-1",
      counter,
    );
    expect(rows).toHaveLength(3);
    // Two of the three hold a plain string: the population, not the consequence.
    expect(counter.stringKeyed).toBe(2);
  });

  it("counts them on the bulk read too, and stays pure when nobody asked", async () => {
    const rows = [
      { id: "case-a", orderId: "order-1" },
      { id: "case-b", orderId: { $oid: "order-2" } },
    ];
    const counter = { stringKeyed: 0 };
    await readOrderCasesForOrders(rawClient(rows), ["order-1", "order-2"], undefined, counter);
    expect(counter.stringKeyed).toBe(1);
    // No counter, no throw: the accessor keeps its signature and its purity.
    await expect(readOrderCasesForOrders(rawClient(rows), ["order-1", "order-2"])).resolves.toHaveLength(2);
    await expect(readOrderCases(rawClient(rows), "order-1")).resolves.toHaveLength(2);
  });
});
