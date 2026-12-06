// Paging on the admin order screens.
//
// The clamp that steps back from a page past the end read the screen's empty
// fallback (totalPages: 1) instead of loaded data. react-query 5 gives a changed
// query key no data until the new fetch resolves, so during every page change
// totalPages read 1, the clamp fired, and the page-2 request was abandoned with
// the pager snapping back to page 1. Both halves are pinned here against the
// installed library: the sequence a real page change goes through, and the
// clamp's contract on loaded data.
import { readFileSync } from "fs";
import { join } from "path";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { clampPage, pageToClamp } from "../../packages/utils/list-page";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const ordersPage = (page: number) => ({
  orders: [{ id: `order-${page}` }],
  currentPage: page,
  totalPages: 3,
  total: 30,
});

const key = (page: number) => ["admin-orders", page, 10, "all", ""];

it("lands a page change on page 2 and fetches page 2", async () => {
  const requested: number[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // setOptions replaces the options rather than merging them, so the factory
  // carries the queryFn too.
  const optionsFor = (page: number) => ({
    queryKey: key(page),
    queryFn: async ({ queryKey }: any) => {
      const requestedPage = queryKey[1] as number;
      requested.push(requestedPage);
      return ordersPage(requestedPage);
    },
    staleTime: 1000 * 60 * 5,
  });
  const observer = new QueryObserver<any, Error, any, any, any>(client, optionsFor(1));
  const unsubscribe = observer.subscribe(() => {});
  await settle();
  expect(observer.getCurrentResult().data?.currentPage).toBe(1);

  observer.setOptions(optionsFor(2) as any);
  const pending = observer.getCurrentResult();
  // The state the bug was in: no data yet, so totalPages reads the fallback's 1.
  expect(pending.data).toBeUndefined();
  expect(pending.status).toBe("pending");
  expect(pageToClamp(2, pending.data?.totalPages)).toBeNull();

  await settle();
  expect(observer.getCurrentResult().data?.currentPage).toBe(2);
  expect(requested).toEqual([1, 2]);
  unsubscribe();
});

it("clamps only when loaded data says the page is past the end", () => {
  // Loaded: a page beyond the last one steps back to the last one.
  expect(pageToClamp(3, 2)).toBe(2);
  // Loaded: a page inside the range stays.
  expect(pageToClamp(2, 3)).toBeNull();
  expect(pageToClamp(1, 1)).toBeNull();
  // No data yet: nothing to clamp against, so the page change stands.
  expect(pageToClamp(2, undefined)).toBeNull();
  // Nothing to show: the empty list is page 1.
  expect(pageToClamp(2, 0)).toBeNull();
});

// A source check, and named as one. It answers a narrow question - does each
// admin list file mention the clamp at all, and does any of them pass its own
// fallback object into it - because the fallback says totalPages 1 during a page
// change and would cancel the change. It cannot tell you the result is used: a
// screen that calls the helper and drops what it returns passes this. That is
// what tests/unit/admin-list-clamp-render.spec.tsx is for; it renders the orders,
// notifications, refunds and cron-jobs screens in jsdom and asserts the page and
// rows on screen. Screens without a render test get nothing more than this.
const SCREENS = [
  "dashboard/orders/page.tsx",
  "dashboard/payments/page.tsx",
  "dashboard/chats/page.tsx",
  "dashboard/notifications/page.tsx",
  "dashboard/products/page.tsx",
  "dashboard/events/page.tsx",
  "dashboard/users/page.tsx",
  "dashboard/cron-jobs/page.tsx",
  "dashboard/abandoned-carts/page.tsx",
];

it("mentions the clamp in every admin list file, never against its own fallback", () => {
  for (const screen of SCREENS) {
    const source = readFileSync(join(__dirname, "../../apps/admin-ui/src/app", screen), "utf8");
    const usesClamp = /clampPage\(|pageToClamp\(/.test(source);
    expect({ screen, usesClamp }).toEqual({ screen, usesClamp: true });
    // Never against the screen's own fallback object.
    const bad = /(clampPage|pageToClamp)\([^)]*\bsafeData\b/.test(source);
    expect({ screen, bad }).toEqual({ screen, bad: false });
  }
});

describe("clampPage", () => {
  it("sets the last page that exists when the loaded total shrinks under it", () => {
    const set = jest.fn();
    clampPage(3, 2, set);
    expect(set).toHaveBeenCalledWith(2);
  });

  it("leaves a page inside the range, a page with no data yet, and an empty list alone", () => {
    const set = jest.fn();
    clampPage(2, 3, set);
    clampPage(2, undefined, set);
    clampPage(1, 0, set);
    expect(set).not.toHaveBeenCalled();
  });

  it("takes a setter, so a pagination object can hold the page", () => {
    let pagination = { currentPage: 4, totalPages: 4 };
    clampPage(pagination.currentPage, 2, (next) => {
      pagination = { ...pagination, currentPage: next };
    });
    expect(pagination.currentPage).toBe(2);
  });
});
