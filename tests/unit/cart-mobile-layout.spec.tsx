// The cart below 640px.
//
// The UI reviewer measured it at 390: the five-column table squeezed Product and
// Price until the title overlapped the price, and Quantity and Subtotal were
// pushed off the screen with no scroll hint, so the line totals a buyer is meant
// to add up were the ones they could not see. Below 640px each line is a card
// now; the table stays above it. This renders the page and checks both are there
// with the same numbers, so deleting one of them fails here rather than on a
// phone.
jest.mock("apps/user-ui/src/store", () => ({
  useStore: () => ({
    getAuthenticatedCart: () => [
      {
        id: "p1",
        variantKey: "color=Red|size=M",
        title: "Handwoven cotton kaftan with a long embroidered trim",
        quantity: 2,
        sale_price: 450,
        regular_price: 500,
        price: 450,
        stock: 5,
        images: [{ url: IMG }],
        selectedOptions: { color: "Red", size: "M" },
      },
      {
        id: "p2",
        variantKey: "",
        title: "Ceramic coffee cup",
        quantity: 1,
        sale_price: 120,
        regular_price: 120,
        price: 120,
        stock: 9,
        images: [{ url: IMG }],
      },
    ],
    removeFromCart: () => {},
    updateCartItemQuantity: () => {},
    isLoadingCart: false,
    loadCartFromBackend: async () => {},
    cartOwnerId: "u1",
  }),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: { id: "u1" }, isLoading: false }) }));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], isLoading: false }) }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, push: () => {} }) }));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt, width: props.width, height: props.height, className: props.className }) }));
jest.mock("react-hot-toast", () => ({ __esModule: true, default: { error: () => {}, success: () => {} }, toast: { error: () => {}, success: () => {} } }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: async () => ({ data: {} }), put: async () => ({ data: {} }), post: async () => ({ data: {} }) } }));
jest.mock("apps/user-ui/src/app/(routes)/cart/InterestedInCard", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({ __esModule: true, default: () => null }));

const IMG =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='90' height='90'><rect width='90' height='90' fill='%23d1d5db'/><circle cx='45' cy='38' r='16' fill='%239ca3af'/></svg>";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CartPage from "../../apps/user-ui/src/app/(routes)/cart/page";

const render = () => renderToStaticMarkup(React.createElement(CartPage));

// Tailwind resolves a display utility against the breakpoint that prefixes it.
// Reading the classes out of the markup and resolving them here keeps the test
// on what the browser will actually show at a width, instead of on the string
// the markup happens to carry: moving the table from sm to md has to move the
// card list with it, and this fails if only one of them moves.
const BREAKPOINTS: Record<string, number> = { sm: 640, md: 768, lg: 1024, xl: 1280 };

const displayAt = (classes: string, width: number) => {
  const rules = classes
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const [head, utility] = token.includes(":") ? token.split(":") : ["", token];
      const min = head ? BREAKPOINTS[head] : 0;
      return { min, utility, known: head === "" || min !== undefined };
    })
    .filter((rule) => rule.known && (rule.min === 0 || width >= rule.min))
    .sort((a, b) => a.min - b.min);

  let display = "block";
  for (const rule of rules) {
    if (rule.utility === "hidden") display = "none";
    else if (rule.utility === "table") display = "table";
    else if (rule.utility === "block") display = "block";
    else if (rule.utility === "flex") display = "flex";
    else if (rule.utility === "grid") display = "grid";
  }
  return display;
};

const classesOf = (html: string, tag: string) => {
  const found = html.match(new RegExp(`<${tag} class="([^"]*)"`));
  if (!found) throw new Error(`no <${tag}> in the cart markup`);
  return found[1];
};

it("shows the table only where it fits, and the cards everywhere else", () => {
  const html = render();
  const table = classesOf(html, "table");
  const cards = classesOf(html, "ul");

  // 390 and 640: the cards. 768 and 1366: the table. One at a time, always.
  expect(displayAt(table, 390)).toBe("none");
  expect(displayAt(cards, 390)).toBe("block");
  expect(displayAt(table, 640)).toBe("none");
  expect(displayAt(cards, 640)).toBe("block");
  expect(displayAt(table, 768)).toBe("table");
  expect(displayAt(cards, 768)).toBe("none");
  expect(displayAt(table, 1366)).toBe("table");
  expect(displayAt(cards, 1366)).toBe("none");

  for (const width of [390, 640, 768, 1366]) {
    expect(displayAt(table, width) === "none" || displayAt(cards, width) === "none").toBe(true);
  }
});

it("never shows the table where the product title has no room to read", () => {
  // The table's own widths: the remove column (w-11), the three number columns
  // (8rem, 8.5rem, 8.25rem), the product cell's px-4, and the 72px image plus
  // the gap beside it. What is left of the page is the title's text width.
  const FIXED_COLUMNS = 44 + 128 + 136 + 132;
  const PAGE_PADDING = 32; // px-4 on the max-w-[1240px] container
  const PRODUCT_CELL = 32; // px-4 on the product cell
  const IMAGE_AND_GAP = 72 + 12;
  const titleWidth = (width: number) =>
    Math.min(width, 1240) - PAGE_PADDING - FIXED_COLUMNS - PRODUCT_CELL - IMAGE_AND_GAP;

  const table = classesOf(render(), "table");

  // 640 is the width the table used to appear at: about 50px of text (52 by this
  // arithmetic, 50 measured in the browser against a 606px container), ten
  // lines, a 293px row. It must not show there.
  expect(titleWidth(640)).toBeLessThan(60);
  for (const width of [390, 640, 767]) {
    expect(displayAt(table, width)).toBe("none");
  }
  // Wherever it does show, the title gets a readable line width.
  for (const width of [768, 1024, 1240, 1366]) {
    expect(displayAt(table, width)).toBe("table");
    expect(titleWidth(width)).toBeGreaterThanOrEqual(150);
  }
});

it("shows the same unit price and line total in both layouts", () => {
  const html = render();

  // Each line appears in both layouts, so each number appears twice per place
  // it is shown: 2 x 450 is 900 on the line, 450 a unit; the 120 line has the
  // same figure as its unit price and its line total.
  expect(html.match(/900\.00 EGP/g) || []).toHaveLength(2);
  expect(html.match(/450\.00 EGP/g) || []).toHaveLength(2);
  expect(html.match(/120\.00 EGP/g) || []).toHaveLength(4);
  // The regular price is not what the buyer is charged, so it is not shown.
  expect(html).not.toContain("500.00 EGP");
});

it("gives each card the line total in words, not only the number", () => {
  const html = render();

  expect((html.match(/Line total/g) || []).length).toBe(2);
  expect((html.match(/each/g) || []).length).toBe(2);
  // The quantity control and its stock line exist on both layouts.
  expect((html.match(/Increase quantity/g) || []).length).toBe(4);
  expect((html.match(/in stock/g) || []).length).toBe(4);
});
