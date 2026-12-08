/**
 * @jest-environment jsdom
 */
// The column an admin reads before pressing pay: what the shop holds right now.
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
import { render, waitFor, cleanup, fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage, {
  destinationAgeLabel,
} from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (withdrawals: any[], body: Record<string, any> = {}) => {
  http.get.mockImplementation(() =>
    Promise.resolve({ data: { success: true, withdrawals, ...body } }),
  );
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
};

const baseRow = {
  id: "w1",
  shopId: "66f1c2d3e4b5a69788796a01",
  sellerId: "66f1c2d3e4b5a69788796a02",
  amountMinor: 45000,
  currency: "EGP",
  methodType: "vodafone_cash",
  methodMasked: "0106 **** 4750",
  status: "pending",
  requestedAt: "2026-12-14T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour Hassan",
};

const holdsCell = (container: HTMLElement) =>
  container.querySelectorAll("tbody tr td")[2]?.textContent ?? "";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows what the shop holds beside the amount being asked for", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("120.00 EGP"));
  expect(holdsCell(container)).not.toContain("short");
});

it("says when the shop is under zero, rather than showing a bare figure", async () => {
  serve([{ ...baseRow, availableMinor: 0, owedMinor: 20000 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("wallet is 200.00 EGP under zero"));
  // One fact, once: a wallet under zero means the available figure is 0, so printing "0.00 EGP"
  // above the reason said the same thing twice and invited reading it as "nothing to pay with".
  // The reason replaces the figure.
  expect(holdsCell(container)).not.toMatch(/(?<![\d.,])0\.00 EGP/);
});

it("says nothing is left after the request when the figure is zero and the wallet is not under", async () => {
  serve([{ ...baseRow, availableMinor: 0, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() =>
    expect(holdsCell(container)).toContain("nothing left after this request"),
  );
});

it("shows a dash, not zero, when the figure could not be read", async () => {
  serve([{ ...baseRow, availableMinor: null, owedMinor: null }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("—"));
  expect(holdsCell(container)).not.toMatch(/(?<![\d.,])0\.00 EGP/);
});

it("never compares the figure with the amount, because the figure is already after it", async () => {
  // The old line said "needs 330.00 EGP more" here. It was wrong: the figure has this row's
  // request already subtracted, so 120.00 beside a 450.00 request means 120.00 is what is left
  // once it is paid - the request is covered, and there is nothing more to need.
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("120.00 EGP"));
  expect(holdsCell(container)).not.toContain("more");
  expect(holdsCell(container)).not.toContain("needs");
});

it("says nothing extra when there is money left after the request", async () => {
  serve([{ ...baseRow, amountMinor: 45000, availableMinor: 90000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() => expect(holdsCell(container)).toContain("900.00 EGP"));
  expect(holdsCell(container)).not.toContain("more");
  expect(holdsCell(container)).not.toContain("nothing left");
});

it("names the column for what the figure is: what is left after this request", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() =>
    expect(container.querySelector("thead")?.textContent).toContain("After this request"),
  );
  // Not "Shop holds": the figure is net of this row's own request, so calling it the shop's
  // balance invites reading 0.00 as "nothing to pay with" when it means "nothing left after".
  expect(container.querySelector("thead")?.textContent).not.toContain("Shop holds");
  expect(container.textContent).toContain("including the one on its own row");
});

it("stamps the header with when the figures were read", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }], {
    figuresAsOf: "2026-12-14T09:52:00.000Z",
  });

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toMatch(/as of (\d{1,2} \w{3} )?\d{2}:\d{2}/));
});

it("says the list was cut when it hit the hundred", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }], { hasMore: true });

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toContain("Showing the 100 oldest"));
});

it("echoes the promise stored at approval in the pay dialog", async () => {
  serve([
    {
      ...baseRow,
      status: "approved",
      availableMinor: 90000,
      owedMinor: 0,
      settlementExpectation: "Settles next business day when submitted before 2:00 PM",
    },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText("Mark paid")).toBeTruthy());
  fireEvent.click(screen.getByText("Mark paid"));

  await waitFor(() =>
    expect(screen.getByText(/Promised to the seller at approval/)).toBeTruthy(),
  );
  expect(screen.getByText(/Settles next business day/)).toBeTruthy();
});

it("says how old the destination is", async () => {
  serve([
    {
      ...baseRow,
      availableMinor: 90000,
      owedMinor: 0,
      destinationAddedAt: "2026-12-03T10:00:00.000Z",
    },
  ]);

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toMatch(/added .* ago|added \d+ \w{3} \d{4}/));
});

it("says nothing about age when the destination row is gone", async () => {
  serve([{ ...baseRow, availableMinor: 90000, owedMinor: 0, destinationAddedAt: null }]);

  const { container } = renderPage();

  await waitFor(() => expect(container.textContent).toContain("900.00 EGP"));
  expect(container.textContent).not.toContain("added");
});

describe("destinationAgeLabel", () => {
  const now = Date.parse("2026-12-14T09:00:00.000Z");
  const age = (value: string) => destinationAgeLabel(value, now);

  it("counts an hour-old destination in minutes, because the hour is the signal", () => {
    expect(age("2026-12-14T08:40:00.000Z")).toBe("added 20 minutes ago");
    expect(age("2026-12-14T08:59:00.000Z")).toBe("added 1 minute ago");
  });

  it("counts a same-day destination in hours, not as a date", () => {
    expect(age("2026-12-14T05:00:00.000Z")).toBe("added 4 hours ago");
  });

  it("counts days up to a month", () => {
    expect(age("2026-12-11T09:00:00.000Z")).toBe("added 3 days ago");
    expect(age("2026-11-20T09:00:00.000Z")).toBe("added 24 days ago");
  });

  it("falls back to a date once it is old enough not to matter", () => {
    expect(age("2026-03-02T10:00:00.000Z")).toContain("2026");
    expect(age("2026-03-02T10:00:00.000Z")).not.toContain("ago");
  });

  it("says nothing for a missing or unusable date", () => {
    expect(destinationAgeLabel(null, now)).toBe("");
    expect(destinationAgeLabel("nonsense", now)).toBe("");
  });

  it("floors, so an age never reads older than it is", () => {
    expect(age("2026-12-14T07:30:00.000Z")).toBe("added 1 hour ago");
    expect(age("2026-12-13T09:20:00.000Z")).toBe("added 23 hours ago");
    expect(age("2026-12-12T10:00:00.000Z")).toBe("added 1 day ago");
  });
});

it("promises only what the query delivers: the oldest hundred, not every request", async () => {
  serve([{ ...baseRow, availableMinor: 12000, owedMinor: 0 }]);

  const { container } = renderPage();

  await waitFor(() =>
    expect(container.textContent).toContain("The oldest requests waiting on a decision"),
  );
  // The endpoint is take: 100 with no cursor, so "Every request" claimed a completeness the
  // query cannot deliver - and the rows it drops are the newest, the ones a seller is waiting
  // on now.
  expect(container.textContent).not.toContain("Every request waiting");
  expect(container.textContent).toContain("up to a hundred at a time");
});
