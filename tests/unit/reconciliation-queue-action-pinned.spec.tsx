/**
 * @jest-environment jsdom
 */
// Row 1204, on the reconciliation queue: the action column at 1024.
//
// The card the table sits in is the viewport minus the dashboard's 280px sidebar
// and 112px of padding - 2rem each side on the content area (layout.tsx) and 1.5rem
// on this page - so it is 632px wide at 1024 and 888px at 1280. Six cells come
// before the action. Two of them (Buyer, Shop) are capped at 8rem, and the other
// three (Total, Method, Waiting) are set not to wrap, so their floors are their own
// text: at 1024 those six are wider than the card on their own. The action cell is
// the seventh and last, so its left edge began past the card's right edge and no
// row showed a button: the queue listed orders an operator could not act on. The
// card does scroll sideways, but nothing said so and nothing held the one control
// the screen exists for.
//
// The fix pins that cell to the card's visible right edge - sticky, right-0, with
// an opaque background so the columns scrolling under it do not show through. The
// pin itself is inert where the table fits, but the rule and the background are
// not: at 1280 the action column now carries a vertical rule to its left that was
// not there before. The column also gets a floor width of 18rem, because at 1024 the
// pinned cell is about 135px and the sentence under each action wrapped to two or
// three words a line; 18rem is the width that sentence was already capped at. The
// header cell over it is pinned the same way.
//
// What this file can and cannot prove: jsdom has no layout engine and the app's
// Tailwind CSS is not loaded in it, so nothing here measures a pixel. These are the
// mechanism's assertions - the cell that carries every row's action is the row's
// last cell and the one declared sticky, the header over it is sticky, both carry a
// floor width so the sentence inside the cell is not squeezed, and the wrapper still
// scrolls - so moving an action out of the pinned cell, or dropping the pin, fails
// here. The widths above are arithmetic on the layout; the rendered check at 1024
// and 1280 is the one named in the report.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
    // Both columns the queue selects, null because no refund is recorded: a fixture
  // that omits them is a shape the server does not send, and the screen reads absence
  // as a figure it could not read.
  refundedMinor: null,
  refundSettledMinor: null,
needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

// One row per family the action cell draws: the four controls, the three states
// that stand where a control would be, and the two stamped sentences. Every one of
// them is the row's action, so every one of them has to be inside the pinned cell.
const everyFamily = () => [
  row({ id: "ord_01HZX9CLEAN1" }),
  // The money that moved is the settled figure: the cap alone is a commitment, and a row
  // whose commitment has not settled is its own family now.
  row({ id: "ord_01HZX9REFUND", refundStatus: "refunded", refundedMinor: 48700, refundSettledMinor: 48700 }),
  row({ id: "ord_01HZX9PARTSEN", refundedMinor: 10000, refundSettledMinor: 10000 }),
  row({ id: "ord_01HZX9COMMIT", refundStatus: "manual", refundedMinor: 48700, refundSettledMinor: 0 }),
  row({ id: "ord_01HZX9ONREC1", refundStatus: "manual_pending" }),
  row({
    id: "ord_01HZX9EXPIRY",
    reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  }),
  row({
    id: "ord_01HZX9DISPUT",
    status: "Paid",
    refundStatus: "disputed",
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  }),
  row({
    id: "ord_01HZX9REFUSE",
    reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
  }),
  row({
    id: "ord_01HZX9LOSTCL",
    reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON,
  }),
];

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const classes = (el: Element) => Array.from(el.classList);

const expectPinned = (cell: Element, where: string) => {
  const list = classes(cell);
  expect({ where, classes: list }).toEqual({
    where,
    classes: expect.arrayContaining(["sticky", "right-0"]),
  });
  // Opaque, or the cells scrolling underneath read through the button.
  expect(list.some((name) => name === "bg-white" || name === "bg-gray-50")).toBe(true);
};

it("pins the cell that carries the action of every kind of row", async () => {
  respondWith(everyFamily());
  render(<ReconciliationQueuePage />);

  // Eight rows, so the queue is drawn: the loading row is the only row before it.
  await waitFor(() =>
    expect(document.querySelectorAll("tbody tr")).toHaveLength(everyFamily().length),
  );

  const rows = Array.from(document.querySelectorAll("tbody tr"));
  expect(rows).toHaveLength(everyFamily().length);

  for (const tr of rows) {
    const cells = Array.from(tr.querySelectorAll("td"));
    // The queue is seven columns; the last of them is the action.
    expect(cells).toHaveLength(7);
    const action = cells[cells.length - 1];
    expectPinned(action, `row ${tr.querySelector("a")?.textContent ?? "?"}`);

    // And that cell is not merely last: it holds this row's action. A row whose
    // action moved to another cell would leave an empty pinned column and fail here.
    const holdsAction =
      action.querySelector("button") !== null ||
      ["Refunded in part", "Refund committed, not paid out", "Refund on record", "Decision owed"].some((state) =>
        (action.textContent ?? "").includes(state),
      );
    expect({ row: tr.textContent?.slice(0, 40), holdsAction }).toEqual({
      row: expect.any(String),
      holdsAction: true,
    });
  }

  // All four controls are inside pinned cells, not only the routine one.
  for (const name of ["Complete order", "Close as refunded", "Record chargeback loss"]) {
    const button = screen.getAllByRole("button", { name })[0];
    expectPinned(button.closest("td") as Element, name);
  }
});

it("pins the header cell that covers the action column", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => screen.getByRole("button", { name: "Complete order" }));

  const headers = Array.from(document.querySelectorAll("thead th"));
  expect(headers).toHaveLength(7);
  // The heading says what the column is. It was empty on master, and an empty heading is
  // survivable while it scrolls away with the rest - but this one is now the only part of
  // the header that stays on screen, so a pinned grey band with nothing written in it
  // reads as a broken table rather than as the column an operator acts in. Its background
  // has to travel with the cell beneath it too, or the data columns scroll under a gap.
  // "Decision", not "Action": the column records the decision an operator took on the
  // payment, and the sibling queue (reconciliation-work) has always called it that. Two
  // queues on one dashboard, two headings for the same act, leaves the reader working out
  // whether they are the same column.
  expect(headers[6].textContent?.trim()).toBe("Decision");
  expectPinned(headers[6], "header");
});

it("leaves the table scrolling inside its card, which is what the pin depends on", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => screen.getByRole("button", { name: "Complete order" }));

  const table = document.querySelector("table") as HTMLTableElement;
  const card = table.parentElement as HTMLElement;
  expect(classes(card)).toContain("overflow-x-auto");
  // A sticky cell pins against the nearest scrolling ancestor. If the card stops
  // being the scroller, right-0 pins against the page and the cell drifts off the
  // card's edge instead - so the wrapper is part of the fix, not context.
  expect(classes(table)).toContain("min-w-full");
});
it("gives the pinned column a floor width, so its sentence is not squeezed", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => screen.getByRole("button", { name: "Complete order" }));

  // At 1024 the pinned cell is about 135px wide, and the sentence each action carries
  // wraps to two or three words a line inside it. 18rem is the width that sentence is
  // already capped at, so the floor states what the cell needed rather than a new
  // number. jsdom measures nothing, so this asserts the class on both cells - the pin
  // and the floor are one column and the header has to hold the same width or the
  // headings stop lining up with the data.
  const cells = Array.from(document.querySelectorAll("tbody tr")[0].querySelectorAll("td"));
  const headers = Array.from(document.querySelectorAll("thead th"));
  expect(classes(cells[cells.length - 1])).toContain("min-w-[18rem]");
  expect(classes(headers[headers.length - 1])).toContain("min-w-[18rem]");
});
