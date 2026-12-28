/**
 * @jest-environment jsdom
 */
// The seller navigation on a phone.
//
// At 390 the aside took 280 of the 390 pixels and left the content column about 110, on every
// one of the fifteen pages the sidebar links to. The drawer is the whole fix; what this pins is
// that it behaves like a drawer rather than like a panel that happens to be off screen: it
// opens and closes from a control that says which state it is in, Escape closes it, the focus
// stays inside while it is open and goes back to the control when it closes, and following a
// link closes it.
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

let mockPathname = "/dashboard";

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SellerNavDrawer } from "../../apps/seller-ui/src/shared/components/sidebar/SellerNavDrawer";

// A matchMedia the test can move. jsdom's always answers false and never fires, so a component
// that listens for the breakpoint cannot be exercised without one - and the crossing is the whole
// point of the cases below.
let wideViewport = false;
const mediaListeners: Array<(event: { matches: boolean }) => void> = [];

const media = (query: string) => ({
  matches: wideViewport,
  media: query,
  onchange: null,
  addEventListener: (_: string, cb: (event: { matches: boolean }) => void) => mediaListeners.push(cb),
  removeEventListener: (_: string, cb: (event: { matches: boolean }) => void) => {
    const at = mediaListeners.indexOf(cb);
    if (at >= 0) mediaListeners.splice(at, 1);
  },
  addListener: (cb: (event: { matches: boolean }) => void) => mediaListeners.push(cb),
  removeListener: (cb: (event: { matches: boolean }) => void) => {
    const at = mediaListeners.indexOf(cb);
    if (at >= 0) mediaListeners.splice(at, 1);
  },
  dispatchEvent: () => false,
});

const crossTo = (next: boolean) => {
  wideViewport = next;
  act(() => {
    for (const cb of [...mediaListeners]) cb({ matches: next });
  });
};

beforeEach(() => {
  wideViewport = false;
  mediaListeners.length = 0;
  (window as any).matchMedia = media;
});

const panel = () => document.getElementById("seller-nav")!;

const drawer = () =>
  render(
    <SellerNavDrawer>
      <a href="/dashboard">Dashboard</a>
      <a href="/dashboard/orders">Orders</a>
      <button type="button">Logout</button>
    </SellerNavDrawer>,
  );

afterEach(cleanup);

describe("the seller navigation drawer", () => {
  it("starts closed, and says so", () => {
    drawer();
    const toggle = screen.getByRole("button", { name: /open navigation/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(String(document.getElementById("seller-nav")!.className).split(/\s+/)).toContain("-translate-x-full");
  });

  it("opens from the toggle and takes the focus with it", () => {
    drawer();
    const toggle = screen.getByRole("button", { name: /open navigation/i });
    fireEvent.click(toggle);

    const panel = document.getElementById("seller-nav")!;
    expect(String(panel.className).split(/\s+/)).toContain("translate-x-0");
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("closes on Escape and gives the focus back to the control", () => {
    drawer();
    const toggle = screen.getByRole("button", { name: /open navigation/i });
    fireEvent.click(toggle);

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(String(document.getElementById("seller-nav")!.className).split(/\s+/)).toContain("-translate-x-full");
    expect(document.activeElement).toBe(toggle);
  });

  it("closes when a link is followed, because the page changed", () => {
    const tree = () => (
      <SellerNavDrawer>
        <a href="/dashboard">Dashboard</a>
        <a href="/dashboard/orders">Orders</a>
        <button type="button">Logout</button>
      </SellerNavDrawer>
    );
    const { rerender } = render(tree());
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(String(document.getElementById("seller-nav")!.className).split(/\s+/)).toContain("translate-x-0");

    // Following a link is a pathname change; the drawer does not stay over the page it opened.
    mockPathname = "/dashboard/orders";
    rerender(tree());

    expect(String(document.getElementById("seller-nav")!.className).split(/\s+/)).toContain("-translate-x-full");
  });

  it("keeps Tab inside the drawer while it is open", () => {
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));

    const panel = document.getElementById("seller-nav")!;
    const items = Array.from(panel.querySelectorAll<HTMLElement>("a[href], button"));
    const last = items[items.length - 1];
    last.focus();

    act(() => {
      fireEvent.keyDown(document, { key: "Tab" });
    });

    expect(document.activeElement).toBe(items[0]);
  });

  it("wraps backwards from the first control to the last", () => {
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));

    const items = Array.from(panel().querySelectorAll<HTMLElement>("a[href], button"));
    items[0].focus();

    act(() => {
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    });

    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("keeps Shift+Tab inside when the panel itself holds focus", () => {
    // The panel carries `tabIndex={-1}` and is the open effect's fallback, so it can be the active
    // element while it is in no focusable set. It used to match neither branch, and Shift+Tab then
    // left the open drawer: the trap held forwards and not backwards.
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));

    const items = Array.from(panel().querySelectorAll<HTMLElement>("a[href], button"));
    panel().focus();
    expect(document.activeElement).toBe(panel());

    act(() => {
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    });

    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("sends Tab from the panel itself to the first control", () => {
    // The other direction from the same state, which is what `SearchFiltersModal` does for its sheet:
    // one ring shape in the app rather than a second variant of it.
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));

    const items = Array.from(panel().querySelectorAll<HTMLElement>("a[href], button"));
    panel().focus();

    act(() => {
      fireEvent.keyDown(document, { key: "Tab" });
    });

    expect(document.activeElement).toBe(items[0]);
  });
  // Closed below the breakpoint the panel is off screen but still in the document. Without
  // inert it is fifteen tab stops and a whole menu of announcements before the page.
  it("keeps the closed panel out of the tab order and out of the accessibility tree", () => {
    drawer();

    expect(panel().hasAttribute("inert")).toBe(true);
    expect(panel().getAttribute("aria-hidden")).toBe("true");
  });

  it("gives the panel back above the breakpoint, where it is the visible sidebar", () => {
    wideViewport = true;
    drawer();

    expect(panel().hasAttribute("inert")).toBe(false);
    expect(panel().getAttribute("aria-hidden")).toBeNull();
    // The class that keeps the static sidebar on screen at desktop. The reviewer removed it and
    // every case stayed green, which is what this line is for.
    expect(String(panel().className).split(/\s+/)).toContain("md:translate-x-0");
  });

  // Rotating a phone with the menu open used to leave the panel a modal over a desktop layout,
  // with the toggle that closes it hidden from that width up and the trap still on.
  it("closes when the viewport crosses to desktop with the menu open", () => {
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(panel().getAttribute("role")).toBe("dialog");
    expect(document.body.style.overflow).toBe("hidden");

    crossTo(true);

    const toggle = screen.getByRole("button", { name: /open navigation/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel().getAttribute("role")).toBeNull();
    expect(panel().getAttribute("aria-modal")).toBeNull();
    expect(panel().hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
  });

  it("locks the page behind the drawer while it is open, and unlocks it after", () => {
    drawer();
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.body.style.overflow).toBe("");
  });
});
