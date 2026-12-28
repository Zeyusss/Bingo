/**
 * @jest-environment jsdom
 */
// The drawer is the phone's default tab and its category list was the only hand-typed copy of the
// vocabulary left in the app: eleven labels, of which "Accessories" and "Woodwork" were neither a
// slug nor a canonical label. `resolveCategoryValues` passes anything it cannot resolve through
// unchanged and the filter is an exact match on the stored label, so those two taps asked the
// catalogue for a category no product has and got an empty page. "Clothing" and "Clothing &
// Fashion" were one destination under two names, sitting adjacent.
//
// The list is slugs now and the labels are read from CATEGORY_OPTIONS, so the copy is gone. These
// cases are the guard on the next category rather than on today's nine: a slug that is not
// canonical, a label that is not the canonical one, or two entries that land on the same
// destination all fail here instead of shipping as a dead tap.
const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
}));

import { render, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  CATEGORY_OPTIONS,
  resolveCategoryValues,
} from "@packages/libs/validation/categories";
import SidebarMobile, { CATEGORY_SLUGS, PHONE_DRAWER_EXCLUSIONS } from "../../apps/user-ui/src/shared/widgets/SidebarMobile";

const CANONICAL_LABELS = new Set(CATEGORY_OPTIONS.map((option) => option.label));

// The drawer names its two lists, so the entries are found by the list they belong to and their
// role. They used to be found by the rule under each one, which is a styling change away from
// matching nothing - and matching nothing made every case below pass over an empty array.
const renderCategories = () => {
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  return within(screen.getByRole("list", { name: "Categories" })).getAllByRole("listitem");
};

beforeEach(() => {
  push.mockClear();
});

it("says which of the two lists is showing", () => {
  // Both tabs are drawn the same way apart from a rule under the active one, which is nothing to a
  // reader. Pressed says which list is on screen; the rule stays as the picture of the same fact.
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  const categories = screen.getByRole("button", { name: "Categories" });
  const menu = screen.getByRole("button", { name: "Menu" });
  // The two are one choice, not two independent switches: the group is what makes the auto-unpress
  // of the other button part of the model a reader hears.
  const group = screen.getByRole("group", { name: "Drawer sections" });
  expect(group.contains(categories)).toBe(true);
  expect(group.contains(menu)).toBe(true);
  expect(categories.getAttribute("aria-pressed")).toBe("true");
  expect(menu.getAttribute("aria-pressed")).toBe("false");

  fireEvent.click(menu);
  expect(categories.getAttribute("aria-pressed")).toBe("false");
  expect(menu.getAttribute("aria-pressed")).toBe("true");
});

it("names every entry by a canonical slug", () => {
  const slugs = new Set(CATEGORY_OPTIONS.map((option) => option.value));

  for (const slug of CATEGORY_SLUGS) {
    expect(slugs.has(slug)).toBe(true);
  }
});

it("resolves every entry to the label the filter matches", () => {
  // The whole defect in one assertion: a tap has to arrive at a value the catalogue stores. A
  // string the resolver cannot place comes back unchanged, which is what made the two dead taps
  // look fine in the code.
  for (const slug of CATEGORY_SLUGS) {
    const resolved = resolveCategoryValues(slug);
    const option = CATEGORY_OPTIONS.find((entry) => entry.value === slug);

    expect(resolved).toEqual([option!.label]);
    expect(CANONICAL_LABELS.has(resolved[0])).toBe(true);
  }
});

it("shows each entry's own canonical label, in order, with no two landing on the same one", () => {
  const items = renderCategories();
  const labels = items.map((node) => node.textContent?.trim() ?? "");

  // The correspondence, not a consequence of it: a row showing another row's label - or any
  // canonical label belonging to no slug here - has to red this. Checking only that every shown
  // label is canonical leaves a row free to say the wrong category while its click sends the
  // right slug, which is the failure this cut exists to prevent with the arrow reversed.
  const expected = CATEGORY_SLUGS.map(
    (slug) => CATEGORY_OPTIONS.find((option) => option.value === slug)!.label,
  );

  expect(items).toHaveLength(CATEGORY_SLUGS.length);
  expect(labels).toEqual(expected);
  for (const label of labels) {
    expect(CANONICAL_LABELS.has(label)).toBe(true);
  }
  // One destination per entry: the duplicate pair was two rows that filtered the same products.
  expect(new Set(labels).size).toBe(labels.length);
});

