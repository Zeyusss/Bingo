/**
 * @jest-environment jsdom
 */
// The seller's Orders Management table has to fit its card at both widths it is read at, and the
// two columns that used to hang off the card live in the row's own panel now. The layout itself is
// measured in a browser (see the cut's report); what a test can hold is the structure that makes it
// possible: three columns that are off the card at a phone's width are hidden there and printed in
// the panel instead, and the panel is reached by one affordance that is always drawn.
import React from "react";
import { act } from "react-dom/test-utils";
import { createRoot } from "react-dom/client";

const mockOrders = [
  {
    id: "66f1a2b3c4d5e6f708091200",
    status: "Paid",
    total: 300,
    createdAt: "2026-12-05T10:00:00.000Z",
    deliveryStatus: "Processing",
    user: { id: "u1", name: "Nour Hassan", avatar: null },
    items: [
      { id: "i1", personalizationData: { instructions: "Engrave the name", text: "To Yasmine" } },
    ],
    orderHeadline: {
      label: "Refund in progress",
      sentence: "The money is still with the payment provider while the case is decided.",
      buyerUpdate: true,
      refundDetail: null,
    },
  },
];

jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: {
      orders: mockOrders,
      pagination: { total: 1, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false },
    },
    isLoading: false,
  }),
}));
jest.mock("apps/seller-ui/src/shared/components/filters/FilterControls", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/seller-ui/src/shared/components/pagination/Pagination", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/seller-ui/src/hooks/usePaginationAndFilters", () => ({
  usePaginationAndFilters: () => ({
    limit: 10,
    search: "",
    setSearch: jest.fn(),
    sortBy: "createdAt",
    setSortBy: jest.fn(),
    sortOrder: "desc",
    setSortOrder: jest.fn(),
    queryString: "",
    clearFilters: jest.fn(),
    setPage: jest.fn(),
    setLimit: jest.fn(),
    filters: { status: "all", deliveryStatus: "all" },
    setFilter: jest.fn(),
  }),
}));

import OrdersPage from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";

// React 18's act() only flushes when the environment says it is a test.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const render = () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(React.createElement(OrdersPage));
  });
  return host;
};

const headers = (host: HTMLElement) =>
  Array.from(host.querySelectorAll("th")).map((cell) => ({
    text: (cell.textContent || "").trim(),
    hidden: cell.className.includes("hidden md:table-cell"),
  }));

