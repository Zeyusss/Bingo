/**
 * @jest-environment jsdom
 */
// The phone drawer did not scroll, and #2838 is what made that matter: with 23 categories in a
// 280px panel at 390x844 the list ran to 983px down an 844px panel whose computed overflow was
// `visible`, so the last four entries - Glass Art, Homemade Food & Treats, Plants & Gardening,
// Digital Downloads - sat below the fold and were reachable by nothing. At 360x640 it was nine.
// A 600px wheel over the panel took window.scrollY from 0 to 600 and left every row where it was:
// the one gesture a person uses to reach the end of a list moved the page behind the drawer.
//
// Measured on the real app, both trees, same drive: base 19 of 23 rows reachable at 390x844 and 14
// of 23 at 360x640, panel scrollHeight 983 against clientHeight 844, body overflow `visible`,
// window.scrollY 0 to 600 on the wheel. With the fix: 23 of 23 at both, panel 844 against 844 with
// overflow `hidden`, the list 883 against 744 (540 at 360) with overflow `auto`, body overflow
// `hidden`, and window.scrollY 0 after the wheel while the list moved 139 (343 at 360).
//
// jsdom lays nothing out, so this case cannot repeat those numbers. What it can hold is the pair of
// properties that produce them, and the lock, which is behaviour rather than layout: one scroller
// that is allowed to overflow, a panel that is not, and a body that does not scroll while the
// drawer is open. The numbers above are the drive; these are the regression.
const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
}));

import { render, screen } from "@testing-library/react";
import SidebarMobile from "../../apps/user-ui/src/shared/widgets/SidebarMobile";
import { resetBodyScrollLocksForTests } from "@packages/utils/body-scroll-lock";

const panel = () => screen.getByTestId("mobile-drawer-panel");
const scroller = () => screen.getByTestId("mobile-drawer-scroll");

beforeEach(() => {
  document.body.style.overflow = "";
  resetBodyScrollLocksForTests();
  push.mockClear();
});

describe("the drawer's scroll container", () => {
  it("bounds the panel instead of letting the list run out of it", () => {
    render(<SidebarMobile isOpen onClose={jest.fn()} />);

    // A column of three bands at a fixed height. Without `overflow-hidden` the panel's computed
    // overflow is `visible` and the list's content is painted past its own box - which is the
    // state the four unreachable categories lived in.
    const classes = panel().className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["flex", "flex-col", "h-full", "overflow-hidden"]));
  });

  it("gives the list the one scroller, and the height it needs to overflow", () => {
    render(<SidebarMobile isOpen onClose={jest.fn()} />);

    const classes = scroller().className.split(/\s+/);
    // `flex-1` is the space the header and the tabs leave; `min-h-0` is what lets a flex child
    // shrink below its content, and without it this element keeps its content height and the panel
    // is the thing that overflows again.
    expect(classes).toEqual(expect.arrayContaining(["flex-1", "min-h-0", "overflow-y-auto"]));
  });

  it("keeps the header and the tabs out of the shrink", () => {
    render(<SidebarMobile isOpen onClose={jest.fn()} />);

    // Both are the drawer's chrome: a list tall enough to squeeze them would take the close control
    // off the screen, and the panel is a flex column now, so nothing but `shrink-0` stops it.
    const tabs = screen.getByRole("group", { name: "Drawer sections" });
    expect(tabs.className.split(/\s+/)).toContain("shrink-0");
    const header = scroller().previousElementSibling?.previousElementSibling as HTMLElement;
    expect(header.className.split(/\s+/)).toContain("shrink-0");
  });

  it("scrolls the same list whichever tab is showing", () => {
    render(<SidebarMobile isOpen onClose={jest.fn()} />);

    // One container for both lists rather than one per tab: a second scroller would have to repeat
    // the height arithmetic, and the two would drift the first time a band changed size.
    expect(scroller().querySelector('ul[aria-label="Categories"]')).not.toBeNull();
  });
});

describe("the page behind the drawer", () => {
  it("does not scroll while the drawer is open, and scrolls again when it closes", () => {
    const { rerender } = render(<SidebarMobile isOpen onClose={jest.fn()} />);

    // The lock the filter panels and the cart use: `hidden` on the body, and the value that was
    // there before it put back. The wheel moving the catalogue instead of the list is what this
    // prevents, and the two halves are one fix - a panel that scrolls over a page that also
    // scrolls is two scrollers.
    expect(document.body.style.overflow).toBe("hidden");

    rerender(<SidebarMobile isOpen={false} onClose={jest.fn()} />);
    expect(document.body.style.overflow).toBe("");
  });

  it("takes no lock while it is closed", () => {
    render(<SidebarMobile isOpen={false} onClose={jest.fn()} />);

    expect(document.body.style.overflow).toBe("");
  });

  it("gives the page back when it unmounts open", () => {
    // A drawer unmounted while open - a route change, a parent re-render - must not leave the
    // catalogue locked, which is a page that looks frozen rather than one that scrolls.
    const { unmount } = render(<SidebarMobile isOpen onClose={jest.fn()} />);
    expect(document.body.style.overflow).toBe("hidden");

    unmount();
    expect(document.body.style.overflow).toBe("");
  });
});
