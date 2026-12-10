/**
 * @jest-environment jsdom
 */
// The profile page, where two surfaces describe one order's money.
//
// The orders table prints the refund words for a row. The profile card's
// recent-orders row printed the delivery chip and the amount and never read
// refundStatus, so an order the table showed as "Refund issued" - paid, delivered
// and refunded - read on the same screen as delivered with nothing said about the
// money. Both now print the words from refund-status.ts, and these cases pin that
// they print the same thing, because the defect was two screens each deciding.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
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

// Both surfaces read the same feed: the page through axios, the table through the
// app's axios instance.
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

const delivered = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Delivered",
  paymentMethod: "Credit Card",
  total: 120,
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

const openOrdersTable = () => fireEvent.click(screen.getByRole("button", { name: /My Orders/i }));

it("tells the card and the table the same thing about a delivered order that was refunded", async () => {
  serve([{ ...delivered, refundStatus: "refunded" }]);

  renderPage();

  // The card: the refund, and the delivery that did happen.
  const cardWords = await screen.findByText("Refund issued");
  expect(cardWords).toBeTruthy();
  expect(screen.getByText("Delivered")).toBeTruthy();

  openOrdersTable();

  // The table, on the same screen, says the same words about the same order. The
  // table renders its phone cards and its desktop table together, so both are read.
  const tableWords = await screen.findAllByText("Refund issued");
  expect(tableWords.length).toBeGreaterThan(0);
  tableWords.forEach((element) => expect(element.textContent).toBe(cardWords.textContent));
});

it("prints the refund's word in the status cell instead of Paid, and prints it once", async () => {
  // The list printed the column's status with the refund words underneath it, so a refunded
  // row read "Paid" over "Refund issued" - the same two answers the order page had, one line
  // apart. The cell now prints the refund's word in the status position, from the same
  // function the page uses, and does not print it a second time underneath.
  serve([{ ...delivered, refundStatus: "refunded" }]);

  renderPage();

  await screen.findByText("Refund issued");
  openOrdersTable();

  const words = await screen.findAllByText("Refund issued");
  expect(words.length).toBeGreaterThan(0);
  // No "Paid" anywhere on the row, in either layout.
  expect(screen.queryByText("Paid")).toBeNull();
  // And once per row, not as a word plus a duplicate line under it.
  words.forEach((element) => {
    expect(element.textContent).toBe("Refund issued");
    expect(element.parentElement?.textContent?.match(/Refund issued/g)?.length).toBe(1);
  });
});

it("says nothing about a refund on an order that has none", async () => {
  serve([delivered]);

  renderPage();

  await screen.findByText(/Order #/);
  expect(screen.queryByText(/refund/i)).toBeNull();

  openOrdersTable();
  await screen.findAllByText("Paid");
  expect(screen.queryByText(/refund/i)).toBeNull();
});

it("reads the case's refusal on the card, not the status the row still carries", async () => {
  // The decision does not clear refundStatus, so a card reading the status alone
  // would print "Refund issued" over a decision that refused one.
  serve([
    {
      ...delivered,
      refundStatus: "refunded",
      caseDecision: { outcome: "no_refund", decidedAt: "2026-12-02T10:00:00Z" },
    },
  ]);

  renderPage();

  expect(await screen.findByText("No refund")).toBeTruthy();
  expect(screen.queryByText("Refund issued")).toBeNull();
});

it("keeps a cash order's refund line off the card, the way the table does", async () => {
  // Nothing was paid online, so the guard in refundStatusOf is what stops this row
  // printing a refund the buyer never sent money for.
  serve([{ ...delivered, paymentMethod: "Cash on delivery", refundStatus: "manual" }]);

  renderPage();

  await screen.findByText(/Order #/);
  expect(screen.queryByText(/refund/i)).toBeNull();
});
