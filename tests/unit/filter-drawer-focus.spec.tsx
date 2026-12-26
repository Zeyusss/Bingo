/**
 * @jest-environment jsdom
 */
// The filter drawer, driven the way a keyboard reader drives it.
//
// The panel renders BEFORE the toolbar button that opens it (`products/page.tsx`: the sidebar at
// :508, the Filters button at :542), so a forward Tab from that button never enters the panel - it
// walks the results behind the dimmed backdrop. A keyboard run measured exactly that: Enter on
// Filters opened the drawer, and the next eighteen stops were pagination, product links and
// "Add to cart", none of them a filter control. Escape closed it and left focus where the walk had
// got to, because nothing in the panel moved focus in on open or gave it back on close.
//
// These cases press the button, then read `document.activeElement` - the element a reader's next
// keystroke reaches - rather than any attribute of the panel. Each one fails on the component as it
// stood: with no focus move, `activeElement` stays on the Filters button while the panel is open,
// and lands on `body` after either close path.
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

// The price slider is react-range, which measures layout jsdom does not do; the drawer's focus
// behaviour does not depend on it.
jest.mock("react-range", () => ({ Range: () => null }));

import FilterSidebar from "../../apps/user-ui/src/shared/components/filters/FilterSidebar";

const noop = () => undefined;

const props = {
  productSearch: "",
  setProductSearch: noop,
  tempPriceRange: [0, 100],
  setTempPriceRange: noop,
  priceRange: [0, 100],
  setPriceRange: noop,
  priceCeiling: 100,
  setPage: noop,
  categorySearch: "",
  setCategorySearch: noop,
  filteredCategories: ["Yarn"],
  selectedCategories: [],
  toggleCategory: noop,
  isLoading: false,
  colorSearch: "",
  setColorSearch: noop,
  filteredColors: [] as { name: string; code: string; count: number }[],
  selectedColors: [],
  toggleColor: noop,
  sizes: ["M"],
  selectedSizes: [],
  toggleSize: noop,
  selectedStatus: [],
  toggleStatus: noop,
};

// The page's own shape: one button that opens the drawer, the drawer beside it. The button comes
// after the drawer in the document, as it does on `/products`.
const Harness = ({ colors = props.filteredColors }: { colors?: typeof props.filteredColors }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  return (
    <div>
      <FilterSidebar {...props} filteredColors={colors} isOpen={isOpen} onClose={() => setIsOpen(false)} />
      <button onClick={() => setIsOpen(true)}>Filters</button>
    </div>
  );
};

const openDrawer = () => {
  const opener = screen.getByText("Filters").closest("button") as HTMLButtonElement;
  opener.focus();
  fireEvent.click(opener);
  return opener;
};

afterEach(cleanup);

it("moves focus into the panel when the drawer opens", () => {
  render(<Harness />);
  openDrawer();

  // The drawer is open, and the next keystroke reaches a control inside it rather than the page
  // behind the backdrop.
  const close = screen.getByLabelText("Close filters");
  expect(document.activeElement).toBe(close);
});

it("gives focus back to the button that opened it when Escape closes the drawer", () => {
  render(<Harness />);
  const opener = openDrawer();
  // The precondition that makes the restore meaningful: focus is inside the panel, so it has
  // somewhere to come back FROM. On the component as it stood this line is the one that reds,
  // because the drawer never took focus in, and a "restore" would have been trivially true.
  const close = screen.getByLabelText("Close filters");
  expect(document.activeElement).toBe(close);

  fireEvent.keyDown(document, { key: "Escape" });

  expect(screen.queryByLabelText("Close filters")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("gives focus back to the button that opened it when the Close control closes the drawer", () => {
  render(<Harness />);
  const opener = openDrawer();
  const close = screen.getByLabelText("Close filters");
  expect(document.activeElement).toBe(close);

  fireEvent.click(close);

  expect(screen.queryByLabelText("Close filters")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

// The colour section, on the same drawer: `products.colors` is a column the schema defaults to `[]`
// and no product-creating screen writes, so on a shop built through the seller UI the section
// offered a filter over nothing and read "0 colors available".
it("does not offer a colour filter when there is no colour to filter", () => {
  render(<Harness colors={[]} />);
  openDrawer();

  expect(screen.queryByText(/colors? available/)).toBeNull();
  expect(screen.queryByPlaceholderText("Find a Color")).toBeNull();
  // The sections beside it are untouched: this hides one empty list, not the drawer's content.
  expect(screen.getByText("Yarn")).toBeTruthy();
});

it("draws the colour filter when there are colours, and counts them", () => {
  render(<Harness colors={[{ name: "Lavender", code: "#c8b6e2", count: 3 }]} />);
  openDrawer();

  expect(screen.getByText("1 color available")).toBeTruthy();
  expect(screen.getByText("Lavender")).toBeTruthy();
});

it("announces the panel as a dialog with a name, so a reader is told a layer opened", () => {
  render(<Harness />);
  openDrawer();

  // Moving focus is half of it: a panel that is a stray list of controls in the accessibility tree
  // tells a screen reader neither that a layer opened nor what it is. The name is the visible label
  // the panel already carries, so the two cannot disagree.
  const dialog = screen.getByRole("dialog", { name: "Filters" });

  expect(dialog.contains(document.activeElement)).toBe(true);
  // Not `aria-modal`, on purpose. The attribute says content outside the dialog is unavailable,
  // and nothing here traps Tab, so the page behind stays reachable. Pinning it would hold a
  // promise the component does not keep; asserting its absence is what keeps the next person
  // from adding it back as an improvement.
  expect(dialog.getAttribute("aria-modal")).toBeNull();
});
