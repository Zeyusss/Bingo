/**
 * @jest-environment jsdom
 */
// One basis for every date on the withdrawals page.
//
// The page had two readers: `when()` formatted a request's day in the runtime's zone, and
// `dayLabelOf` read every other day off the stored string, so one request could read as two
// different days on one screen. The reviewer rendered one payload in two browser zones and got
// 10 Dec in the Asked cell for a UTC reader and 11 Dec for a Cairo one, beside a settled line
// that said 10 Dec to both - the day before the request was made.
//
// The basis is the shop's civil day, Africa/Cairo, and the unit suite starts in UTC (TZ=UTC in
// the test:unit script): a formatter
// that follows the reader answers the UTC day and fails, which is the defect. The July fixture
// is the other half - Egypt is +03:00 in July and +02:00 in December, so an implementation with
// a fixed +2 offset passes the December case and is an hour, and a whole day cell, wrong in
// summer.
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

import React from "react";
import { render, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnMount: false } },
  });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

/** One paid request, asked and settled on the same shop-day, from the stamps given. */
const serveWalletWith = (requestedAt: string, settledAt: string) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: false,
            availableMinor: 45000,
            owedMinor: 0,
            heldMinor: 0,
            refundReservedMinor: 0,
            pendingRequestMinor: 0,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    if (url.includes("/seller/withdrawals")) {
      return Promise.resolve({
        data: {
          success: true,
          withdrawals: [
            {
              id: "w1",
              amountMinor: 10000,
              settledMinor: 10000,
              status: "paid",
              requestedAt,
              settledAt,
              payoutReference: "REF-1",
            },
          ],
        },
      });
    }
    return Promise.resolve({ data: { success: true } });
  });
};

/** The two day cells for the one row: the Asked cell and the settled line under the amount. */
const dayCells = async () => {
  const asked = await screen.findByText(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/, {
    selector: "td:nth-of-type(1), td",
  });
  const all = Array.from(document.querySelectorAll("td"))
    .map((cell) => (cell.textContent ?? "").trim())
    .filter((text) => /^\d{1,2} [A-Z][a-z]{2} \d{4}$/.test(text));
  const settled = Array.from(document.querySelectorAll("p"))
    .map((p) => (p.textContent ?? "").trim())
    .filter((text) => text.includes("REF-1"));
  // The Asked cell also carries its mobile label ("Asked"), so the day is read out of it.
  const askedDay = (String(asked.textContent).match(/\d{1,2} [A-Z][a-z]{2} \d{4}/) ?? [""])[0];
  return { asked: askedDay, all, settled };
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows one shop-day for the request and its settlement, in December", async () => {
  // 2026-12-10T22:30Z is 00:30 on 11 December in Cairo (+02:00), and 23:30Z is 01:30 the same
  // morning: one shop-day, two stamps, and the screen has to say so in both cells.
  serveWalletWith("2026-12-10T22:30:00.000Z", "2026-12-10T23:30:00.000Z");
  renderPage();

  const { asked, settled } = await dayCells();
  expect(asked).toContain("11 Dec 2026");
  expect(settled).toHaveLength(1);
  expect(settled[0]).toContain("11 Dec 2026");
  // And the two cells agree with each other, which is the defect stated as an assertion.
  expect(settled[0]).toContain(asked);
});

it("shows one shop-day in summer, where a fixed +2 offset is a day out", async () => {
  // 2026-07-15T21:30Z is 00:30 on 16 July in Cairo (+03:00). A fixed +2 formatter answers
  // 15 July, which is why a December-only fixture cannot see the offset bug.
  serveWalletWith("2026-07-15T21:30:00.000Z", "2026-07-15T22:30:00.000Z");
  renderPage();

  const { asked, settled } = await dayCells();
  expect(asked).toContain("16 Jul 2026");
  expect(settled).toHaveLength(1);
  expect(settled[0]).toContain("16 Jul 2026");
});

it("leaves a midday row on the day it already said, so the fix is not a shift", async () => {
  // The control: 2026-12-10T10:00Z is midday in Cairo and the same calendar day in UTC, so the
  // old code was right here. A fix that moves every cell instead of choosing a basis reddens
  // this one.
  serveWalletWith("2026-12-10T10:00:00.000Z", "2026-12-10T12:00:00.000Z");
  renderPage();

  const { asked, settled } = await dayCells();
  expect(asked).toContain("10 Dec 2026");
  expect(settled).toHaveLength(1);
  expect(settled[0]).toContain("10 Dec 2026");
});

it("keeps the two cells apart when the request and the settlement fall on different shop-days", async () => {
  // L1: asked at 23:30 Cairo on 10 Dec, settled at 01:30 Cairo on 11 Dec. The seller asked
  // before midnight and the money moved after it, so the row is two days and must read as two.
  // This is the fixture that fails a "make every date on the row agree" fix, which is why the
  // cut formats each cell's own stamp rather than picking one stamp for the row.
  serveWalletWith("2026-12-10T21:30:00.000Z", "2026-12-10T23:30:00.000Z");
  renderPage();

  const { asked, settled } = await dayCells();
  expect(asked).toContain("10 Dec 2026");
  expect(settled).toHaveLength(1);
  expect(settled[0]).toContain("11 Dec 2026");
});
