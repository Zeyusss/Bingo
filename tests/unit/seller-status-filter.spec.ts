// Row 421. The seller's product list offered a status filter value the API does
// not know: "Inactive" is not a value prisma's productStatus can hold, so the
// server's mapping skipped it and answered with the unfiltered list and the
// unfiltered total under a label that promised it had filtered. "Pending", which
// is a real status, had no option at all.
//
// The two sides now read one list - @packages/utils/product-status - and these
// cases hold the invariant that makes the row stay closed: every value the
// dropdown offers is a value the controller turns into a status filter, and the
// count comes back over the same where clause as the rows.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import {
  PRODUCT_STATUSES,
  SELLER_STATUS_FILTERS,
  productStatusForFilter,
} from "@packages/utils/product-status";
import { getShopProducts } from "../../apps/product-service/src/controllers/product/products";

const db = prisma as any;
const next = jest.fn();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const request = (query: Record<string, any>) => {
  const res = makeRes();
  return getShopProducts(
    { query, seller: { shop: { id: "shop-1" } } } as any,
    res as any,
    next as any,
  ).then(() => res);
};

const whereOf = () => db.products.count.mock.calls[0]?.[0]?.where;

beforeEach(() => {
  jest.clearAllMocks();
  db.products.count.mockResolvedValue(0);
  db.products.findMany.mockResolvedValue([]);
});

it("filters to the status every option names", async () => {
  for (const option of SELLER_STATUS_FILTERS) {
    jest.clearAllMocks();
    db.products.count.mockResolvedValue(0);
    db.products.findMany.mockResolvedValue([]);

    await request({ status: option.value });

    const status = whereOf()?.status;
    if (option.value === "all") {
      expect(status).toBeUndefined();
    } else {
      // The stored value, not the dropdown's lowercase value: a filter that
      // reached the database as "active" matches nothing, because every row
      // holds "Active".
      expect(status).toBe(option.label);
    }
  }
});

it("offers no value the API cannot filter", async () => {
  // The row itself: "Inactive" was on this list and the server skipped it, so
  // choosing it returned everything. Every option except "all" has to become a
  // status filter, and the statuses it can be are the ones a product can hold.
  for (const option of SELLER_STATUS_FILTERS) {
    if (option.value === "all") continue;
    expect(productStatusForFilter(option.value)).toBe(option.label);
    expect(PRODUCT_STATUSES).toContain(option.label as any);
  }

  // Named, so a future edit that puts it back fails here rather than in a
  // seller's list: there is no such status, and the screen no longer says there
  // is.
  expect(SELLER_STATUS_FILTERS.map((option) => option.value)).not.toContain("inactive");
  // And the real status that had no option is on it.
  expect(SELLER_STATUS_FILTERS.map((option) => option.value)).toContain("pending");
});

it("counts the same rows it lists", async () => {
  await request({ status: "pending" });

  // The first count is the page's total; the other two are the shop-wide stock
  // facets, which are deliberately not filtered by status or by anything else -
  // they describe the shop, not the filtered page.
  expect(db.products.count.mock.calls.length).toBeGreaterThan(1);
  expect(db.products.findMany).toHaveBeenCalledTimes(1);
  // One where clause for the total and the rows: a total over a different filter
  // is how a page reports 40 results and lists 3.
  expect(db.products.findMany.mock.calls[0][0].where).toEqual(whereOf());
  expect(whereOf().status).toBe("Pending");
});

it("still accepts the stored form, which an older client sends", async () => {
  await request({ status: "Draft" });

  expect(whereOf().status).toBe("Draft");
});

it("applies no status filter for a value it does not know", async () => {
  // The server's own behaviour, pinned rather than changed: an unknown value is
  // not a filter. The screen is what had to stop offering one.
  await request({ status: "inactive" });

  expect(whereOf().status).toBeUndefined();
});

// The screen half of the row. The server cases above hold that every value on the
// shared list filters something; this holds that the page cannot go back to
// spelling its own options out, which is how "Inactive" got offered in the first
// place. It reads the page's source rather than rendering it, and that is the
// limit worth naming: a computed or interpolated option would not be seen here,
// and neither would a second page with its own status dropdown. The page has one
// status dropdown and the list is imported, so this catches the shape the defect
// had.
describe("row 421 on the screen", () => {
  const source = () =>
    require("fs").readFileSync(
      require("path").join(
        __dirname,
        "../../apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx",
      ),
      "utf8",
    ) as string;

  const withoutComments = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  it("builds its status options from the shared list", () => {
    expect(withoutComments(source())).toContain("SELLER_STATUS_FILTERS");
  });

  it("no longer offers a status no product can hold", () => {
    // The exact defect: a dropdown entry for a value the API does not know, which
    // answered with the unfiltered list under a label promising a filter.
    expect(withoutComments(source())).not.toMatch(/value:\s*["']inactive["']/);
  });
});
