// A page of cases the database can hand over and Prisma cannot convert.
//
// `helpRequestId` is required in the schema, so one document written without it makes any read
// that maps it throw `P2032` - and because the sweep's page is ordered and limited, the throw
// costs the whole page, and the same page is at the head next run. These cases pin the page
// reader on its own: the page survives with the document named, the named document's own field
// is what is reported, and a real outage is not dressed up as an unreadable document.

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const {
  readCasePage,
  CASE_PAGE_ROUNDS,
} = require("../../apps/order-service/src/utils/case-page-read");
const { isConversionFailure, conversionFieldOf } = require("../../apps/order-service/src/utils/conversion-failure");

const conversionError = (field: string, code: "P2032" | "P2023" = "P2032") =>
  Object.assign(
    new Error(
      code === "P2023"
        ? `Inconsistent column data: Failed to convert '"not-a-date-mizan-1901"' to 'DateTime' for the field '${field}'.`
        : `Error converting field "${field}" of expected non-nullable type "String", found incompatible value of "null".`,
    ),
    { code },
  );

type Row = Record<string, any>;

/**
 * A stand-in for the collection, behaving the way Prisma does rather than the way a fixture
 * usually does: a read that maps documents throws on the first one it cannot convert, and a read
 * that selects `id` alone cannot throw on that document at all. A fake that threw on `select`
 * too would let a reader pass that never works against a real database.
 */
const collection = (
  documents: Row[],
  badFields: Record<string, string> = {},
  code: "P2032" | "P2023" = "P2032",
) => ({
  findMany: jest.fn(async ({ where, select, take }: any) => {
    let rows = documents;
    if (where?.id?.in) rows = rows.filter((row) => where.id.in.includes(String(row.id)));
    if (where?.id?.notIn) rows = rows.filter((row) => !where.id.notIn.includes(String(row.id)));
    if (typeof take === "number") rows = rows.slice(0, take);
    if (!select) {
      const bad = rows.find((row) => badFields[String(row.id)]);
      if (bad) throw conversionError(badFields[String(bad.id)], code);
    }
    return rows.map((row) => (select ? { id: row.id } : { ...row }));
  }),
});

const query = { where: { status: "awaiting_seller" }, orderBy: { openedAt: "asc" }, take: 25 };

describe("the predicate the page reader rests on", () => {
  it("recognises the failure by code or by the sentence, and names the field", () => {
    expect(isConversionFailure(conversionError("helpRequestId"))).toBe(true);
    // A wrapped error that lost the code but kept the sentence: still the same failure, and
    // treating it as an outage would take the whole run down for a row we can name.
    expect(isConversionFailure(new Error('Error converting field "orderId" of expected non-nullable type'))).toBe(true);
    expect(isConversionFailure(new Error("connection reset"))).toBe(false);
    expect(conversionFieldOf(conversionError("helpRequestId"))).toBe("helpRequestId");
    // A message that names no field still has to answer something, and "unknown" says the
    // reader could not narrow it rather than inventing a field name.
    expect(conversionFieldOf(new Error("Error converting field of something"))).toBe("unknown");
  });
});

