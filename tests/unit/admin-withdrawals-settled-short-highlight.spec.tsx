/**
 * @jest-environment jsdom
 */
// A paid row prints what the rail settled for. When the rail sent less than the seller asked for,
// the row carried both figures and neither was marked: an admin matching a bank line had to find
// the second number and subtract. The amount asked stays the headline, because that is what the
// bank line is matched against; the settled clause is what points when it came up short.
//
// The negative here is the treatment, not the line. Every case below has the settled line present,
// so a change that merely draws the line passes none of them by accident.
//
// Two things are pinned as properties rather than as colours. A short row is treated differently
// from an exact one, and an over-settled row is treated the same as an exact one: the cases
// compare the clause's class list to the exact row's instead of naming the amber token, so the
// colour can change without rewriting them, and the rule cannot quietly widen to `!==` without the
// over-settled case going red. An over-settled payout is not a shortfall, so it is not this row's
// colour, and the strict comparison is what keeps a future writer from making it one.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage, {
  settledParts,
} from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const base = {
  shopId: "shop1",
  sellerId: "sel1",
  currency: "EGP",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "paid",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour",
  availableMinor: 0,
  owedMinor: 0,
};

// 450.00 asked, 445.00 settled: the row the highlight exists for.
const shortRow = { ...base, id: "w-short", amountMinor: 45000, settledMinor: 44500,
  settledAt: "2026-12-12T15:30:00.000Z", payoutReference: "TRX-8891" };
// Settled exactly what was asked: the clause is there and must stay plain.
const exactRow = { ...base, id: "w-exact", amountMinor: 32000, settledMinor: 32000,
  settledAt: "2026-12-12T11:05:00.000Z", payoutReference: "TRX-8892" };
// 300.00 asked, 305.00 settled: the rail sent more. The pay action refuses that state today, so
// this row is the shape a manual correction, a future writer or a restored backup would produce -
// and it must not be painted as a shortfall.
const overRow = { ...base, id: "w-over", amountMinor: 30000, settledMinor: 30500,
  settledAt: "2026-12-12T09:15:00.000Z", payoutReference: "TRX-8890" };
// Paid before the settled figure was recorded: absent is not a shortfall.
const unknownRow = { ...base, id: "w-unknown", amountMinor: 21000, settledMinor: null,
  settledAt: null, payoutReference: null };

const serve = () => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: {
        success: true,
        scope: String(url).includes("status=paid") ? "paid" : "waiting",
        withdrawals: String(url).includes("status=paid")
          ? [shortRow, overRow, exactRow, unknownRow]
          : [],
      },
    }),
  );
};

const renderPaid = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
  const paidCard = await screen.findByRole("button", { name: /paid/i });
  await waitFor(() => expect(paidCard.getAttribute("aria-pressed")).toBe("false"));
  paidCard.click();
  await waitFor(() => expect(document.body.textContent).toMatch(/settled 445\.00 EGP/));
  return view;
};

// The clause span itself, found by its whole text, so a class on some ancestor cannot satisfy
// the case: the amber has to be on the thing that says the figure.
const clause = (container: HTMLElement, text: string) => {
  const match = [...container.querySelectorAll("span")].find(
    (el) => (el.textContent || "").trim() === text,
  );
  if (!match) throw new Error(`no clause span reading "${text}"`);
  return match;
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("paints the settled clause amber when the rail settled below the amount asked", async () => {
  serve();
  const { container } = await renderPaid();

  const short = clause(container, "settled 445.00 EGP");
  const exact = clause(container, "settled 320.00 EGP");
  // The property: a short row is treated differently from one that settled exactly. The class
  // that carries it is asserted once, so a colour swap does not need this file rewritten.
  expect(short.className).not.toBe(exact.className);
  expect(short.className).toContain("amber");
  expect(String(short.className).split(/\s+/)).toContain("font-medium");

  // The amount asked stays the headline in its own column, unchanged by the highlight.
  const row = short.closest("tr") as HTMLElement;
  expect(row.textContent).toContain("450.00 EGP");

  // The reference is the same fact on a short row as on an exact one, so it is not painted.
  const ref = [...row.querySelectorAll("span")].find((el) =>
    (el.textContent || "").includes("TRX-8891"),
  );
  expect(ref).toBeTruthy();
  expect((ref as HTMLElement).className).not.toContain("amber");
});

it("leaves an over-settled clause looking exactly like an exact one", async () => {
  serve();
  const { container } = await renderPaid();

  const over = clause(container, "settled 305.00 EGP");
  const exact = clause(container, "settled 320.00 EGP");
  // The property, not the colour: the row that received more than it asked for carries the same
  // treatment as a row that settled exactly, whatever that treatment happens to be.
  expect(over.className).toBe(exact.className);
  expect(over.className).not.toContain("amber");
});

it("leaves the clause plain when the rail settled exactly what was asked", async () => {
  serve();
  const { container } = await renderPaid();

  const exact = clause(container, "settled 320.00 EGP");
  expect(exact.className).not.toContain("amber");
  // The line is present in both cases, which is what makes the case above about the paint.
  expect(exact.textContent).toBe("settled 320.00 EGP");
});

it("leaves the clause plain when no settled figure was recorded", async () => {
  serve();
  const { container } = await renderPaid();

  const unknown = clause(container, "settled \u2014");
  expect(unknown.className).not.toContain("amber");
});

it("decides the highlight from the two figures, not from the line existing", () => {
  expect(settledParts(shortRow as any)?.settledShort).toBe(true);
  // Over-settled is not short: the rule is a shortfall, not a disagreement.
  expect(settledParts(overRow as any)?.settledShort).toBe(false);
  expect(settledParts(exactRow as any)?.settledShort).toBe(false);
  // A missing figure is not a shortfall: nothing measured one.
  expect(settledParts(unknownRow as any)?.settledShort).toBe(false);
  // A row that has not been paid has no clause at all, whatever its figures say.
  expect(settledParts({ ...shortRow, status: "approved" } as any)).toBeNull();
});