describe("the seller orders table fits its card", () => {
  it("hides the three columns a phone has no room for, and keeps them in the row's panel", () => {
    const host = render();
    const cells = headers(host);

    // Order ID, the status sentence and the affordance are the row at a phone's width.
    expect(cells.filter((cell) => !cell.hidden).map((cell) => cell.text)).toEqual([
      "Order ID",
      "Order status",
      "Row details",
    ]);
    // Buyer, Total and Date are still columns at 1280 - hidden only below md - and the panel is
    // where they are printed at the narrower width.
    expect(cells.filter((cell) => cell.hidden).map((cell) => cell.text)).toEqual([
      "Buyer",
      "Total",
      "Date",
    ]);
    // The two that used to stand as columns are gone from the table entirely.
    expect(cells.map((cell) => cell.text)).not.toContain("Personalization");
    expect(cells.map((cell) => cell.text)).not.toContain("Actions");
  });

  it("draws one affordance per row, closed, and puts the two jobs behind it", () => {
    const host = render();
    const affordance = host.querySelector('[data-testid="row-affordance"]') as HTMLButtonElement;

    expect(affordance).not.toBeNull();
    expect(affordance.getAttribute("aria-expanded")).toBe("false");
    // The panel it names is the row's own, and it is not in the document until the row is open.
    const panelId = affordance.getAttribute("aria-controls");
    expect(panelId).toBe("order-panel-66f1a2b3c4d5e6f708091200");
    expect(host.querySelector(`#${panelId}`)).toBeNull();
    // Neither job is on the closed row: the payout-adjacent button and the personalization text
    // are what the two removed columns used to put in front of a seller.
    expect(host.textContent).not.toContain("Update Status");
    expect(host.textContent).not.toContain("Engrave the name");
    // The sentence that carries the money fact is on the row, not behind the affordance.
    expect(host.textContent).toContain("The money is still with the payment provider");
    // The row is the control that opens it, so a closed row says it is closed - the affordance's own
  // aria-expanded is a different element's state and would stay true here if this one broke.
  const orderRow = host.querySelector("tbody tr");
  expect(orderRow?.getAttribute("aria-expanded")).toBe("false");
});

  it("prints the status sentence on the row's own line, not inside the cell, at every width", () => {
    // The sentence carries the money fact, so it has to be visible on the closed row. Inside the
    // status column it had 154px at 390 and 130px at 1280 and wrapped to seven and twelve lines,
    // which is not read; on its own line it has the row's width. It is drawn there at every width
    // now - no breakpoint decides it - and the cell above carries the label alone.
    const host = render();
    const rowLine = Array.from(host.querySelectorAll("tr")).find((row) =>
      row.querySelector('[data-testid="order-headline-sentence"]') !== null,
    );
    expect(rowLine).toBeDefined();
    expect(rowLine!.className.split(/\s+/)).not.toContain("md:hidden");
    // It spans every column the header actually draws, counted in this same render: a literal
    // here would be right until a column is added, and wrong past the table's own edge until
    // then - and the number is the one thing this row line introduces that a class cannot show.
    const cell = rowLine!.querySelector("td")!;
    const headerCells = host.querySelectorAll("thead th").length;
    expect(Number(cell.getAttribute("colspan"))).toBe(headerCells);
    // Nothing renders the sentence inside the status cell any more, so the two cannot both show.
    expect(
      host.querySelector('[data-testid="order-headline"] [data-testid="order-headline-sentence"]'),
    ).toBeNull();
    // Value and age ride the same line, above the sentence, but only where the columns that hold
    // them are gone: from md up they are columns again and this line is hidden.
    const valueAndAge = rowLine!.querySelector('[data-testid="row-value-and-age"]')!;
    expect(valueAndAge.className.split(/\s+/)).toContain("md:hidden");
    expect(valueAndAge.textContent).toContain("300.00 EGP");
    expect(valueAndAge.textContent).toContain("5 Dec 2026");
    // And it is on the closed row: no affordance was touched in this case.
    expect(host.querySelector('[data-testid="row-affordance"]')!.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the panel from the row itself, not only from the chevron", () => {
    // The chevron is the indicator; the row is the target. A seller who taps the row and gets
    // nothing has to find a 40px circle on a phone, and that is the whole affordance for Actions.
    const host = render();
    const row = host.querySelector("tbody tr") as HTMLTableRowElement;

    act(() => {
      row.click();
    });

    expect(host.querySelector("#order-panel-66f1a2b3c4d5e6f708091200")).not.toBeNull();
    expect(host.querySelector('[data-testid="row-affordance"]')!.getAttribute("aria-expanded")).toBe("true");
    // The marker covers the whole row at this width: the cell band and the sub-line band that
    // carries the amount, the date and the money sentence. A tint that stops at the cells leaves
    // the two things a seller opens the row to read outside it. The rows are found by the state
    // they declare, and the tint is then asserted on them - the tint is the picture, not the fact.
    const openRows = Array.from(host.querySelectorAll('tr[data-open="true"]'));
    expect(openRows.length).toBe(2);
    for (const tr of openRows) expect(String(tr.className).split(/\s+/)).toContain("bg-orange-50/60");
    // The row itself is the control that opens it, so the row is what says it is open - the
    // affordance's own aria-expanded is a different element's state.
    const openRowEl = host.querySelector('tbody tr[data-open="true"]');
    expect(openRowEl?.getAttribute("aria-expanded")).toBe("true");
    // The order row says it is open to a reader. The band is part of that row and carries no
    // expanded state of its own, so only the row that holds cells is asked.
    const openOrderRows = openRows.filter((tr) => tr.querySelector("td[colspan]") === null);
    expect(openOrderRows).toHaveLength(1);
    expect(openOrderRows[0].getAttribute("aria-expanded")).toBe("true");
    // The second tinted row is the band that carries the sentence, at every width now - the tint
    // still has to cover it, because the sentence is one of the things the row is opened to read.
    expect(openRows[1].querySelector('[data-testid="order-headline-sentence"]')).not.toBeNull();
  });

  it("opens the same panel when the click lands on the band, not on the row above it", () => {
    // The band is part of the row to a reader: it sits inside the row's tint and carries the sentence
    // the row exists to show, and it draws at every width now. A strip across every row that does
    // nothing when clicked reads as a broken list, so it carries the row's own handler.
    const host = render();
    const band = Array.from(host.querySelectorAll("tr")).find(
      (row) => row.querySelector('[data-testid="order-headline-sentence"]') !== null,
    );
    expect(band).toBeTruthy();
    expect(host.querySelector("#order-panel-66f1a2b3c4d5e6f708091200")).toBeNull();

    act(() => {
      (band?.querySelector('[data-testid="order-headline-sentence"]') as HTMLElement).click();
    });

    // The same panel the row's own click opens: same id, same content, and the row above is tinted
    // with it - one open state, two bands.
    const panel = host.querySelector("#order-panel-66f1a2b3c4d5e6f708091200");
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("Engrave the name");
    const openRows = Array.from(host.querySelectorAll('tr[data-open="true"]'));
    expect(openRows.length).toBe(2);
    for (const tr of openRows) expect(String(tr.className).split(/\s+/)).toContain("bg-orange-50/60");
  });

  it("gives the affordance column a label and a touch target", () => {
    const host = render();
    const affordance = host.querySelector('[data-testid="row-affordance"]') as HTMLButtonElement;

    // A blank header would leave a gap in a band where every other column is named.
    expect(host.querySelector("thead")!.textContent).toContain("Row details");
    expect(affordance.getAttribute("aria-label")).toBeTruthy();
    // 40px square, which is the smallest target that is reliably hittable on a phone.
    expect(String(affordance.className).split(/\s+/)).toContain("h-10");
    expect(String(affordance.className).split(/\s+/)).toContain("w-10");
  });

  it("opens the row's panel with the two jobs and the three columns it does not have room for", () => {
    const host = render();
    const affordance = host.querySelector('[data-testid="row-affordance"]') as HTMLButtonElement;
    expect(affordance.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      (host.querySelector('[data-testid="row-affordance"]') as HTMLButtonElement).click();
    });

    // Re-read the node: a state change can replace the button the click was sent to.
    const opened = host.querySelector('[data-testid="row-affordance"]') as HTMLButtonElement;
    expect(opened.getAttribute("aria-expanded")).toBe("true");
    const panel = host.querySelector("#order-panel-66f1a2b3c4d5e6f708091200");
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain("Update Status");
    expect(panel!.textContent).toContain("Engrave the name");
    expect(panel!.textContent).toContain("To Yasmine");
    // The buyer, which is the one column the row's own line does not carry.
    expect(panel!.textContent).toContain("Nour Hassan");
  });
});
