/**
 * @jest-environment jsdom
 */
// The filter sheet was a run of plain divs: no dialog role, no aria-modal, no focus movement, no
// Escape handler and no focus trap. A screen reader got no announcement, a keyboard user stayed on
// the page behind the sheet and could tab out into it - the UI reviewer measured the 14th Tab landing
// on the page's menu button behind an opaque sheet, with no visible focus ring to say so - and Escape
// did nothing at all.
//
// Two halves, and this header names both, because a header that only states the first reads as "the
// trap is out of this test's scope", and the trap was out of the code.
//
// Held here: the role and the aria-modal, focus landing in the sheet on open, focus coming back to the
// control that opened it, Escape calling close exactly once, the topmost arbitration, the four
// hidden-dialog signals, the detached-opener guard, the rung, and the trap's own edges - Tab from the
// last stop wrapping to the first, Shift+Tab from the first wrapping to the last, and the first Tab
// off the panel itself going in rather than out.
//
// Not held here, and a browser measurement: that a keyboard user cannot leave the sheet. jsdom
// implements focus() but not Tab traversal or hit-testing, so the movement between the edges is the
// browser's and what this file holds is the edges the handler is responsible for. The reviewer's walk
// at 390x844 covers the composition; the reason it takes a person rather than a spec is that the
// focus ring lands behind an opaque panel, so a frame of focus inside the sheet and a frame of focus
// on the page behind it render identically.
//
// That walk has now been made at 4cfb65956, at 390x844 and again at 1280x900, with the facets this
// file's fixture renders: thirteen stops, the same list at both widths - Close filters, Sort By, the
// sort option, Category, the category group (one stop however many options it holds), Price Range,
// Min Price, Max Price, the range, Tags, In Stock Only, Clear All, Apply Filters - and then round
// from the top, with Shift+Tab from the panel landing on Apply Filters.
//
// What that does not cover: a section opened before the walk. Tags starts collapsed, so its options
// enter the order only once someone opens it, and the count moves with the facets and with which
// sections are open. It is a measurement of that head with those facets; re-run it at another head,
// or with a different facet set, rather than trusting the number there.
import { formatEgp } from "../../packages/utils/currency";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(() =>
      Promise.resolve({
        data: {
          filters: {
            categories: [],
            brands: [],
            priceRange: { min: 0, max: 1000, average: 50 },
            tags: [],
            // One option, so the sheet renders the thirteen tab stops the reviewer walked. The tab
            // order below is the DOM's, which is also a browser's: a section's toggle comes before
            // the options it opens.
            sortOptions: [{ value: "relevance", label: "Most Relevant" }],
          },
        },
      }),
    ),
    post: jest.fn(),
  },
}));

import SearchFiltersModal from "../../apps/user-ui/src/shared/components/search/SearchFiltersModal";

const filters = {
  categories: "",
  brand: "",
  minPrice: "",
  maxPrice: "",
  tags: [] as string[],
  inStock: true,
  sortBy: "relevance",
};

const sheet = (over: Record<string, unknown> = {}) => (
  <SearchFiltersModal
    isOpen
    onClose={jest.fn()}
    filters={filters}
    onFiltersChange={jest.fn()}
    onApplyFilters={jest.fn()}
    activeCount={0}
    {...over}
  />
);

afterEach(() => {
  // A case that appends an element and fails before removing it would leave it for the next case -
  // which is how a failing topmost-arbitration case took the rung case down with it.
  document.querySelectorAll("[data-probe]").forEach((el) => el.remove());
  cleanup();
});

it("announces itself as a modal dialog, named by its own heading", () => {
  render(sheet());
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  const heading = screen.getByRole("heading", { name: "Filters" });
  expect(dialog.getAttribute("aria-labelledby")).toBe(heading.id);
});

it("moves focus into the sheet when it opens", () => {
  render(sheet());
  const dialog = screen.getByRole("dialog");
  expect(document.activeElement).toBe(dialog);
});

