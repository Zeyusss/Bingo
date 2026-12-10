/**
 * @jest-environment jsdom
 */
// Row 1260, on the reconciliation queue: the shape below the breakpoint.
//
// The table's own width is 1027px with the action column at its 18rem floor, and the card
// it sits in is the viewport less the 280px sidebar, 112px of page padding and the 15px
// scrollbar, so it first fits at a 1436 viewport; the breakpoint is 1440, the first round
// width above that, so the table never runs on four pixels of slack.
// At 1024 the card is 617px and the action column began 412px past its right edge, so the
// order, its money, the wait and the action - the four things that decide a row - were
// never on screen together.
//
// Below the breakpoint the same seven cells are laid out as one card per row. It is one
// DOM in both shapes, on purpose: a second, hidden copy of the rows would put two controls
// per row in the document, and a screen reader or a browser's form state would then have to
// agree about which one it is looking at. What this file can prove is the mechanism - the
// header goes, the row becomes a grid, each line carries its own label, the pin and its
// floor are released, and the action cell's sentences stop being capped at 18rem - because
// jsdom measures nothing. The rendered check is the frame at 1024 in the report.
//
// Same pass: the row's own reason moved out of the Order cell. It sat in a 320px block inside
// a 113px column, where the cap was wider than the cell it was in and the sentence wrapped one
// or two words a line; it is now in the action cell, in the one place on the row that is wide
// enough, which is where the other families' sentences already were.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  DEFAULT_RECONCILIATION_REASON,
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
  needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const classes = (el: Element) => Array.from(el.classList);
const NARROW = "max-[1439px]";

const drawn = async () => {
  // Seven cells, not one: the loading row is a single cell and it is there first.
  await waitFor(() =>
    expect(document.querySelectorAll("tbody tr")[0]?.querySelectorAll("td")).toHaveLength(7),
  );
  const tr = document.querySelector("tbody tr") as HTMLTableRowElement;
  return {
    tr,
    cells: Array.from(tr.querySelectorAll("td")),
    headers: Array.from(document.querySelectorAll("thead th")),
  };
};

it("takes the header away below the breakpoint, because every line says its own name", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);
  const { cells } = await drawn();

  // The header is the only part of the table that cannot survive a stacked row: it is a
  // row of names over seven columns, and there are no columns left to name.
  const thead = document.querySelector("thead") as HTMLElement;
  expect(classes(thead)).toContain(`${NARROW}:hidden`);
  // So the label moves into the line it belongs to. Buyer, shop, method and the wait are
  // the four the header was naming; the order id and the total are what a card is about,
  // and they read as themselves.
  const labels = ["Buyer", "Shop", "Method", "Waiting"];
  const labelled = cells.filter((cell) =>
    labels.some((name) => classes(cell).includes(`${NARROW}:before:content-['${name}']`)),
  );
  expect(labelled).toHaveLength(labels.length);
});

it("lays a row out as a card, with the order and its money on the headline", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);
  const { tr, cells } = await drawn();

  const card = classes(tr);
  for (const name of [
    `${NARROW}:grid`,
    `${NARROW}:rounded-xl`,
    `${NARROW}:border`,
    `${NARROW}:bg-white`,
    `${NARROW}:p-4`,
  ]) {
    expect({ name, has: card.includes(name) }).toEqual({ name, has: true });
  }

  // Row one holds the id on the left and the total on the right; the buyer and the shop
  // share row two; the method and the wait share row three; the action is the footer,
  // across both columns. Four rows, and every one of them is inside the card.
  const placed = (cell: Element) =>
    classes(cell).filter((name) => name.startsWith(`${NARROW}:col-`) || name.startsWith(`${NARROW}:row-`));
  expect(placed(cells[0])).toEqual([`${NARROW}:col-start-1`, `${NARROW}:row-start-1`]); // order
  expect(placed(cells[3])).toEqual([`${NARROW}:col-start-2`, `${NARROW}:row-start-1`]); // total
  expect(placed(cells[1])).toEqual([`${NARROW}:col-start-1`, `${NARROW}:row-start-2`]); // buyer
  expect(placed(cells[2])).toEqual([`${NARROW}:col-start-2`, `${NARROW}:row-start-2`]); // shop
  expect(placed(cells[4])).toEqual([`${NARROW}:col-start-1`, `${NARROW}:row-start-3`]); // method
  expect(placed(cells[5])).toEqual([`${NARROW}:col-start-2`, `${NARROW}:row-start-3`]); // wait
  expect(placed(cells[6])).toEqual([`${NARROW}:col-span-2`, `${NARROW}:row-start-4`]); // action
});

it("releases the pin and its floor, which exist for a scroller that is no longer there", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);
  const { cells } = await drawn();

  const action = classes(cells[6]);
  // The wide shape keeps all three, so this is a release and not a removal: the floor and
  // the cap hold the column at 18rem at every width above the breakpoint, and the cap is what
  // stops it taking the room the buyer and shop columns need for the row's identity.
  expect(action).toEqual(expect.arrayContaining(["sticky", "right-0", "min-w-[18rem]", "max-w-[18rem]"]));
  expect(action).toEqual(expect.arrayContaining([`${NARROW}:static`, `${NARROW}:min-w-0`]));
  // A sticky cell in a card that does not scroll pins to nothing and drags a rule and an
  // opaque background across the card's own edge.
  expect(action).toEqual(expect.arrayContaining([`${NARROW}:border-l-0`, `${NARROW}:bg-transparent`]));
  // The sentences under the action are capped at 18rem for the 288px column. In a 617px
  // card that cap is the sliver this whole row is about, so it goes with the column.
  const capped = Array.from(cells[6].querySelectorAll("[class*='max-w-[18rem]']"));
  expect(capped.length).toBeGreaterThan(0);
  for (const el of capped) {
    expect({ text: el.textContent?.slice(0, 24), releases: classes(el).includes(`${NARROW}:max-w-none`) })
      .toEqual({ text: el.textContent?.slice(0, 24), releases: true });
  }
});

it("draws the row once: one table, one action per row, and no second copy of the queue", async () => {
  respondWith([row({ id: "ord_01HZX9CLEAN1" }), row({ id: "ord_01HZX9EXPIRY", reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON })]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => expect(document.querySelectorAll("tbody tr")).toHaveLength(2));
  // A `hidden` card list beside a `hidden` table is the shape this avoids: in a browser the
  // hidden copy is out of the accessibility tree, but it is still a second control per row
  // in the document, and the two copies can disagree the moment either one keeps state.
  expect(document.querySelectorAll("table")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Complete order" })).toHaveLength(1);
  expect(document.querySelectorAll("[data-testid^='work-item-card-']")).toHaveLength(0);
});

it("says a row's own reason in the action cell, where the column is wide enough", async () => {
  respondWith([row({ reconciliationReason: "Buyer asked us to hold the units." })]);
  render(<ReconciliationQueuePage />);
  const { cells } = await drawn();

  // In the Order cell it was a sentence in a 113px column: the 320px cap did nothing and the
  // text wrapped one or two words a line, on the row where someone records what the payment
  // did. The action cell is the only place on the row wide enough for it, and it is where the
  // completion-refused, lost-claim and expiry sentences already say their version of it.
  const reason = screen.getByText("Buyer asked us to hold the units.");
  expect(cells[6].contains(reason)).toBe(true);
  expect(cells[0].textContent ?? "").not.toContain("hold the units");
});
