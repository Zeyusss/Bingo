/**
 * @jest-environment jsdom
 */
// The profile page's order strip: three buckets that add up to the orders on the page.
//
// The strip counted the row's deliveryStatus column: "in progress" was everything not
// Delivered and not Cancelled, "completed" was Delivered. A cancelled order counted as
// neither, so the numbers did not add up to the orders on the page, and a delivered order a
// case later refunded counted as completed. The buckets now come from the stage the same fold
// produces for the list, and the case that matters is the sum.
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const ordersGet = jest.fn();
const instanceGet = jest.fn();

jest.mock("axios", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => ordersGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => instanceGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({
    user: { id: "user-1", name: "Zeyad", email: "z@example.com" },
    isLoading: false,
  }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: Object.assign(() => ({}), {
    getState: () => ({ clearSessionData: jest.fn() }),
  }),
}));
// The other tabs' panels fetch their own data and are not what this file is about.
jest.mock("apps/user-ui/src/shared/components/profile/ProfilePictureUpload", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/profile/FollowingSection", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/change-password", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/cards/quick-action.card", () => ({
  __esModule: true,
  default: () => <div />,
}));

import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";

afterEach(cleanup);

const serve = (orders: any[]) => {
  ordersGet.mockImplementation(async () => ({ data: { orders } }));
  instanceGet.mockImplementation(async (url: string) =>
    String(url).includes("get-user-orders")
      ? { data: { orders } }
      : {
          data: {
            notifications: [],
            meta: { totalNotifications: 0, unreadCount: 0, totalPages: 0, currentPage: 1 },
          },
        },
  );
};

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfilePage />
    </QueryClientProvider>,
  );

const order = (id: string, over: Record<string, any>) => ({
  id,
  status: "Paid",
  deliveryStatus: "Ordered",
  paymentMethod: "Credit Card",
  total: 100,
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  orderStage: "in_progress",
  ...over,
});

// The number on a tile, read from the tile itself. A title-only lookup is ambiguous on this
// page: "Cancelled" is also a delivery chip on the rows below the strip.
const tileValue = (testId: string): string | null | undefined =>
  screen.getByTestId(testId).querySelector("h3")?.textContent;

it("counts in progress, completed and cancelled, and the three add up to the orders", async () => {
  serve([
    order("a", { deliveryStatus: "Delivered", orderStage: "completed" }),
    order("b", { deliveryStatus: "Shipped", orderStage: "in_progress" }),
    order("c", { deliveryStatus: "Cancelled", orderStage: "cancelled" }),
  ]);

  renderPage();

  // Waits on a number rather than on a title: every tile renders before the list arrives.
  await waitFor(() => expect(tileValue("tile-total")).toBe("3"));
  expect(tileValue("tile-in-progress")).toBe("1");
  expect(tileValue("tile-completed")).toBe("1");
  expect(tileValue("tile-cancelled")).toBe("1");
  // The sum is the assertion the old counting failed: the cancelled order was in neither
  // bucket, so the three read 1 / 1 / 0 against three orders on the page.
  expect(tileValue("tile-total")).toBe("3");
});

it("counts a delivered order that was refunded as completed, and the money stays on the row", async () => {
  // The decision the strip rests on: it counts the order's life, not its money. The parcel
  // arrived, so it is completed; the refund is the list's business, not the strip's.
  serve([
    order("a", {
      deliveryStatus: "Delivered",
      refundStatus: "refunded",
      orderStage: "completed",
      orderHeadline: { label: "Refund issued", sentence: "The refund has been issued.", buyerUpdate: true },
    }),
  ]);

  renderPage();

  await waitFor(() => expect(tileValue("tile-total")).toBe("1"));
  expect(tileValue("tile-completed")).toBe("1");
  expect(tileValue("tile-in-progress")).toBe("0");
  expect(tileValue("tile-cancelled")).toBe("0");
  // And the money word still reaches the reader on the same screen.
  expect(screen.getAllByText("Refund issued").length).toBeGreaterThan(0);
});

it("counts a refund on an order that never arrived as cancelled, not in progress", async () => {
  // Nothing is coming, so "in progress" would be a promise nobody is keeping. The server's
  // rule (orderStageOf) decides that; this pins that the page prints the stage it is sent.
  serve([order("a", { deliveryStatus: "Cancelled", refundStatus: "refunded", orderStage: "cancelled" })]);

  renderPage();

  await waitFor(() => expect(tileValue("tile-total")).toBe("1"));
  expect(tileValue("tile-cancelled")).toBe("1");
  expect(tileValue("tile-in-progress")).toBe("0");
});
