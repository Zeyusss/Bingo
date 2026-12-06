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
import { pageToClamp } from "../../apps/admin-ui/src/utils/list-page";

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

it("wires the clamp into both admin order screens on loaded data", () => {
  // The helper being right is not enough: the screen has to call it with the
  // fetched totalPages and not with its empty fallback, on both admin lists.
  for (const screen of ["dashboard/orders/page.tsx", "dashboard/payments/page.tsx"]) {
    const source = readFileSync(join(__dirname, "../../apps/admin-ui/src/app", screen), "utf8");
    expect(source).toContain("pageToClamp(page, data?.totalPages)");
    expect(source).not.toContain("pageToClamp(page, safeData");
  }
});
