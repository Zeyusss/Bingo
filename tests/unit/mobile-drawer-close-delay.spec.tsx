/**
 * @jest-environment jsdom
 */
// The mobile drawer slides on the transform, and visibility has to flip AFTER the slide rather than
// with it. #2767 fixed that shape in two files - the shop filter panel and this drawer - and the case
// it added reads only `shop-filter-panel`, so the drawer's half of the same fix was held by nothing:
// removing its delay entirely left every spec that touches the drawer green.
//
// A transition is the one part of this that no assertion on the class list or on `aria-hidden` can
// see. The closed class and the closed delay are two different statements - one says the panel is
// off canvas, the other says it stays visible until it gets there - and only the second one is the
// fix. So this reads the drawer's own node and asserts the pair of delays, in both directions:
// delayed on close, immediate on open, because a fix that delayed both would start the slide on an
// invisible panel.
//
// The two directions do not carry the same property list, and that is deliberate: on the way out
// `visibility` is transitioned with the slide so the exit is seen, on the way in it is not
// transitioned at all. A zero delay is not the same thing as no transition - `visibility` is
// interpolated as a step, so a 300ms transition of it still computes `hidden` at its first frame,
// which is the frame the drawer used to start its entrance on, and the frame a focus call on the
// panel is refused in.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));

import { render, screen, cleanup } from "@testing-library/react";
import SidebarMobile from "../../apps/user-ui/src/shared/widgets/SidebarMobile";

// The drawer's own testid. The trap this row is made of is a case that reads a node the two
// components share: it would pass on both and leave the drawer unheld.
const panel = () => screen.getByTestId("mobile-drawer-panel");

afterEach(cleanup);

it("delays visibility on close and not on open, on the drawer's own panel", () => {
  render(<SidebarMobile isOpen={false} onClose={jest.fn()} />);

  // It is the drawer this case is looking at, not the shop filter panel.
  expect(screen.queryByTestId("shop-filter-panel")).toBeNull();

  const closed = panel().style;
  // Both properties, or the class change takes visibility with it and the slide runs unseen.
  expect(closed.transitionProperty).toBe("transform, visibility");
  expect(closed.transitionDuration).toBe("300ms");
  // The second value is visibility's: delayed by the slide's own duration on the way out.
  expect(closed.transitionDelay).toBe("0s, 300ms");

  cleanup();
  render(<SidebarMobile isOpen onClose={jest.fn()} />);

  const open = panel().style;
  // `visibility` is off the open list, not merely undelayed: see the header. What this holds is the
  // thing the delay was for - the panel is visible from the first frame of the entrance, not a
  // frame into it - and it holds it more strictly than a zero delay did.
  expect(open.transitionProperty).toBe("transform");
  // Immediate, because a drawer that waited 300ms to become visible would start its slide unseen.
  expect(open.transitionDelay).toBe("0s, 0s");
});

it("still leaves the tab order on the closed state, which the delay must not undo", () => {
  // The risk a delayed visibility introduces: a value that never flips back leaves the drawer
  // visible-but-off-canvas for good. The closed state is asserted beside the delay so a future edit
  // that swaps one for the other fails here.
  render(<SidebarMobile isOpen={false} onClose={jest.fn()} />);
  expect(String(panel().className).split(/\s+/)).toContain("invisible");
  expect(panel().getAttribute("aria-hidden")).toBe("true");

  cleanup();
  render(<SidebarMobile isOpen onClose={jest.fn()} />);
  expect(String(panel().className).split(/\s+/)).toContain("visible");
  expect(panel().getAttribute("aria-hidden")).toBe("false");
});
