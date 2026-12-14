/**
 * @jest-environment jsdom
 */
// The picker listed rows of identical shape, and which of them can take money today was visible
// only one at a time: select a row, read the amber lines under the field, select the next. On a
// list where the masks match as well - a rail that masks whole, or rows saved before the last
// four were recorded - the options read as the same words, so the seller could not tell which
// row was which before choosing it.
//
// So this walks the rendered select. Two facts: on a mixed list the payable rows are a group of
// their own, ahead of the ones that cannot be paid yet; and two rows whose identity matches are
// told apart in the option text, because a label nobody can distinguish is a label that hides
// the choice rather than offering it.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// Three rows of one rail with one mask between them, which is what a rail that masks whole (or a
// row saved before the last four were kept) produces. One is payable, one is inside its cooling
// window, one has an account name nobody has checked.
const row = (id: string, holder: string, extra: Record<string, unknown>) => ({
  id,
  type: "instant_bank",
  masked: "••••••••••••",
  holderName: holder,
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
  ...extra,
});

const soon = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

const serve = (destinations: unknown[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByPlaceholderText("0.00");
  // The picker's options come from the second read, which lands a tick after the amount field.
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
};

const groups = (select: HTMLSelectElement) =>
  Array.from(select.querySelectorAll("optgroup")).map((group) => ({
    label: group.getAttribute("label"),
    values: Array.from(group.querySelectorAll("option")).map((option) => option.value),
  }));

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the destination picker on a mixed list", () => {
  it("puts the rows that can be paid today in a group ahead of the ones that cannot", async () => {
    serve([
      row("blocked-cooling", "Cooling Seller", { payableAfter: soon() }),
      row("payable", "Payable Seller", {}),
      row("blocked-unchecked", "Unchecked Seller", { verifiedStatus: "unverified" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const found = groups(select);
    expect(found.map((group) => group.label)).toEqual(["Can be paid now", "Cannot be paid yet"]);
    expect(found[0].values).toEqual(["payable"]);
    // The two that cannot be paid yet, both of them, and nothing dropped from the list: a row the
    // picker hides is a destination the seller cannot see is theirs.
    expect(found[1].values.sort()).toEqual(["blocked-cooling", "blocked-unchecked"]);
  });

  it("tells apart two rows whose rail and mask read the same", async () => {
    serve([
      row("payable", "Payable Seller", {}),
      row("blocked-cooling", "Cooling Seller", { payableAfter: soon() }),
      row("blocked-unchecked", "Unchecked Seller", { verifiedStatus: "unverified" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    expect(labels.length).toBe(3);
    expect(new Set(labels).size).toBe(3);
    expect(labels.join(" | ")).toContain("Payable Seller");
  });

  it("leaves a list where every row can be paid as one plain list", async () => {
    serve([row("a", "A Seller", {}), row("b", "B Seller", {})]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    // No headings to read when there is nothing to separate.
    expect(groups(select)).toEqual([]);
    expect(Array.from(select.querySelectorAll("option")).map((option) => option.value)).toEqual([
      "a",
      "b",
    ]);
    // The account names are still there, and that is deliberate rather than an oversight: these
    // two masks are identical, so without the name the options read as the same words whether or
    // not the list is mixed. Grouping answers "which of these can be paid"; the name answers
    // "which of these is this", and only one of those questions depends on the list being mixed.
    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    expect(new Set(labels).size).toBe(2);
  });
});
