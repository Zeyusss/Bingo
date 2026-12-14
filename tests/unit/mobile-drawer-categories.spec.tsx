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

import { render, fireEvent } from "@testing-library/react";
import {
  CATEGORY_OPTIONS,
  resolveCategoryValues,
} from "@packages/libs/validation/categories";
import SidebarMobile, { CATEGORY_SLUGS } from "../../apps/user-ui/src/shared/widgets/SidebarMobile";

const CANONICAL_LABELS = new Set(CATEGORY_OPTIONS.map((option) => option.label));

const renderCategories = () => {
  const { container } = render(<SidebarMobile isOpen onClose={jest.fn()} />);
  return Array.from(container.querySelectorAll("li")).filter((node) =>
    String(node.className).includes("border-b"),
  );
};

beforeEach(() => {
  push.mockClear();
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

it("sends the slug, so the URL does not depend on the label being understood", () => {
  const items = renderCategories();

  fireEvent.click(items[0]);

  expect(push).toHaveBeenCalledWith(
    `/products?categories=${encodeURIComponent(CATEGORY_SLUGS[0])}`,
  );
});