it("puts focus in the drawer on open and keeps Tab inside it", async () => {
  // The other half of the row: the drawer had no focus trap, so Tab walked out of an open drawer to
  // the page behind it. Focus goes to the first control when it opens, and Tab from the last control
  // wraps to the first rather than leaving the panel.
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  const panel = screen.getByTestId("mobile-drawer-panel");
  const first = panel.querySelector("input");
  // The focus lands one frame after the panel is shown, not in the commit that shows it: focusing
  // an element that was hidden a moment ago is refused by a real browser, and that is exactly the
  // half the keyboard walk found missing. jsdom has no layout, so this case can only see the frame
  // it waits for - see the body.
  await waitFor(() => expect(document.activeElement).toBe(first));

  const buttons = within(panel).getAllByRole("button");
  const last = buttons[buttons.length - 1];
  last.focus();
  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(first);
});

it("wraps backwards from the first stop to the last", async () => {
  // The other direction. Only the forward wrap had a case, and the trap was one-way in the state
  // below, so nothing here went red.
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  const panel = screen.getByTestId("mobile-drawer-panel");
  const first = panel.querySelector("input") as HTMLElement;
  await waitFor(() => expect(document.activeElement).toBe(first));

  const buttons = within(panel).getAllByRole("button");
  const last = buttons[buttons.length - 1];
  first.focus();
  fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(last);
});

it("keeps Shift+Tab inside when the panel itself holds focus", async () => {
  // The panel is focusable (`tabIndex={-1}`) and is the open effect's fallback, so it can be the
  // active element. It is not in `focusableInPanel()`, so `active === first` was false there and
  // Shift+Tab left the drawer: a backwards walk out of an open drawer from its own panel.
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  const panel = screen.getByTestId("mobile-drawer-panel") as HTMLElement;
  await waitFor(() => expect(document.activeElement).toBe(panel.querySelector("input")));

  panel.focus();
  expect(document.activeElement).toBe(panel);

  const buttons = within(panel).getAllByRole("button");
  fireEvent.keyDown(panel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(buttons[buttons.length - 1]);
});

it("keeps Tab on the panel when it holds no focusable control", () => {
  // The state the handler used to return on. There is nothing to wrap to, so the panel is the only
  // stop and Tab has to stay on it rather than walk out of an open drawer.
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  const panel = screen.getByTestId("mobile-drawer-panel") as HTMLElement;
  // Emptied on purpose: the drawer always renders controls, so the only way to reach this state
  // from a case is to take them out. What is being pinned is the handler's behaviour when the ring
  // is empty, not that a user can empty it.
  panel.querySelectorAll("a[href], button, input").forEach((node) => node.remove());
  panel.focus();

  // `fireEvent` returns false when the handler called `preventDefault`, and that is the assertion
  // that matters here: jsdom does not move focus on Tab by itself, so reading `activeElement` alone
  // would pass whether or not the handler claimed the key. Claiming it is what stops a browser
  // walking out of an open drawer, and the handler used to return without claiming anything.
  expect(fireEvent.keyDown(panel, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(panel);

  expect(fireEvent.keyDown(panel, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(panel);
});

it("sends the slug, so the URL does not depend on the label being understood", () => {
  const items = renderCategories();

  // The row is a button now, not an `li` with an onClick: the `li` carried no role, no tab stop and
  // no key handler, so a keyboard user could not reach a category at all. The case clicks what a
  // reader clicks.
  fireEvent.click(within(items[0]).getByRole("button"));

  expect(push).toHaveBeenCalledWith(
    `/products?categories=${encodeURIComponent(CATEGORY_SLUGS[0])}`,
  );
});

// The subset is editorial, and an editorial choice has to be a decision rather than an omission: a
// canonical category is either in the drawer or out by name with a reason. Both directions are held,
// because either one alone leaves a gap a reader cannot see - unaccounted lets a new category vanish
// from the phone silently, and an unheld exclusion list lets a stale line sit there for a category
// that no longer exists.
it("leaves no canonical category unaccounted for, so the next one is added or excluded by name", () => {
  const accounted = new Set<string>([...CATEGORY_SLUGS, ...Object.keys(PHONE_DRAWER_EXCLUSIONS)]);
  const unaccounted = CATEGORY_OPTIONS.map((option) => option.value).filter((value) => !accounted.has(value));
  expect(unaccounted).toEqual([]);
});

it("refuses an exclusion for a category the vocabulary does not have", () => {
  const known = new Set(CATEGORY_OPTIONS.map((option) => option.value));
  const stale = Object.keys(PHONE_DRAWER_EXCLUSIONS).filter((slug) => !known.has(slug));
  expect(stale).toEqual([]);
});

it("carries a reason on every exclusion, and puts no category in both lists", () => {
  for (const [slug, why] of Object.entries(PHONE_DRAWER_EXCLUSIONS)) {
    // A bare slug is not a decision; the reason is what makes the omission chosen rather than lost.
    expect({ slug, hasReason: typeof why === "string" && why.trim().length > 10 }).toEqual({ slug, hasReason: true });
  }
  expect(CATEGORY_SLUGS.filter((slug) => slug in PHONE_DRAWER_EXCLUSIONS)).toEqual([]);
});