describe("a page that converts cleanly", () => {
  it("costs one read and reports nothing unreadable", async () => {
    const client = { order_cases: collection([{ id: "case-1" }, { id: "case-2" }]) };

    const page = await readCasePage(client, query);

    expect(page.rows.map((row: any) => row.id)).toEqual(["case-1", "case-2"]);
    expect(page.unreadable).toEqual([]);
    // The healthy path is the one that runs every fifteen minutes, so it must not pay for the
    // search: no id-only read, no probe.
    expect(client.order_cases.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("a page holding a document that cannot be converted", () => {
  it("returns the rest of the page and names the document and its field", async () => {
    const client = {
      order_cases: collection(
        [{ id: "case-1" }, { id: "case-bad" }, { id: "case-3" }],
        { "case-bad": "helpRequestId" },
      ),
    };

    const page = await readCasePage(client, query);

    expect(page.rows.map((row: any) => row.id)).toEqual(["case-1", "case-3"]);
    expect(page.unreadable).toEqual([
      { id: "case-bad", field: "helpRequestId", error: expect.stringContaining("helpRequestId") },
    ]);
  });

  // The same page, the same document, and the code the driver actually raises for a stored date it
  // cannot convert. The reader bisects on the class, not on the code, so the arm is here to keep
  // both codes classifying: a P2023 that stopped would cost the whole page, and the page is at the
  // head again next run.
  it("hands back the same short page when the driver raises P2023", async () => {
    const client = {
      order_cases: collection(
        [{ id: "case-1" }, { id: "case-bad" }, { id: "case-3" }],
        { "case-bad": "helpRequestId" },
        "P2023",
      ),
    };

    const page = await readCasePage(client, query);

    expect(page.rows.map((row: any) => row.id)).toEqual(["case-1", "case-3"]);
    expect(page.unreadable).toEqual([
      { id: "case-bad", field: "helpRequestId", error: expect.stringContaining("helpRequestId") },
    ]);
  });

  it("still reaches the document behind the bad one, because the page is widened by what it left out", async () => {
    // The outcome, not the call shape. The page is ordered and limited, so a document left out of
    // it without asking for one more hands back a page one order short and the order behind it is
    // never reached - the same missing population the throw caused, by a quieter route. This is the
    // reviewer's probe as a fixture: take 2 with four documents and the bad one first reads three
    // with the widening and two without, which is 26 against 25 at a full page of 25.
    const take = 2;
    const client = {
      order_cases: collection(
        [{ id: "case-bad" }, { id: "case-1" }, { id: "case-2" }, { id: "case-3" }],
        { "case-bad": "helpRequestId" },
      ),
    };

    const page = await readCasePage(client, { ...query, take });

    // `case-3` is the document the un-widened read never asks for. A case that asserts the retry's
    // `take` would stay green with the read still short of it, which is why it asserts this.
    expect(page.rows.map((row: any) => row.id)).toEqual(["case-1", "case-2", "case-3"]);
    expect(page.rows.map((row: any) => row.id)).not.toContain("case-bad");
    expect(page.unreadable.map((document: any) => document.id)).toEqual(["case-bad"]);
  });

  it("names each document with the field its own error named", async () => {
    // Two documents failing on different fields is not hypothetical: the truncated row has no
    // helpRequestId and a string orderId. A report that carried the page's first field for both
    // would send a person to the wrong place on one of them.
    const client = {
      order_cases: collection(
        [{ id: "case-a" }, { id: "case-b" }, { id: "case-ok" }],
        { "case-a": "helpRequestId", "case-b": "orderId" },
      ),
    };

    const page = await readCasePage(client, query);

    expect(page.rows.map((row: any) => row.id)).toEqual(["case-ok"]);
    expect(page.unreadable.map((document: any) => [document.id, document.field])).toEqual([
      ["case-a", "helpRequestId"],
      ["case-b", "orderId"],
    ]);
  });

  it("terminates when the whole page is unreadable, and names every document on it", async () => {
    const client = {
      order_cases: collection([{ id: "case-1" }, { id: "case-2" }], {
        "case-1": "helpRequestId",
        "case-2": "helpRequestId",
      }),
    };

    const page = await readCasePage(client, query);

    expect(page.rows).toEqual([]);
    expect(page.unreadable.map((document: any) => document.id)).toEqual(["case-1", "case-2"]);
    // A page of bad documents is a bounded number of reads, not a loop that keeps widening: the
    // sweep runs every fifteen minutes and a reader that spun here would hold the cron lock.
    expect(client.order_cases.findMany.mock.calls.length).toBeLessThanOrEqual(CASE_PAGE_ROUNDS + 4);
  });
});

describe("an error that is not a conversion failure", () => {
  it("is re-thrown rather than answered with a short page", async () => {
    // The whole point of the field is that a page nobody could read is visible. A database that
    // went away is not an unreadable document, and turning it into an empty page would be the
    // silent coverage loss this reader exists to stop.
    const client = {
      order_cases: {
        findMany: jest.fn(async () => {
          throw new Error("connection reset by peer");
        }),
      },
    };

    await expect(readCasePage(client, query)).rejects.toThrow("connection reset by peer");
  });
});
