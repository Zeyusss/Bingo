/** @jest-environment jsdom */
// Row 287: a bare /offers visit threw "Maximum update depth exceeded".
//
// The listing pages write their filters into the URL from an effect that depends
// on the price range's identity, and two writers could hand it a fresh array
// whose values had not changed: the ceiling effect, which runs whenever the
// ceiling answers, and the URL parse effect. Each new identity bought another
// router.replace, and a replace that re-renders the page re-arms the effect that
// wrote it.
//
// The fix is two guards: the URL write is a no-op when it would produce the
// query string already on screen, and the ceiling hands back the array it was
// given when it has nothing new to say.
//
// What these cases can and cannot prove, stated plainly:
// - the ceiling guard's property - same reference when the value is unchanged -
//   is pinned directly, and a version that returns a fresh array fails it;
// - the URL guard is pinned where it is observable, on /shops, whose writer runs
//   on mount with no initialization gate: at master that case is red;
// - on the four listing routes the writer is gated by `isInitialized` and only
//   runs when a dependency really changes, so a stub cannot drive it into
//   writing the URL it is already on. What is pinned there is that a ceiling
//   which really moves writes exactly once with the canonical string, and that
//   an unchanged one writes nothing and fetches nothing extra.
//
// The loop itself needs CI's missing ingredient, so the reproduction is the UI
// browser job visiting a bare /offers - which is exactly where it threw.
import React from "react";
import { render, cleanup, act } from "@testing-library/react";

const replace = jest.fn();
let currentQuery = "";
// What the price-ceiling endpoint has answered with so far. Undefined means it
// has not answered: the pages fall back to the constant until it does.
const ceiling: { max?: number } = { max: undefined };
const listeners = new Set<() => void>();
const notifyCeiling = () => listeners.forEach((listener) => listener());

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(currentQuery),
  useRouter: () => ({ replace, push: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children }: any) => <a>{children}</a>,
}));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
// The real hook is a query with a five minute stale time; here it answers when
// the test says the catalogue answered, which is what a slow ceiling looks like.
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => {
    const [, force] = React.useState(0);
    React.useEffect(() => {
      const listener = () => force((n) => n + 1);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }, []);
    return { data: ceiling.max === undefined ? undefined : { max: ceiling.max } };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn(), setQueryData: jest.fn() }),
}));

const get = jest.fn(async (url: string) => {
  if (url.includes("price-ceiling")) return { data: { max: ceiling.max } };
  if (url.includes("colors-with-count")) return { data: { colors: [] } };
  if (url.includes("categories-with-count")) return { data: { categories: [] } };
  return {
    data: {
      products: [],
      shops: [],
      pagination: { total: 0, totalPages: 0, page: 1, limit: 12 },
    },
  };
});
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...(args as [string])) },
}));
jest.mock("apps/user-ui/src/utils/protected", () => ({ isProtected: {} }));
jest.mock("apps/user-ui/src/shared/components/cards/product-card", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/user-ui/src/shared/components/animations/ProductListAnimator", () => ({
  __esModule: true,
  default: ({ children }: any) => <div>{children}</div>,
}));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({
  __esModule: true,
  default: () => null,
}));
// The sidebar is where a buyer's filter change enters the page, and it is also
// the only handle a test has on the page's own setters. Capturing its props lets
// a case hand the page an equal-but-new array, which is the identity the URL
// writer used to be armed by.
jest.mock("apps/user-ui/src/shared/components/filters/FilterSidebar", () => ({
  __esModule: true,
  default: (props: any) => {
    (globalThis as any).__filterSidebar = props;
    return null;
  },
}));
jest.mock("apps/user-ui/src/shared/components/filters/FilterButton", () => ({
  __esModule: true,
  default: () => null,
}));

import { rangeForCeiling, PRICE_SLIDER_MAX } from "apps/user-ui/src/configs/price-range";
import { sameFilters } from "apps/user-ui/src/utils/same-filters";
import OffersPage from "../../apps/user-ui/src/app/(routes)/offers/page";
import ProductsPage from "../../apps/user-ui/src/app/(routes)/products/page";
import TodaysDealsPage from "../../apps/user-ui/src/app/(routes)/todays-deals/page";
import TrendingPage from "../../apps/user-ui/src/app/(routes)/trending/page";
import ShopsPage from "../../apps/user-ui/src/app/(routes)/shops/page";

const settle = async () => {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
};

const listingPages = [
  ["/offers", OffersPage],
  ["/products", ProductsPage],
  ["/todays-deals", TodaysDealsPage],
  ["/trending", TrendingPage],
] as const;

// Every data fetch the page makes, as opposed to the two side lookups the
// filters use. The listing routes call different endpoints, so this counts by
// exclusion rather than by name.
const dataFetches = () =>
  get.mock.calls.filter(
    ([url]) =>
      !url.includes("price-ceiling") &&
      !url.includes("colors-with-count") &&
      !url.includes("categories-with-count"),
  );

beforeEach(() => {
  jest.clearAllMocks();
  listeners.clear();
  currentQuery = "";
  ceiling.max = undefined;
});
afterEach(cleanup);

