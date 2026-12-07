// Row 425. The admin "products" list required BOTH dates absent and the "events"
// list required starting_date present, so a product with only an end date was in
// neither total: the two buckets did not add up to the rows that exist, and the
// missing ones were invisible rather than misfiled.
//
// The partition is by starting_date alone, which is also how the seller side and
// the public shop already split them (seller/products.ts, seller/shop.ts read
// "starting_date absent" as a product): a row with a start date is an event,
// every other row is a product. Each live row now lands in exactly one list.
//
// The fake database applies the where clauses the code sends to plain rows.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { getAllEvents, getAllProducts } from "../../apps/admin-service/src/controllers/admin/catalog";

const db = prisma as any;

const matches = (row: any, where: any = {}): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((c: any) => matches(row, c));
    if (key === "AND") return cond.every((c: any) => matches(row, c));
    const v = row[key];
    if (cond === null) return v === null;
    if (cond !== null && typeof cond === "object") {
      if ("not" in cond) return v !== undefined && v !== cond.not;
      if ("isSet" in cond) return (v !== undefined) === cond.isSet;
    }
    return v === cond;
  });

const d = new Date("2026-12-01T00:00:00Z");
const ROWS = [
  { id: "plain", isDeleted: false },
  { id: "plain-null-dates", isDeleted: false, starting_date: null, ending_date: null },
  { id: "event", isDeleted: false, starting_date: d, ending_date: d },
  { id: "start-only", isDeleted: false, starting_date: d },
  { id: "end-only", isDeleted: false, ending_date: d },
  { id: "deleted-end-only", isDeleted: true, ending_date: d },
];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ids = async (handler: any) => {
  const res = makeRes();
  await handler({ query: {} } as any, res, jest.fn());
  const body = res.json.mock.calls[0][0];
  return { ids: body.data.map((r: any) => r.id).sort(), total: body.meta.totalProducts ?? body.meta.totalEvents };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockImplementation(async ({ where }: any) =>
    ROWS.filter((r) => matches(r, where)),
  );
  db.products.count.mockImplementation(async ({ where }: any = {}) =>
    ROWS.filter((r) => matches(r, where)).length,
  );
});

describe("admin products and events totals", () => {
  it("a product with only an end date appears in the products list", async () => {
    const products = await ids(getAllProducts);
    expect(products.ids).toContain("end-only");
  });

  it("every live row lands in exactly one list, and the totals add up to the rows", async () => {
    const products = await ids(getAllProducts);
    const events = await ids(getAllEvents);
    const live = ROWS.filter((r) => !r.isDeleted).map((r) => r.id).sort();

    expect([...products.ids, ...events.ids].sort()).toEqual(live);
    expect(products.ids.filter((id: string) => events.ids.includes(id))).toEqual([]);
    expect(products.total + events.total).toBe(live.length);
  });
});
