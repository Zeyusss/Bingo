/**
 * @jest-environment jsdom
 */
// Every control on the dashboard's Recent Orders card, resolved against a destination that exists.
//
// The card linked to `/orders` and to `/products/<slug>`. Admin-ui serves neither: its orders list
// is `/dashboard/orders`, and it has no product route at any depth - the only dynamic route in the
// app is `/order/[id]`. Under `next dev` the router's prefetch of a missing route did not surface,
// so the card looked fine; a production build prefetches the `?_rsc=` URLs, and the two 404s became
// real requests the browser checker counts. A person clicking "View all" or "View Product" landed
// on a page that is not there.
//
// The cases resolve each anchor's target against admin-ui's own route tree rather than comparing it
// to a string, because a string assertion holds today's answer and nothing else: it would pass a
// link to `/dashboard/orders-archive` as readily as to `/dashboard/orders`. What is asserted is the
// property the defect violated - the target is a page this app serves, or it leaves for the
// storefront with a base the app is configured with.
//
// Not covered here: the repository-wide guard the register asks for. This resolves one component's
// controls against one app's tree; a dead target anywhere else still waits for a sweep.
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

jest.mock("apps/admin-ui/src/hooks/useDashboardData", () => ({
  useRecentOrders: jest.fn(),
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import fs from "fs";
import path from "path";
import { render, screen, cleanup } from "@testing-library/react";
import RecentOrdersTable from "../../apps/admin-ui/src/app/dashboard/components/RecentOrdersTable";
import { useRecentOrders } from "../../apps/admin-ui/src/hooks/useDashboardData";

const hook = useRecentOrders as unknown as jest.Mock;

const STOREFRONT = "https://shop.example.test";
const SLUG = "lavender-and-oat-soap-set";

const APP_DIR = path.join(__dirname, "..", "..", "apps", "admin-ui", "src", "app");

/** Every route admin-ui serves, as segment lists. `(group)` folders do not appear in a URL. */
const routePatterns = (appDir: string): string[][] => {
  const routes: string[][] = [];
  const walk = (dir: string, segments: string[]) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const isGroup = entry.name.startsWith("(") && entry.name.endsWith(")");
        walk(path.join(dir, entry.name), isGroup ? segments : [...segments, entry.name]);
      } else if (/^page\.(tsx|ts|jsx|js)$/.test(entry.name)) {
        routes.push(segments);
      }
    }
  };
  walk(appDir, []);
  return routes;
};

/** Whether a target path is one of those routes. `[id]` matches one segment, `[...rest]` the tail. */
const servedBy = (routes: string[][], target: string): boolean => {
  const parts = target.split(/[?#]/)[0].split("/").filter(Boolean);
  return routes.some((route) => {
    for (let i = 0; i < route.length; i += 1) {
      const segment = route[i];
      if (segment.startsWith("[...")) return parts.length > i;
      if (i >= parts.length) return false;
      if (segment.startsWith("[")) continue;
      if (segment !== parts[i]) return false;
    }
    return route.length === parts.length;
  });
};

const row = {
  id: "ord-1",
  orderNumber: "ORD-000001",
  total: 500,
  status: "Paid",
  statusLabel: "Paid",
  createdAt: "2026-12-01T10:00:00.000Z",
  items: [{ product: { slug: SLUG } }],
  user: { name: "Buyer" },
};

const renderCard = () => {
  hook.mockReturnValue({
    data: { orders: [row] },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  return render(<RecentOrdersTable />);
};

beforeAll(() => {
  process.env.NEXT_PUBLIC_USER_UI_LINK = STOREFRONT;
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("sends every control to a page this app serves, or to the storefront in a new tab", () => {
  const { container } = renderCard();
  const routes = routePatterns(APP_DIR);
  // The tree read is real: admin-ui serves the dashboard, its orders list, and one dynamic route.
  expect(routes.length).toBeGreaterThan(3);
  expect(servedBy(routes, "/order/abc")).toBe(true);
  expect(servedBy(routes, "/orders")).toBe(false);
  expect(servedBy(routes, "/dashboard/does-not-exist")).toBe(false);

  const anchors = Array.from(container.querySelectorAll("a"));
  expect(anchors.length).toBeGreaterThan(0);

  const inApp = anchors.filter((a) => (a.getAttribute("href") ?? "").startsWith("/"));
  expect(inApp.length).toBeGreaterThan(0);
  for (const anchor of inApp) {
    const href = anchor.getAttribute("href") as string;
    // The pair, so a failure prints the target that did not resolve rather than "false".
    expect({ href, served: servedBy(routes, href) }).toEqual({ href, served: true });
  }

  const leaving = anchors.filter((a) => !(a.getAttribute("href") ?? "").startsWith("/"));
  // Both the desktop row and the narrow card carry one, and both open the storefront page.
  expect(leaving).toHaveLength(2);
  for (const anchor of leaving) {
    expect(anchor.getAttribute("href")).toBe(`${STOREFRONT}/product/${SLUG}`);
    expect(anchor.getAttribute("target")).toBe("_blank");
  }
});

it("keeps the card's own list link on the console's orders page", () => {
  renderCard();
  const viewAll = screen.getByText("View all").closest("a");
  expect(viewAll?.getAttribute("href")).toBe("/dashboard/orders");
});