describe("the ceiling hands back the same range when it has nothing new to say", () => {
  it("returns the array it was given when the ceiling has not moved", () => {
    const range = [0, PRICE_SLIDER_MAX];
    // Identity, not equality: an equal-but-new array is what armed the URL
    // writer for nothing.
    expect(rangeForCeiling(range, PRICE_SLIDER_MAX)).toBe(range);
  });

  it("moves an untouched range onto a ceiling that is different", () => {
    const range = [0, PRICE_SLIDER_MAX];
    const next = rangeForCeiling(range, 1200);
    expect(next).not.toBe(range);
    expect(next).toEqual([0, 1200]);
  });

  it("leaves a range the buyer has touched alone", () => {
    const range = [100, 500];
    expect(rangeForCeiling(range, 1200)).toBe(range);
  });
});

describe("row 287: the URL write is a no-op when the URL already says it", () => {
  for (const [route, Page] of [...listingPages, ["/shops", ShopsPage]] as const) {
    it(`${route} does not replace the URL it is already on`, async () => {
      // The string the page would build from its initial state, which is what a
      // shared param link carries and what the page's own first write leaves.
      currentQuery = route === "/shops" ? "page=1" : "priceRange=0,10000&page=1";
      render(<Page />);
      await settle();

      expect(replace).not.toHaveBeenCalled();
    });
  }
});

describe("row 287: a ceiling that has nothing new to say writes nothing", () => {
  for (const [route, Page] of listingPages) {
    it(`${route} does not write a URL when the ceiling answers with the value it holds`, async () => {
      render(<Page />);
      await settle();
      // The page is initialized and the catalogue has not answered yet.
      expect(replace).not.toHaveBeenCalled();
      expect(dataFetches()).toHaveLength(1);

      // It answers with the ceiling the range already holds: the values do not
      // change, and before the guard the array did - one more identity, one more
      // replace, one more fetch. That is the turn the loop was built from.
      ceiling.max = PRICE_SLIDER_MAX;
      await act(async () => {
        notifyCeiling();
        await Promise.resolve();
      });
      await settle();

      expect(replace).not.toHaveBeenCalled();
      expect(dataFetches()).toHaveLength(1);
    });
  }

  it("/shops writes its canonical URL once on a bare visit", async () => {
    // The shops page has no ceiling writer, so its one write on a bare visit is
    // the page saying which page it is on - and the guard must not silence it.
    render(<ShopsPage />);
    await settle();

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/shops?page=1");
  });

  it("/shops does not replace the URL when a filter is set", async () => {
    // `page=1` is the one shape with nothing to escape. A joined filter is the
    // shape the guard actually has to survive: the page builds
    // `category=Books%2CMusic`, and comparing that against a decoded string is
    // how the guard came to miss the URL it was written for.
    currentQuery = "category=Books%2CMusic&page=1";
    render(<ShopsPage />);
    await settle();

    expect(replace).not.toHaveBeenCalled();
  });

  it("/shops does not replace the URL when a filter label needs escaping", async () => {
    // A label with `&` in it is the case that shows why the write is encoded
    // too: decoded, this one would put a bare `&` into the query string and the
    // URL on screen would no longer equal what the guard compares.
    currentQuery = "category=Home+%26+Garden&page=1";
    render(<ShopsPage />);
    await settle();

    expect(replace).not.toHaveBeenCalled();
  });
});

describe("row 287: a same-value, new-reference update does not re-arm the effect", () => {
  // The helper tests can stay green while a page stops using the helpers, so this drives the
  // pages themselves: after the page has initialized, hand it an equal-but-new array through the
  // filter sidebar's own setter - the identity the effect used to be armed by - and assert
  // nothing follows.
  //
  // What these cases pin, exactly: the **dependency key**. Reverting a page's key to the arrays
  // themselves reds that page's case and no other. They do not isolate the URL guard: reverting
  // the guard alone leaves them green, because with the key fixed the effect no longer re-arms,
  // so the write that the guard makes a no-op is not reached. The guard's value comparison is
  // pinned by the helper's own cases in tests/unit/listing-filter-key.spec.ts - the comparison's
  // behaviour, not any page's use of it. Nothing here says the guard's wiring cannot be tested;
  // these cases simply do not isolate it, and saying otherwise would be the same overclaim this
  // file exists to avoid.
  for (const [route, Page] of listingPages) {
    it(`${route} fetches and writes nothing when a filter array is rebuilt with the same values`, async () => {
      render(<Page />);
      await settle();
      const sidebar = (globalThis as any).__filterSidebar;
      expect(sidebar).toBeTruthy();

      // One rebuild first, so the page's own first write (which a bare visit makes
      // legitimately) is behind us and what follows measures only the rebuild.
      await act(async () => {
        sidebar.setPriceRange([...sidebar.priceRange]);
      });
      await settle();
      const fetchesBefore = dataFetches().length;
      const writesBefore = replace.mock.calls.length;

      await act(async () => {
        sidebar.setPriceRange([...sidebar.priceRange]);
      });
      await settle();

      expect(replace.mock.calls.length).toBe(writesBefore);
      expect(dataFetches()).toHaveLength(fetchesBefore);
    });

    it(`${route} still fetches and writes once when a filter really changes`, async () => {
      render(<Page />);
      await settle();
      const sidebar = (globalThis as any).__filterSidebar;
      const fetchesBefore = dataFetches().length;
      const writesBefore = replace.mock.calls.length;

      await act(async () => {
        sidebar.toggleCategory("Books");
      });
      await settle();

      expect(replace.mock.calls.length).toBe(writesBefore + 1);
      expect(dataFetches().length).toBeGreaterThan(fetchesBefore);
    });
  }
});

