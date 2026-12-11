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

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useRevenueData: () => ({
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
  }),
}));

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

beforeEach(() => {
  observers.length = 0;
  measuredWidth = 250;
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
});
