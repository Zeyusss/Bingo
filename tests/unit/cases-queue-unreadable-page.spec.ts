// One document the database cannot convert used to cost the queue its whole page.
//
// `listCases` called `findMany` and answered `409 RECORD_UNREADABLE` to every admin about a row none
// of them had asked about, so the screen where hand payouts are worked was down until a person
// repaired a document by hand. These cases pin the two halves that replaced it: the rows the page
// could read are answered with the documents it could not named beside them, and a real read
// failure is still a failure - a database that is down and a document that will not convert must
// not render the same way.
//
// The fixture is the collection as Prisma behaves rather than as a fixture usually does: a read that
// maps documents throws on the first one it cannot convert, and a read that selects `id` alone
// cannot throw on that document at all. A fake that threw on `select` too would let a route pass
// that never works against a real database.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { listCases } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;

// A real ObjectId string: the case routes refuse an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the payload.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const STORED = "2026-12-12T13:10:51.014Z";

const conversionError = (field: string) =>
  Object.assign(
    new Error(
      `Inconsistent column data: Failed to convert '"${STORED}"' to 'DateTime' for the field '${field}'.`,
    ),
    // P2023, which is what the driver raises for a stored date it cannot convert, and the shape
    // this case was originally written against. It classified as an ordinary failure until the
    // shared predicate learned the code; the fixture was moved to P2032 to get past that, which
    // made the spec green against a code the driver does not raise. It is back on the real one.
    { code: "P2023" },
  );

const collection = (documents: any[], badFields: Record<string, string> = {}) =>
  jest.fn(async ({ where, select, take }: any) => {
    let rows = documents;
    if (where?.id?.notIn) rows = rows.filter((row) => !where.id.notIn.includes(String(row.id)));
    if (where?.id?.in) rows = rows.filter((row) => where.id.in.includes(String(row.id)));
    if (typeof take === "number") rows = rows.slice(0, take);
    if (!select) {
      const bad = rows.find((row) => badFields[String(row.id)]);
      if (bad) throw conversionError(badFields[String(bad.id)]);
    }
    return rows.map((row) => (select ? { id: row.id } : { ...row }));
  });

const row = (id: string) => ({ id, orderId: ORDER_ID, status: "open" });

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const answer = async (
  documents: any[],
  badFields: Record<string, string> = {},
  query: Record<string, any> = {},
) => {
  db.order_cases.findMany = collection(documents, badFields);
  db.order_cases.count.mockResolvedValue(documents.length);
  db.orders.findMany.mockResolvedValue([]);
  const res = makeRes();
  const next = jest.fn();
  await listCases({ query } as any, res, next);
  return { res, next };
};

const body = (res: any) => res.json.mock.calls[0][0];

afterEach(() => jest.clearAllMocks());

it("answers the rows it could read and names the document it could not", async () => {
  const { res } = await answer([row("case-1"), row("case-bad"), row("case-3")], {
    "case-bad": "chargebackLostAt",
  });

  // The page survives: the queue is the screen hand payouts are worked from, and one document it
  // cannot convert is not a reason to answer every admin with nothing.
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.status).not.toHaveBeenCalledWith(409);
  expect(body(res).cases.map((one: any) => one.id)).toEqual(["case-1", "case-3"]);
  expect(body(res).unreadable.map((one: any) => one.id)).toEqual(["case-bad"]);
});

it("names the case, the field and the stored value, so a person knows what to repair", async () => {
  const { res } = await answer([row("case-bad")], { "case-bad": "chargebackLostAt" });

  const [named] = body(res).unreadable;
  expect(named.message).toContain("case-bad");
  expect(named.message).toContain("chargebackLostAt");
  expect(named.message).toContain(STORED);
});

it("keeps the page's offset when a document is left out of an earlier page", async () => {
  // Five documents, one bad, two to a page. The bad document is on the first page, so the second
  // page's rows are the ones after it - a route that read `take: limit` from the head and sliced
  // would answer the first page twice.
  const { res } = await answer(
    [row("case-1"), row("case-bad"), row("case-3"), row("case-4"), row("case-5")],
    { "case-bad": "chargebackLostAt" },
    { page: "2", limit: "2" },
  );

  expect(body(res).page).toBe(2);
  expect(body(res).cases.map((one: any) => one.id)).toEqual(["case-4", "case-5"]);
});

it("costs one read when the page converts cleanly", async () => {
  const { res } = await answer([row("case-1"), row("case-2")]);

  expect(body(res).unreadable).toEqual([]);
  // The healthy path is every page load, so it must not pay for the search.
  expect(db.order_cases.findMany).toHaveBeenCalledTimes(1);
});

it("does not answer a failed read as an empty queue", async () => {
  // The database is down, which is not an unreadable document: the page reader re-throws it, and
  // the route hands it on rather than answering a clean, empty list.
  db.order_cases.findMany = jest.fn(async () => {
    throw new Error("connection reset by peer");
  });
  db.order_cases.count.mockResolvedValue(3);
  db.orders.findMany.mockResolvedValue([]);
  const res = makeRes();
  const next = jest.fn();

  await listCases({ query: {} } as any, res, next);

  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toContain("connection reset");
});

// A conversion failure that names no column is about the read, not about a value in a document: a
// malformed id raises P2023 and names no field at all. Naming it would render `its "unknown" is not
// a value this record can convert`, a field that does not exist, so the pair answers as a failed
// read - the same boundary #2540 gated four sites on. Reachability today is circumstance (every
// where clause here comes from the query string's status list or from ids read out of the
// database); this case makes the answer hold by construction.
it("does not name a field when the failure names none", async () => {
  db.order_cases.findMany = jest.fn(async () => {
    throw Object.assign(
      new Error("Malformed ObjectID: invalid character 'x' was found in the provided string."),
      { code: "P2023" },
    );
  });
  db.order_cases.count.mockResolvedValue(3);
  db.orders.findMany.mockResolvedValue([]);
  const res = makeRes();
  const next = jest.fn();

  await listCases({ query: {} } as any, res, next);

  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toContain("Malformed ObjectID");
  expect(res.status).not.toHaveBeenCalledWith(409);
  expect(res.json).not.toHaveBeenCalled();
});

// The reader's half of the same boundary, on its own: a failure that names no column is re-thrown
// rather than reported as a document whose field is "unknown".
it("re-throws a conversion failure that names no field", async () => {
  const { readCasePage } = require("../../apps/order-service/src/utils/case-page-read");
  const malformedId = Object.assign(
    new Error("Malformed ObjectID: invalid character 'x' was found in the provided string."),
    { code: "P2023" },
  );
  const client = {
    order_cases: {
      // The id-only read succeeds, as Prisma's does; the probe - the read that maps a document -
      // carries the failure, so the only thing that can turn it into a rejection is the gate.
      findMany: jest.fn(async (args: any) => {
        const keys = Object.keys(args?.select ?? {});
        if (keys.length === 1 && keys[0] === "id") return [{ id: "case-1" }];
        throw malformedId;
      }),
    },
  };

  await expect(
    readCasePage(client, { where: {}, orderBy: { openedAt: "asc" }, take: 25 } as any),
  ).rejects.toBe(malformedId);
});
