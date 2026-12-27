/**
 * @jest-environment jsdom
 */
// The page prints the second line the server sends, and nothing when it sends nothing.
//
// The server spec proves the line is chosen; this one proves the list renders it under the pill,
// inside the same row, so the two facts sit together where the operator reads them. The last case
// is the one the row turns on: the pill and the line must agree. A page that added a correct line
// under a wrong pill would pass a presence-and-absence case and leave the defect the row was
// filed about - two surfaces saying different things about one order.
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
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "../../packages/utils/operator-refund-copy";

const row = (id: string, extra: Record<string, any>) => ({
  id,
  status: "Paid",
  total: 1000,
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { name: "Buyer" },
  shop: { name: "Shop" },
  paymentWord: "Paid",
  ...extra,
});

// The pill a refused row really carries. A refusal is written as `manual` plus the stamp, and the
// reader that folds the two answers `manual_refused`, whose label is "Refund blocked" - so the row
// says nobody has paid this back yet and that the attempt was refused, and the line under it says
// why. It read "Refund by hand" before the refused state had a label of its own; a fixture that
// still said so would render a payload the server can no longer send, and would stay green through
// the change that fixed the row.
const REFUSED = row("6512a1b2c3d4e5f607182921", {
  paymentWord: "Refund blocked",
  paymentCaveat: PROVIDER_REFUSED_REFUND_OPERATOR_LINE,
});
const NO_ATTEMPT = row("6512a1b2c3d4e5f607182922", { paymentCaveat: null });
// Refused, then paid: the stamp stays on the row and the line must not. The word above it is the
// refund's, so the row reads as refunded.
const SETTLED_AFTER_REFUSAL = row("6512a1b2c3d4e5f607182923", {
  paymentWord: "Refund issued",
  paymentCaveat: null,
});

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

it("prints the refusal under the pill on the refused row and nothing on the row with no attempt", async () => {
  getMock.mockResolvedValue({
    data: { orders: [REFUSED, NO_ATTEMPT, SETTLED_AFTER_REFUSAL], currentPage: 1, totalPages: 1, total: 3 },
  });

  renderPage();

  // Present once, and it is the refused row's line.
  const lines = await screen.findAllByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  expect(lines).toHaveLength(1);

  // The body rows are the ones carrying a payment pill; the header row carries none. The id is not
  // the handle here because the list prints the order's reference, not its id.
  const pillTexts = ["Paid", "Refund blocked", "Refund issued"];
  const pillRows = screen
    .getAllByRole("row")
    .filter((tr) =>
      Array.from(tr.querySelectorAll("span")).some((el) => pillTexts.includes(el.textContent?.trim() ?? "")),
    );
  expect(pillRows).toHaveLength(3);

  // The refused-then-settled row is the state the first cut missed: the stamp is still on it, so a
  // line chosen from the stamp alone would print here too. It reads as refunded and carries none.
  const settledRow = screen
    .getAllByRole("row")
    .find((tr) => tr.textContent?.includes("Refund issued"));
  expect(settledRow).toBeTruthy();
  expect(settledRow!.textContent).not.toContain(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);

  // The distinction the row is about: the two rows read the same pill and differ only by the line.
  const withLine = pillRows.filter((tr) => tr.textContent?.includes(PROVIDER_REFUSED_REFUND_OPERATOR_LINE));
  expect(withLine).toHaveLength(1);
  expect(lines[0].closest("tr")).toBe(withLine[0]);
});

it("keeps the pill and the line agreeing on the refused row", async () => {
  getMock.mockResolvedValue({
    data: { orders: [REFUSED, NO_ATTEMPT, SETTLED_AFTER_REFUSAL], currentPage: 1, totalPages: 1, total: 3 },
  });

  renderPage();

  const line = await screen.findByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
  const refusedRow = line.closest("tr")!;

  // The row's word is the refund reader's answer for the derived refusal state, and the line
  // beneath says the same fact in the operator's words: nobody has paid this back, and the provider
  // will not.
  const pill = Array.from(refusedRow.querySelectorAll("span")).find(
    (el) => el.textContent?.trim() === "Refund blocked",
  );
  expect(pill).toBeTruthy();
  expect(String(pill!.className).split(/\s+/)).toContain("bg-amber-100");
  // And nothing in the row claims the refund went back, or that the row is a plain paid one:
  // either would be the contradiction the second line exists to prevent.
  expect(refusedRow.textContent).not.toMatch(/Refund issued|Refund pending|Refund failed/);
  expect(
    Array.from(refusedRow.querySelectorAll("span")).some((el) => el.textContent?.trim() === "Paid"),
  ).toBe(false);
});