it("gives focus back to the control that opened it when it closes", () => {
  const opener = document.createElement("button");
  opener.textContent = "Filters";
  document.body.appendChild(opener);
  opener.focus();
  expect(document.activeElement).toBe(opener);

  const { rerender } = render(sheet());
  expect(document.activeElement).not.toBe(opener);

  rerender(sheet({ isOpen: false }));
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it("closes on Escape, once", () => {
  const onClose = jest.fn();
  render(sheet({ onClose }));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("does not answer Escape when a modal is open above it", () => {
  // The stacked state, which is the row's original report: each layer listened on document and one
  // Escape dismissed both. The sheet answers only when it is the topmost dialog on screen.
  const onClose = jest.fn();
  render(sheet({ onClose }));
  const modal = document.createElement("div");
  modal.setAttribute("data-probe", "modal");
  modal.setAttribute("role", "dialog");
  document.body.appendChild(modal);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();

  modal.remove();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

// The four signals isShown reads, one case each: a case that only ever hid a dialog with display:none
// held one arm and left the other three free to be deleted with the suite green. What this file still
// cannot reach is a layer hidden by class, because el.style reads inline style and jsdom applies no
// stylesheet - that limit is stated at isShown rather than tested around.
const hideAbove: [string, (el: HTMLElement) => void][] = [
  ["display:none", (el) => (el.style.display = "none")],
  ["the hidden attribute", (el) => (el.hidden = true)],
  ["aria-hidden", (el) => el.setAttribute("aria-hidden", "true")],
  ["visibility:hidden", (el) => (el.style.visibility = "hidden")],
];

it.each(hideAbove)("still answers Escape when a dialog above it is mounted but hidden by %s", (_signal, hide) => {
  // A dialog that stays in the DOM and is hidden must not make the sheet deaf: this is the state a
  // kept-mounted modal would leave behind, and the role query alone cannot tell it from an open one.
  const onClose = jest.fn();
  render(sheet({ onClose }));
  const hiddenModal = document.createElement("div");
  hiddenModal.setAttribute("data-probe", "hidden-modal");
  hiddenModal.setAttribute("role", "dialog");
  hide(hiddenModal);
  document.body.appendChild(hiddenModal);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("does not try to focus an opener that has left the document", () => {
  // jsdom's focus() on a detached node is a silent no-op, so asserting where focus landed cannot
  // fail. Spying on focus() asks the question that matters - was it attempted at all - and that one
  // does fail when the isConnected guard goes: the spy sees a call on a node that is no longer in
  // the document, which is the case the Filters control can genuinely reach when applying a filter
  // re-renders the toolbar out from under the sheet.
  const opener = document.createElement("button");
  document.body.appendChild(opener);
  opener.focus();

  const spy = jest.spyOn(HTMLElement.prototype, "focus");
  const { rerender } = render(sheet());
  expect(document.activeElement).not.toBe(opener);

  opener.remove();
  spy.mockClear();
  rerender(sheet({ isOpen: false }));

  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});

// The trap, against the sheet the reviewer drove. What a DOM can answer is the edges: the thirteen
// stops in order, Tab from the last wrapping to the first, Shift+Tab from the first wrapping to the
// last, and the first Tab off the panel itself going in rather than out. A browser's own Tab moves
// focus between those edges, which is the half no spec here claims.
const nameOf = (el: HTMLElement): string => {
  const wrapping = el.closest("label");
  if (wrapping) return (wrapping.textContent || "").trim();
  if (el.tagName === "BUTTON") return (el.textContent || "").trim();
  const prev = el.previousElementSibling;
  if (prev && prev.tagName === "LABEL") return (prev.textContent || "").trim();
  return el.getAttribute("placeholder") || el.getAttribute("type") || "";
};

const controls = (panel: HTMLElement) =>
  Array.from(panel.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")).filter(
    (el) => el.tabIndex !== -1 && !el.hasAttribute("disabled"),
  );

// The sheet with its filter data in place, which is the state a buyer opens and the reviewer drove.
const openPopulated = async () => {
  render(sheet());
  await screen.findByRole("radio", { name: "Most Relevant" });
  return screen.getByRole("dialog");
};

it("has the thirteen tab stops the reviewer walked, in order", async () => {
  const panel = await openPopulated();
  const stops = controls(panel).map(nameOf);
  // The first stop is the close control, which carries no accessible name today: its own defect, on
  // its own row, and not fixed here. Naming it "" keeps the count and the order honest without
  // pinning the gap as intended behaviour.
  expect(stops).toEqual([
    "",
    "Sort By",
    "Most Relevant",
    "Category",
    "All Categories",
    "Price Range",
    "Min Price",
    "Max Price",
    "range",
    "Tags",
    "In Stock Only",
    "Clear All",
    "Apply Filters",
  ]);
});

it("wraps from the last stop back to the first", async () => {
  // The 14th Tab in the reviewer's walk: from Apply Filters it put focus on BODY, and the 15th on the
  // page's menu button behind the sheet.
  const panel = await openPopulated();
  const items = controls(panel);
  const last = items[items.length - 1];
  expect(nameOf(last)).toBe("Apply Filters");
  last.focus();

  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(items[0]);
});

it("wraps back from the first stop to the last", async () => {
  // Shift+Tab from the first control put focus on the page's "Add to comparison" button.
  const panel = await openPopulated();
  const items = controls(panel);
  const first = items[0];
  first.focus();

  fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(items[items.length - 1]);
});

it("leaves a Tab in the middle of the sheet alone", async () => {
  // This one does not red when the trap is removed - it is here for the opposite mistake, a trap that
  // hijacks every Tab instead of only the two edges. It reds when the handler moves focus on a Tab it
  // should have left to the browser.
  const panel = await openPopulated();
  const items = controls(panel);
  const middle = items[Math.floor(items.length / 2)];
  middle.focus();

  fireEvent.keyDown(middle, { key: "Tab" });
  expect(document.activeElement).toBe(middle);
});

it("takes the first Tab off the panel itself into the sheet", async () => {
  // Opening leaves focus on the panel, which carries tabIndex={-1} and is in no focusable set, so
  // without this arm Shift+Tab from there goes to the page behind the sheet - the reviewer's walk put
  // it on "Add to comparison".
  const panel = await openPopulated();
  expect(document.activeElement).toBe(panel);
  const items = controls(panel);

  fireEvent.keyDown(panel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(items[items.length - 1]);
});

it("skips a control that has become disabled", async () => {
  // No control in the sheet is disabled today, so the state is set on a real one. A disabled control
  // is not focusable, so a set that keeps it makes the wrap target a call that does nothing and the
  // next Tab leaves the sheet - the usual way a hand-rolled trap fails.
  const panel = await openPopulated();
  const all = Array.from(panel.querySelectorAll<HTMLElement>("button"));
  all[all.length - 1].setAttribute("disabled", "");
  const items = controls(panel);
  const secondToLast = items[items.length - 1];
  expect(nameOf(secondToLast)).toBe("Clear All");
  secondToLast.focus();

  fireEvent.keyDown(secondToLast, { key: "Tab" });
  expect(document.activeElement).toBe(items[0]);
});

it("reads the focusable set at the keypress, not when the sheet opened", async () => {
  // The sheet's contents change while it is open - sections expand, the filter lists arrive - so a set
  // captured on open is stale. A control inserted in front of the rest stands in for that: with the
  // set read at the keypress it is the first stop, and a cached one still names the old first.
  const panel = await openPopulated();
  const inserted = document.createElement("button");
  inserted.textContent = "Arrived after open";
  inserted.setAttribute("data-probe", "late-control");
  panel.insertBefore(inserted, panel.firstChild);

  const items = controls(panel);
  expect(items[0]).toBe(inserted);
  const last = items[items.length - 1];
  last.focus();

  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(inserted);
});

// The scroll lock, the close control's name, and the price labels' association: three visible
// consequences of the same file, each one a thing a person notices rather than a claim about code.
describe("the page behind the sheet, and the controls a screen reader reads", () => {
  it("locks the page behind it while it is open, and puts the page back on close", () => {
    const { rerender } = render(sheet());
    expect(document.body.style.overflow).toBe("hidden");
    rerender(sheet({ isOpen: false }));
    expect(document.body.style.overflow).toBe("");
  });

  it("restores a lock the page already had rather than clearing it", () => {
    // The sheet is not the only thing that can lock the page, and clearing the property on close
    // would unlock a page something else still wants held.
    document.body.style.overflow = "auto";
    const { rerender } = render(sheet());
    expect(document.body.style.overflow).toBe("hidden");
    rerender(sheet({ isOpen: false }));
    expect(document.body.style.overflow).toBe("auto");
    document.body.style.overflow = "";
  });

  it("names its close control, which is an icon with no text of its own", () => {
    render(sheet());
    expect(screen.getByRole("button", { name: "Close filters" })).toBeTruthy();
  });

  it("associates the price labels with the inputs they describe", async () => {
    // Against the sheet with its data in place: the price section renders only when the filters
    // request has answered, and a label nobody can reach is not the thing under test.
    await openPopulated();
    expect(screen.getByRole("spinbutton", { name: "Min Price" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Max Price" })).toBeTruthy();
  });
});

it("sits on the drawer rung, below the modal it can open", () => {
  render(sheet());
  const scrim = screen.getByRole("dialog").parentElement as HTMLElement;
  // 50 is LAYER.drawer and 60 is LAYER.modal: the sheet is a drawer and it opens a modal, so the
  // modal has to paint above it. Sitting at LAYER.modal put the two on one rung and the modal, which
  // was hardcoded at z-20, painted underneath the sheet.
  expect(scrim.style.zIndex).toBe("50");
});

it("names the price slider after the value it sets, not after the section it sits in", async () => {
  // The reviewer's a11y tree read the slider as slider "1000" with no name at both widths, after
  // #1987 fixed the close control and the Min/Max spinbuttons. A control that announces a number and
  // nothing else tells a screen reader user neither what it sets nor that it is a price.
  //
  // Named after the Max Price label rather than the section's heading: the slider moves `maxPrice`,
  // while the heading names a range that holds min and max - and that heading sits inside the
  // section's toggle button, so it is already that button's name. Borrowing it gave one button and
  // one slider the same computed name, which is a worse announcement than the bare number was.
  //
  // Asserted as the computed name, because that is the fact a screen reader meets: it reds on a
  // dangling reference, and it reds when the label is reworded, which is intended - the words are
  // part of what the control says.
  render(sheet());
  // The range arrives with the facets, so the slider exists one read after the render.
  const slider = await screen.findByRole("slider", { name: "Max Price" });
  expect(slider.getAttribute("aria-labelledby")).toBe("search-filters-max-price-label");
  // The section keeps its own name: no slider borrows it.
  expect(screen.queryAllByRole("slider", { name: "Price Range" })).toHaveLength(0);
  expect(screen.getAllByRole("button", { name: "Price Range" })).toHaveLength(1);
});

it("announces the price slider's value as a price, and re-announces it when the value changes", async () => {
  // The slider had a name from the case above and still announced a bare number: a screen reader
  // said "1000", which is a quantity, not a price. aria-valuetext carries the currency.
  //
  // Two drives, far apart, because one drive cannot tell a computed value from a constant: the
  // second asserts a different string, so a hardcoded aria-valuetext - or one captured at first
  // render - reds here rather than passing twice.
  const { rerender } = render(sheet());
  const atDefault = await screen.findByRole("slider", { name: "Max Price" });
  // The sheet opens at the top of the range when nothing has been chosen. Read into a string here,
  // not compared off the node later: React reuses the same DOM element across the re-render, so a
  // node reference taken before it reports the new attribute afterwards and the comparison would be
  // the new string against itself.
  const defaultText = atDefault.getAttribute("aria-valuetext");
  expect(defaultText).toBe(formatEgp(1000));

  rerender(sheet({ filters: { ...filters, maxPrice: "250" } }));
  const chosenText = screen.getByRole("slider", { name: "Max Price" }).getAttribute("aria-valuetext");
  expect(chosenText).toBe(formatEgp(250));
  expect(chosenText).not.toBe(defaultText);
});
