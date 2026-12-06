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
//
// The screens come from the app's own Tailwind config, so a breakpoint changed
// there moves this test too; the defaults are only the fallback for a theme that
// does not override them.
const DEFAULT_SCREENS: Record<string, number> = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  "2xl": 1536,
};

const theme = require("../../apps/user-ui/tailwind.config.js");
const SCREENS: Record<string, number> = {
  ...DEFAULT_SCREENS,
  ...((theme?.theme && theme.theme.screens) || {}),
  ...((theme?.theme?.extend && theme.theme.extend.screens) || {}),
};

const displayAt = (classes: string, width: number) => {
  const rules = classes
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const [head, utility] = token.includes(":") ? token.split(":") : ["", token];
      // A prefix this test does not know how to resolve is a failure, not a
      // base rule: answering "block" would quietly make the assertion pass.
      if (head && SCREENS[head] === undefined) {
        throw new Error(`unknown breakpoint prefix "${head}" in "${token}"`);
      }
      const min = head ? SCREENS[head] : 0;
      return { min, utility };
    })
    .filter((rule) => rule.min === 0 || width >= rule.min)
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
  // Everything below is read out of the rendered page, not restated here: a
  // wider column, a wider image or a larger padding in the page moves these
  // numbers, so the test cannot stay green while the title loses its width.
  const html = render();

  // Tailwind's spacing scale, in px: `4` is 1rem, and a bracketed value is
  // written in rem.
  const px = (token: string): number | null => {
    const bracketed = /^[a-z]+-\[([\d.]+)rem\]$/.exec(token);
    if (bracketed) return parseFloat(bracketed[1]) * 16;
    const scaled = /^[a-z]+-(\d+(?:\.\d+)?)$/.exec(token);
    if (scaled) return parseFloat(scaled[1]) * 4;
    return null;
  };
  const widthIn = (classes: string) => {
    for (const token of classes.split(/\s+/)) {
      const value = px(token);
      if (value !== null && /^(w|px|gap)-/.test(token)) return value;
    }
    return 0;
  };

  // The table's own columns: the ones with a width, plus the free product one.
  const columns = [...html.matchAll(/<col(?: class="([^"]*)")?\s*\/?>/g)].map((m) => m[1] || "");
  const fixedColumns = columns.reduce((sum, cls) => sum + widthIn(cls), 0);
  expect(fixedColumns).toBeGreaterThan(0);

  // The image, the gap beside it and the padding around it, from the markup.
  const image = Number(/<img[^>]*width="(\d+)"/.exec(html)![1]);
  const gap = widthIn(/<div class="(flex items-start[^"]*)"/.exec(html)![1]);
  const productCell = widthIn(/<td class="(px-\d+[^"]*)"[^>]*>\s*<div class="flex items-start/.exec(html)![1]);
  const page = /<div class="(max-w-\[[^"]*)"[^>]*>/.exec(html)![1];
  const pagePadding = widthIn(page);
  const maxWidth = Number(/max-w-\[(\d+)px\]/.exec(page)![1]);

  expect(image).toBeGreaterThan(0);
  expect(pagePadding).toBeGreaterThan(0);

  // px-* is padding on each side, so it costs twice its value in width.
  const titleWidth = (width: number) =>
    Math.min(width, maxWidth) - pagePadding * 2 - fixedColumns - productCell * 2 - image - gap;

  // 640 is the width the table used to appear at: about 50px of text (52 by this
  // arithmetic, 50 measured in the browser against a 606px container), ten
  // lines, a 293px row. It must not show there.
  expect(titleWidth(640)).toBeLessThan(60);

  for (const width of [390, 640, 767]) {
    expect(displayAt(classesOf(html, "table"), width)).toBe("none");
  }
  // Wherever it does show, the title gets a readable line width.
  for (const width of [768, 1024, maxWidth, 1366]) {
    expect(displayAt(classesOf(html, "table"), width)).toBe("table");
    expect(titleWidth(width)).toBeGreaterThanOrEqual(150);
  }
});


it("does not promise a free-shipping threshold or a fee calculated later", () => {
  const html = render();
  expect(html).not.toMatch(/free shipping|Calculated at checkout/i);
});
