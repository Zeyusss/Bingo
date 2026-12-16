/**
 * @jest-environment jsdom
 */
// The filter sheet was a run of plain divs: no dialog role, no aria-modal, no focus movement and no
// Escape handler. A screen reader got no announcement, a keyboard user stayed on the page behind the
// sheet and could tab out into it - the reviewer measured tab 54 landing on a card's Quick View, so
// Enter opened the product modal on top of the sheet - and Escape did nothing at all.
//
// What jsdom can hold is the contract: the role and the aria-modal, focus landing in the sheet when it
// opens, focus coming back to the control that opened it, and Escape calling close exactly once. What
// it cannot hold is the trap itself - jsdom implements focus() but not Tab traversal or hit-testing -
// so a keyboard user being unable to tab out is a browser measurement, not this file's claim.
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: { filters: {} } })), post: jest.fn() },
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

it("sits on the drawer rung, below the modal it can open", () => {
  render(sheet());
  const scrim = screen.getByRole("dialog").parentElement as HTMLElement;
  // 50 is LAYER.drawer and 60 is LAYER.modal: the sheet is a drawer and it opens a modal, so the
  // modal has to paint above it. Sitting at LAYER.modal put the two on one rung and the modal, which
  // was hardcoded at z-20, painted underneath the sheet.
  expect(scrim.style.zIndex).toBe("50");
});
