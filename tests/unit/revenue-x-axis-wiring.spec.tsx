/**
 * @jest-environment jsdom
 */
// The revenue chart's axis reads the card's width, not just the point count.
//
// revenue-x-axis-labels-fit.spec.ts pins the arithmetic; this pins the wiring, because a
// helper that is right and never fed the width changes nothing on a phone. The chart measures
// its own container with a ResizeObserver and hands the width to the step, so these cases
// render the component at a phone width and at a desktop width and read the tick values it
// gives nivo, then resize it the way a rotation does.
//
// Unmeasured is the old behaviour on purpose: a server render and a first paint before layout
// both have no width, and the chart must still draw the eight labels it always drew.
jest.mock("@nivo/line", () => {
  const React = require("react");
  return {
    ResponsiveLine: (props: any) => {
      (globalThis as any).__lineProps = props;
      return React.createElement("div", { "data-testid": "line" });
    },
  };
});

// Mutable, so a case can move the chart from the loading render to the loaded one. That
// transition is where the hook count used to change: the axis hooks sat below the early returns,
// so the loading render ran one hook and the loaded render ran four, and React refuses that with
// error #310 - the crash that took the seller dashboard and analytics pages down.
let mockRevenue: { data: any; isLoading: boolean; error: any } = {
  data: [
    {
      id: "revenue",
      data: Array.from({ length: 30 }, (_, index) => ({
        x: `${index + 1} Dec`,
        y: 1000 + index,
      })),
    },
  ],
  isLoading: false,
  error: null,
};

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useRevenueData: () => mockRevenue,
  // The chart draws two bases on two hooks; this case is about the axis and the hook order, so
  // the money series is present and empty rather than absent - a hook the component calls and the
  // mock does not provide is a crash, not a case.
  useMoneyData: () => ({ data: [], isLoading: false, error: null }),
}));