describe("row 287: a ceiling that really moves still writes once", () => {
  for (const [route, Page] of listingPages) {
    it(`${route} writes the new range when the catalogue answers with a different ceiling`, async () => {
      render(<Page />);
      await settle();
      expect(replace).not.toHaveBeenCalled();

      // The catalogue answers after mount, the way a real request does.
      ceiling.max = 1200;
      await act(async () => {
        notifyCeiling();
        await Promise.resolve();
      });
      await settle();

      expect(replace).toHaveBeenCalledTimes(1);
      // The query string the page builds percent-encodes the comma, and the
      // guard compares against the same encoding a URLSearchParams gives back.
      expect(replace).toHaveBeenCalledWith(`${route}?priceRange=0%2C1200&page=1`);
    });
  }
});

describe("/products: the URL guard is a fixed point, not a string comparison", () => {
  // CI threw "Maximum update depth exceeded" on /products, from updateURL inside
  // the filter effect. The writer compares what it would write against the query
  // string already on screen, and a string comparison is only a fixed point if
  // Next spells the query the way this page spells it. It does not have to:
  // `categories=Books&page=1&priceRange=0,10000` and the order this page builds
  // are the same filters and two different strings, so the write went out, the
  // replace re-rendered the page, and the next array identity bought another.
  //
  // The case drives it the way the loop actually started: the page is on a
  // shared link whose params are in another order, and something hands it an
  // equal-but-new array. At master the effect runs on that identity, the string
  // comparison sees a different order, and the page rewrites the URL it is
  // already on. Here the filter state is keyed by value, so the effect does not
  // run at all.
  it("does not rewrite filters it already shows when they are spelled in another order", async () => {
    currentQuery = "categories=Books&page=1&priceRange=0,10000";
    render(<ProductsPage />);
    await settle();

    const sidebar = (globalThis as any).__filterSidebar;
    expect(sidebar).toBeTruthy();
    const before = dataFetches().length;

    await act(async () => {
      sidebar.setPriceRange([...sidebar.priceRange]);
    });
    await settle();

    expect(replace).not.toHaveBeenCalled();
    expect(dataFetches()).toHaveLength(before);
  });

  it("still writes when a filter really changes", async () => {
    currentQuery = "priceRange=0,10000&page=1";
    render(<ProductsPage />);
    await settle();

    const sidebar = (globalThis as any).__filterSidebar;
    await act(async () => {
      sidebar.setPage(2);
    });
    await settle();

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0][0]).toContain("page=2");
  });
});

describe("/offers: the route that looped first, on the same fixed point", () => {
  // /offers is where row 287 was found, and it survived on luck: its own writes
  // happened to be byte-canonical, so the string comparison held. Give it a
  // shared link whose params are in another order and an equal-but-new array,
  // and the string comparison writes the URL it is already on - which is the
  // loop. At master this case is red.
  it("does not rewrite filters it already shows when they are spelled in another order", async () => {
    currentQuery = "categories=Books&page=1&priceRange=0,10000";
    render(<OffersPage />);
    await settle();

    const sidebar = (globalThis as any).__filterSidebar;
    expect(sidebar).toBeTruthy();
    const before = dataFetches().length;

    await act(async () => {
      sidebar.setPriceRange([...sidebar.priceRange]);
    });
    await settle();

    expect(replace).not.toHaveBeenCalled();
    expect(dataFetches()).toHaveLength(before);
  });
});

describe("a string comparison is not the fixed point the guard needs", () => {
  const built = (q: string) => new URLSearchParams(q);

  it("two spellings of one filter set are different strings", () => {
    const current = "categories=Books&page=1&priceRange=0,10000";
    const next = "priceRange=0,10000&categories=Books&page=1";
    expect(next).not.toBe(current);
    expect(sameFilters(built(next), built(current))).toBe(true);
  });
});

describe("sameFilters compares what the two query strings mean", () => {
  const p = (q: string) => new URLSearchParams(q);

  it("treats a different order as the same filters", () => {
    expect(sameFilters(p("page=1&priceRange=0,10000"), p("priceRange=0,10000&page=1"))).toBe(true);
  });

  it("treats an absent parameter and an empty one as the same filter", () => {
    expect(sameFilters(p("page=1"), p("page=1&categories="))).toBe(true);
  });

  it("sees a changed value", () => {
    expect(sameFilters(p("page=1"), p("page=2"))).toBe(false);
  });

  it("sees a parameter that only one side carries a value for", () => {
    expect(sameFilters(p("page=1"), p("page=1&sizes=M"))).toBe(false);
  });
});
