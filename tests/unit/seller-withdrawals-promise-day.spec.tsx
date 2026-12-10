/**
 * @jest-environment jsdom
 */
// The approval's promise was a duration with no start: "Arrives within 3 working days", printed
// the same on the day it was approved and a week later, so a promise that had run out read
// exactly like one that had just been made. These cases pin the date it is due, the counting of
// working days, and the sentence a seller reads once the window has passed.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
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
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import Page, {
  businessDaysAfter,
  promiseForLabel,
  promiseDueDay,
  promiseLine,
} from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("counting the days a promise runs for", () => {
  it("counts working days and steps over Friday and Saturday", () => {
    // Tuesday 8 Dec 2026: Wed, Thu, then Sunday - Friday and Saturday are the weekend here.
    expect(businessDaysAfter("2026-12-08", 3)).toBe("2026-12-13");
    // Wednesday 2 Dec 2026: Thu, Sun, Mon.
    expect(businessDaysAfter("2026-12-02", 3)).toBe("2026-12-07");
    expect(businessDaysAfter("2026-12-02", 0)).toBe("2026-12-02");
  });

  it("reads the promise back from the sentence the admin chose", () => {
    expect(promiseForLabel("Arrives within 3 working days")?.kind).toBe("working_days");
    expect(promiseForLabel("Arrives within 3 working days")?.days).toBe(3);
    expect(promiseForLabel("Not scheduled yet: you will be told when the transfer is sent.")).toBeNull();
  });

  it("gives a few hours the next day to land on, and an instant promise the day itself", () => {
    expect(promiseDueDay({ kind: "hours", label: "Arrives within a few hours" }, "2026-12-02T21:00:00Z")).toBe(
      "2026-12-03",
    );
    expect(promiseDueDay({ kind: "instant", label: "Arrives immediately" }, "2026-12-02T09:00:00Z")).toBe(
      "2026-12-02",
    );
  });

  it("has no due day for a cut-off promise, because the hour it was submitted decides it", () => {
    const cutoff = promiseForLabel(
      "Submitted before 2:00 PM: next business day. After 2:00 PM: within 2 business days.",
    );
    expect(cutoff?.kind).toBe("cutoff");
    expect(promiseDueDay(cutoff, "2026-12-02T09:00:00Z")).toBeNull();
  });
});

describe("what the row says", () => {
  const approved = { status: "approved", settlementExpectation: "Arrives within 3 working days" };

  it("names the day it is due while the window is still open", () => {
    expect(promiseLine({ ...approved, decidedAt: "2026-12-08T09:00:00Z" }, "2026-12-10")).toEqual({
      text: "Arrives by 13 Dec 2026",
      overdue: false,
    });
  });

  it("says it was due and has not arrived, and that nothing has been taken away", () => {
    expect(promiseLine({ ...approved, decidedAt: "2026-12-02T09:00:00Z" }, "2026-12-10")).toEqual({
      text: "Approved 2 Dec 2026. It was due by 7 Dec 2026 and it has not arrived. It stays approved and the amount stays set aside.",
      overdue: true,
    });
  });

  it("anchors a promise with no window to the day it was given", () => {
    expect(
      promiseLine(
        {
          decidedAt: "2026-12-02T09:00:00Z",
          settlementExpectation: "Not scheduled yet: you will be told when the transfer is sent.",
        },
        "2026-12-10",
      ),
    ).toEqual({
      text: "Promised 2 Dec 2026 \u00b7 Not scheduled yet: you will be told when the transfer is sent.",
      overdue: false,
    });
  });

  it("counts from the Cairo day, not the UTC day the string starts with", () => {
    // 01:30 on 3 Dec in Cairo is stored 23:30Z on the 2nd. Read off the string, the promise
    // would count from the 2nd and answer 7 Dec; counted in Cairo it is 8 Dec - and on the
    // morning of the 3rd the row would have said "it was due yesterday" about a request
    // approved an hour earlier.
    expect(
      promiseLine({ ...approved, decidedAt: "2026-12-02T23:30:00Z" }, "2026-12-03"),
    ).toEqual({ text: "Arrives by 8 Dec 2026", overdue: false });
    expect(
      promiseLine({ ...approved, decidedAt: "2026-12-02T23:30:00Z" }, "2026-12-08"),
    ).toEqual({ text: "Arrives by 8 Dec 2026", overdue: false });
    expect(
      promiseLine({ ...approved, decidedAt: "2026-12-02T23:30:00Z" }, "2026-12-09"),
    ).toEqual({
      text: "Approved 3 Dec 2026. It was due by 8 Dec 2026 and it has not arrived. It stays approved and the amount stays set aside.",
      overdue: true,
    });
  });

  it("prints the sentence alone when the row carries no decision day", () => {
    expect(promiseLine({ settlementExpectation: "Arrives within 3 working days" }, "2026-12-10")).toEqual({
      text: "Arrives within 3 working days",
      overdue: false,
    });
  });
});

it("stops the row printing a bare duration and gives it a day instead", async () => {
  http.get.mockImplementation(async (url: string) => {
    if (url.includes("seller/wallet")) {
      return {
        data: {
          availableMinor: 400000,
          owedMinor: 0,
          refundReservedMinor: 0,
          heldMinor: 0,
          awaitingDecisionMinor: 0,
          awaitingPaymentMinor: 180000,
          currency: "EGP",
          withdrawalsOpen: true,
        },
      };
    }
    if (url.includes("payout-destinations")) {
      return { data: { destinations: [{ id: "d1", type: "bank_card", masked: "•••• 4242", isDefault: true }] } };
    }
    if (url.includes("seller/withdrawals")) {
      return {
        data: {
          withdrawals: [
            {
              id: "wr_2",
              amountMinor: 80000,
              status: "approved",
              methodMasked: "•••• 9931",
              requestedAt: "2026-12-02T06:00:00Z",
              decidedAt: "2026-12-02T08:00:00Z",
              settlementExpectation: "Arrives within 3 working days",
            },
          ],
        },
      };
    }
    return { data: {} };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(Page)),
  );
  await waitFor(() => expect(screen.getByText("Approved")).toBeTruthy());

  const text = container.textContent ?? "";
  // The bare duration is the defect: it never aged. A day on the line is the fix.
  expect(text).not.toContain("Arrives within 3 working days");
  expect(text).toMatch(/Arrives by \d+ \w{3} \d{4}|Approved \d+ \w{3} \d{4}\. It was due by \d+ \w{3} \d{4}/);
});
