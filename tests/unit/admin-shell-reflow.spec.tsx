/**
 * @jest-environment jsdom
 */
// The admin dashboard at 390.
//
// The frame that found it: the aside kept its 280px, the content column was pushed off the
// viewport, the "Refunds to settle" heading was cut mid-word and the rows never appeared. The
// seller dashboard had the same shell and the same defect, and the drawer is the fix there; the
// admin shell now uses that same drawer rather than an aside that is always in the flow.
//
// What this pins is the mechanism a jsdom render can see: the panel leaves the flow below the
// breakpoint, the page reserves the strip the toggle sits in, and the column stays shrinkable.
// The pixels are in the frame on the PR - jsdom has no layout to measure.
jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard/refunds" }));
// The navigation itself is fifteen links and four hooks of its own; the drawer does not read it,
// and rendering it would make this a test of the sidebar rather than of the frame.
jest.mock("apps/admin-ui/src/app/shared/components/sidebar", () => ({
  __esModule: true,
  default: () => <nav>Dashboard</nav>,
}));

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import AdminShell from "../../apps/admin-ui/src/app/shared/components/AdminShell";

// jsdom has no matchMedia, and the drawer reads it to know which side of 768 it is on. A phone is
// the width this row is about, so it answers false.
beforeEach(() => {
  (window as any).matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
});

afterEach(cleanup);

const panel = () => document.getElementById("admin-nav")!;
const renderShell = () =>
  render(
    <AdminShell>
      <h1>Refunds to settle</h1>
    </AdminShell>,
  );

describe("the admin dashboard shell on a phone", () => {
  it("takes the navigation out of the flow, so the page gets the whole viewport", () => {
    renderShell();

    // `fixed` below the breakpoint and `md:static` above it: without the pair the aside is 280px
    // of a 390px viewport and the content column is what is left.
    expect(String(panel().className).split(/\s+/)).toContain("fixed");
    expect(String(panel().className).split(/\s+/)).toContain("md:static");
    expect(String(panel().className).split(/\s+/)).toContain("-translate-x-full");
  });

  it("leaves one control that says which state the drawer is in", () => {
    renderShell();

    const toggle = screen.getByRole("button", { name: /open navigation/i });
    expect(toggle.getAttribute("aria-controls")).toBe("admin-nav");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The control is the strip, hidden from md up where the panel is the visible sidebar.
    expect(String(toggle.parentElement!.className).split(/\s+/)).toContain("md:hidden");
  });

  it("reserves the strip's height above the page, so it does not sit on the first heading", () => {
    renderShell();

    const spacer = document.querySelector('main div[aria-hidden="true"]') as HTMLElement | null;
    expect(spacer).not.toBeNull();
    expect(String(spacer!.className).split(/\s+/)).toContain("h-12");
    expect(String(spacer!.className).split(/\s+/)).toContain("md:hidden");
    // And the page's own first line comes after it.
    expect(spacer!.nextElementSibling!.tagName).toBe("H1");
  });

  it("keeps the column shrinkable and names the scrollport the drawer locks", () => {
    renderShell();

    const main = document.querySelector("main")!;
    // A flex child defaults to min-width: auto, so without this the column grows to the widest
    // table inside it and the document scrolls sideways.
    expect(String(main.className).split(/\s+/)).toContain("min-w-0");
    expect(main.querySelector("[data-scroll-container]")).not.toBeNull();
  });

  it("opens as a dialog over the page, from the same control", () => {
    renderShell();

    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));

    expect(String(panel().className).split(/\s+/)).toContain("translate-x-0");
    expect(panel().getAttribute("role")).toBe("dialog");
    expect(panel().getAttribute("aria-modal")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
  });
});
