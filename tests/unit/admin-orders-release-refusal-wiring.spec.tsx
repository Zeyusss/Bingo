/**
 * @jest-environment jsdom
 */
// The note is wired to the queue, not only written.
//
// The component spec renders the note on its own and the helper spec checks the
// words, so neither notices if the page stops rendering the note: deleting the row
// from page.tsx left every unit case green, because no unit case rendered the page.
// This one renders the real page with a refused order and reads the sentence off
// the screen, so the connection cannot be removed quietly.
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import OrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";

// Two rows: one whose release was refused and one whose was not. The second is the
// control - a note under every order would pass a test that only looked for one.
const REFUSED = {
  id: "6512a1b2c3d4e5f607182901",
  status: "Pending",
  total: 900,
  user: { name: "Buyer held" },
  releaseRefusedReason: "earning_unknown",
  releaseRefusedCaseId: "6512a1b2c3d4e5f607182944",
  releaseRefusedAt: "2026-12-08T19:12:00.000Z",
};
const NOT_REFUSED = {
  id: "6512a1b2c3d4e5f607182902",
  status: "Delivered",
  total: 100,
  user: { name: "Buyer free" },
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <OrdersPage />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("renders the refusal sentence under the order the queue lists, and only under that one", async () => {
  getMock.mockResolvedValue({
    data: { orders: [REFUSED, NOT_REFUSED], currentPage: 1, totalPages: 1, total: 2 },
  });

  renderPage();

  await screen.findByText(/no platform fee is recorded on this order/);

  // One note on the page, and it belongs to the held order: the sentence, the
  // order id it is about and the case that asked, all in the same line.
  const notes = document.querySelectorAll("[data-release-refusal-note]");
  expect(notes).toHaveLength(1);
  const line = notes[0].textContent ?? "";
  expect(line).toContain("#182901");
  expect(line).toContain("no platform fee is recorded on this order");
  expect(line).toContain("case #182944");
});