import { Component, type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

// A ResizeObserver that reports a width the test sets, and keeps its callback so a test can
// fire a second measurement the way a rotation or a window resize does.
const observers: Array<{ cb: (entries: any[]) => void; width: number }> = [];
let measuredWidth: number | undefined = 250;

class FakeResizeObserver {
  private entry: { cb: (entries: any[]) => void; width: number };
  constructor(cb: (entries: any[]) => void) {
    this.entry = { cb, width: measuredWidth! };
    observers.push(this.entry);
  }
  observe() {
    if (measuredWidth !== undefined) {
      this.entry.cb([{ contentRect: { width: measuredWidth } }]);
    }
  }
  disconnect() {}
  unobserve() {}
}

const originalResizeObserver = (globalThis as any).ResizeObserver;

const loadedRevenue = () => ({
  data: [
    {
      id: "revenue",
      data: Array.from({ length: 30 }, (_, index) => ({
        x: `${index + 1} Dec`,
        y: 1000 + index,
      })),
    },
  ],
  isLoading: false,
  error: null,
});

beforeEach(() => {
  observers.length = 0;
  measuredWidth = 250;
  mockRevenue = loadedRevenue();
  (globalThis as any).ResizeObserver = FakeResizeObserver;
  (globalThis as any).__lineProps = undefined;
});

afterEach(() => {
  cleanup();
  (globalThis as any).ResizeObserver = originalResizeObserver;
  delete (globalThis as any).__lineProps;
});

const tickLabels = (): string[] => (globalThis as any).__lineProps.axisBottom.tickValues;

describe("the revenue chart feeds its own width to the x axis", () => {
  it("draws three day labels on a phone-width card", () => {
    measuredWidth = 250;
    render(<RevenueChart />);

    expect(tickLabels()).toEqual(["1 Dec", "11 Dec", "21 Dec"]);
  });

  it("draws eight day labels on a desktop-width card", () => {
    measuredWidth = 800;
    render(<RevenueChart />);

    expect(tickLabels()).toHaveLength(8);
    expect(tickLabels()[1]).toBe("5 Dec");
  });

  // Rotating a phone, or dragging a window wider, re-measures. The labels have to follow the
  // new width, or the first measurement decides the axis for the rest of the session.
  it("re-reads the width when the card is resized", () => {
    measuredWidth = 800;
    render(<RevenueChart />);
    expect(tickLabels()).toHaveLength(8);

    act(() => {
      observers[observers.length - 1].cb([{ contentRect: { width: 250 } }]);
    });

    expect(tickLabels()).toHaveLength(3);
  });

  // No ResizeObserver at all - an older browser, a server render, a test that does not stub it.
  // The chart must render, and it must draw the eight labels the old step drew.
  it("keeps the old eight labels when nothing can be measured", () => {
    delete (globalThis as any).ResizeObserver;
    render(<RevenueChart />);

    expect(tickLabels()).toHaveLength(8);
  });
  // The crash, as the app sees it. With the hooks below the early returns the loading render runs
  // one hook and the render with data runs four, and React refuses a hook count that changes
  // (#310). This case mounts in the loading state and re-renders with data inside an error
  // boundary, then asserts the chart actually drew - not that the component survived, because
  // surviving is what it did wrong. Which assertion reds depends on the environment: in a browser
  // the failure throws #310, the boundary catches it and the seller gets "Something went wrong";
  // in this jsdom setup React 19 reports the same failure by logging rather than throwing, so the
  // boundary never catches and the chart does appear once React remounts the tree - there it is
  // the log assertion that fails. Same defect, and the case reds on the broken code either way.
  it("draws the chart after a loading render without the boundary catching anything", () => {
    class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override render() {
        return this.state.failed ? <div>boundary caught it</div> : this.props.children;
      }
    }
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});

    mockRevenue = { data: undefined, isLoading: true, error: null };
    const view = render(
      <Boundary>
        <RevenueChart />
      </Boundary>,
    );

    expect((globalThis as any).__lineProps).toBeUndefined();
    expect(document.body.textContent).not.toContain("Sales and money moved");

    mockRevenue = loadedRevenue();
    view.rerender(
      <Boundary>
        <RevenueChart />
      </Boundary>,
    );

    expect(document.body.textContent).not.toContain("boundary caught it");
    expect((globalThis as any).__lineProps).toBeDefined();
    expect((globalThis as any).__lineProps.axisBottom.tickValues).toHaveLength(3);
    expect(document.body.textContent).toContain("Sales and money moved");
    // The transition must be clean. In this jsdom setup React 19 reports the hook-order failure by
    // logging rather than throwing - the line it writes is an internal one, so the assertion is
    // "nothing was logged" rather than a match on that wording. In a browser the same failure
    // throws Minified React error #310 and the boundary above is what catches it; the verifier saw
    // exactly that on the running stack. Both are the same defect, and either one reds this case.
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([]);
  });
});

// The first paint, which none of the cases above can see.
//
// Every fake above delivers its width inside `observe()`, so the width is set in the same flush as
// the first render and the fallback is never on screen. A real ResizeObserver does not do that: it
// delivers its first entry asynchronously, after layout, which on the live stack left eight
// overlapping labels painted for 962ms. So this fake records the element and delivers nothing, and
// the box is stubbed instead - the path the chart takes before the browser paints.
//
// With the width measured in a passive effect the first values handed to nivo are the fallback
// eight; with it measured before paint they are the measured count. That difference is the case.
it("measures the card before the first paint, so the fallback is never painted", () => {
  class SilentResizeObserver {
    constructor(_cb: (entries: any[]) => void) {}
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as any).ResizeObserver = SilentResizeObserver;

  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    return { width: 250, height: 300, top: 0, left: 0, right: 250, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  try {
    render(<RevenueChart />);
    // Three at 250px - the measured count, on the first values the chart gives nivo.
    expect(tickLabels()).toEqual(["1 Dec", "11 Dec", "21 Dec"]);
  } finally {
    Element.prototype.getBoundingClientRect = originalRect;
  }
});
