/**
 * @jest-environment jsdom
 */
// A slider row whose image host this app cannot render used to take the page down: next/image
// throws at render for a host that is not in images.remotePatterns, and the slider list is
// fetched inside the component that draws it. The admin form accepts any URL, so such a row can
// already be saved. These cases pin the containment, not the rule: `next/image` is doubled here
// to throw on a host outside a small allowlist, which stands in for the check Next's runtime
// makes - the rule itself is Next's and is not re-tested here.
import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";

const ALLOWED = ["ik.imagekit.io"];
// How many times the double refused a host, so the refetch case can say the throw settles
// rather than repeating.
let throws = 0;

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ src, alt, onError }: any) => {
    let host = "";
    try {
      host = new URL(String(src)).hostname;
    } catch {
      host = "";
    }
    if (host && !ALLOWED.includes(host)) {
      throws += 1;
      throw new Error(`Invalid src prop (${src}) on \`next/image\`, hostname "${host}" is not configured`);
    }
    React.useEffect(() => {
      // A host that passes the check can still fail to load; one URL here does.
      if (String(src).includes("broken")) onError?.();
    }, [src, onError]);
    return React.createElement("img", { src: String(src), alt: String(alt) });
  },
}));

jest.mock("react-slick", () => ({
  __esModule: true,
  default: ({ children }: any) => React.createElement("div", { "data-slider": "1" }, children),
}));
jest.mock("lucide-react", () => ({ ArrowLeft: () => null, ArrowRight: () => null }));
jest.mock("slick-carousel/slick/slick.css", () => ({}));
jest.mock("slick-carousel/slick/slick-theme.css", () => ({}));
jest.mock("next/link", () => ({ __esModule: true, default: (p: any) => React.createElement("a", p, p.children) }));

Object.defineProperty(window, "matchMedia", {
  writable: true,
  configurable: true,
  value: (q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    dispatchEvent: jest.fn(),
  }),
});

import HomeSlider from "../../apps/user-ui/src/shared/components/homepage/HomeSlider";

const serve = (rows: any[]) => {
  (global as any).fetch = jest.fn().mockResolvedValue({ json: async () => ({ success: true, data: rows }) });
};

const row = (id: string, title: string, imageUrl: string) => ({ id, title, imageUrl, position: 1 });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("drops the slide whose image host is not allowed and keeps the rest", async () => {
  serve([
    row("s1", "Good banner", "https://ik.imagekit.io/shop/good.jpg"),
    row("s2", "Broken banner", "https://evil.example.com/bad.jpg"),
    row("s3", "Another good banner", "https://ik.imagekit.io/shop/another.jpg"),
  ]);
  const { container } = render(React.createElement(HomeSlider, { products: [] }));

  await waitFor(() => expect(container.textContent).toContain("Good banner"));
  await waitFor(() => expect(container.textContent).not.toContain("Broken banner"));
  // The slider is still there, and the slides on either side of the bad one are.
  expect(container.textContent).toContain("Another good banner");
  expect(container.querySelector('[data-slider="1"]')).toBeTruthy();
});

it("drops a slide whose image fails to load, and keeps the rest", async () => {
  serve([
    row("s1", "Good banner", "https://ik.imagekit.io/shop/good.jpg"),
    row("s2", "Broken banner", "https://ik.imagekit.io/shop/broken.jpg"),
  ]);
  const { container } = render(React.createElement(HomeSlider, { products: [] }));

  await waitFor(() => expect(container.textContent).toContain("Good banner"));
  await waitFor(() => expect(container.textContent).not.toContain("Broken banner"));
  expect(container.querySelector('[data-slider="1"]')).toBeTruthy();
});

it("keeps a marked slide out on a re-render, and settles to the same bounded count on a remount", async () => {
  serve([
    row("s1", "Good banner", "https://ik.imagekit.io/shop/good.jpg"),
    row("s2", "Broken banner", "https://evil.example.com/bad.jpg"),
  ]);
  throws = 0;
  const view = render(React.createElement(HomeSlider, { products: [] }));
  await waitFor(() => expect(view.container.textContent).toContain("Good banner"));
  await waitFor(() => expect(view.container.textContent).not.toContain("Broken banner"));
  const afterFirstPass = throws;
  expect(afterFirstPass).toBeGreaterThan(0);

  // The list lives in this component's own state, so a re-render is the closest thing to the
  // refetch the component could ever do. The mark is kept, and the slide is filtered before it
  // can render again - so a second pass throws nothing.
  view.rerender(React.createElement(HomeSlider, { products: [] }));
  await waitFor(() => expect(view.container.textContent).toContain("Good banner"));
  expect(view.container.textContent).not.toContain("Broken banner");
  expect(throws).toBe(afterFirstPass);

  // A remount starts with no marks, so the slide throws again, is caught again and is dropped
  // again - the same bounded count, not a growing one.
  view.unmount();
  throws = 0;
  const second = render(React.createElement(HomeSlider, { products: [] }));
  await waitFor(() => expect(second.container.textContent).toContain("Good banner"));
  await waitFor(() => expect(second.container.textContent).not.toContain("Broken banner"));
  // Measured: React re-renders the subtree once after a boundary catches, so one mount throws
  // twice for the same slide and then settles. What matters is that the count does not grow - a
  // fresh mount throws the same number the first one did, and a re-render adds none.
  expect(throws).toBe(afterFirstPass);
});

it("falls back to the products when every row is unrenderable", async () => {
  serve([
    row("s1", "Broken banner one", "https://evil.example.com/one.jpg"),
    row("s2", "Broken banner two", "https://evil.example.com/two.jpg"),
  ]);
  const products = [
    {
      _id: "p1",
      title: "Handmade lamp",
      short_description: "A lamp",
      category: "lighting",
      slug: "handmade-lamp",
      Shop: { name: "Bilbeis Home Supplies", avatar: { url: "/assets/HomeSlider/profile.webp" } },
    },
  ];
  const { container } = render(React.createElement(HomeSlider, { products }));

  // Nothing renderable left, so the slider shows what it shows when it has no admin rows at
  // all - which is the state a shop with two broken slides actually lands in.
  await waitFor(() => expect(container.textContent).toContain("Handmade lamp"));
  expect(container.textContent).not.toContain("Broken banner");
  expect(container.querySelector('[data-slider="1"]')).toBeTruthy();
});
