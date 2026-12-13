/**
 * @jest-environment jsdom
 */
// The chart draws two series, and this case holds the chart and its caption together.
//
// The cut exists because one series was doing one thing while the caption described another.
// Pinning the caption alone proves the caption: at this tree, renaming both series "Revenue"
// leaves every case green, and deleting the money series from the array leaves every case
// green while the caption still reads "Money moved, by day, net of recorded chargeback
// losses: 0.00 EGP". That is the same defect one layer down - a statement about a series
// nothing asserts exists.
//
// So this case reads what the chart is actually given: two series, each named for its basis,
// the sales one carrying the order-date points and the money one the ledger's.
const captured: { props: any } = { props: null };

jest.mock("@nivo/line", () => ({
  __esModule: true,
  ResponsiveLine: (props: any) => {
    captured.props = props;
    return null;
  },
}));

jest.mock("@nivo/core", () => ({ __esModule: true, ResponsiveLine: (props: any) => null }));

const sales = [{ id: "sales", color: "#1a73e8", data: [{ x: "Dec 01", y: 500 }] }];
const money = [{ id: "money", color: "#10b981", data: [{ x: "Dec 01", y: -100 }] }];

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useRevenueData: () => ({ data: sales, isLoading: false, error: null, refetch: () => undefined }),
  useMoneyData: () => ({ data: money, isLoading: false, error: null, refetch: () => undefined }),
  useSystemStats: () => ({ data: {}, isLoading: false, error: null, refetch: () => undefined }),
}));

import { render, cleanup } from "@testing-library/react";
import RevenueChart from "../../apps/seller-ui/src/shared/components/dashboard/RevenueChart";

beforeEach(() => {
  captured.props = null;
  cleanup();
});

it("hands the chart two series, each named for its basis", () => {
  render(<RevenueChart />);

  const series = captured.props?.data ?? [];
  expect(series.map((entry: any) => entry.id)).toEqual([
    "Sales, by order date",
    "Money moved, by day",
  ]);
});

it("puts the order-date points on the sales series and the ledger's on the money series", () => {
  // The names are not enough on their own: two series swapped would read the same in the
  // legend and plot the wrong basis under each label.
  render(<RevenueChart />);

  const byId = Object.fromEntries((captured.props?.data ?? []).map((entry: any) => [entry.id, entry.data]));
  expect(byId["Sales, by order date"]).toEqual([{ x: "Dec 01", y: 500 }]);
  expect(byId["Money moved, by day"]).toEqual([{ x: "Dec 01", y: -100 }]);
});

it("draws a legend whose two swatches are different colours", () => {
  // A legend with one colour on both swatches maps neither label to either line: the labels
  // are right and the picture still fails. The palette has to differ per series, and the
  // swatches read the same list the chart does.
  const { container } = render(<RevenueChart />);

  const text = container.textContent ?? "";
  expect(text).toContain("Sales, by order date");
  expect(text).toContain("Money moved, by day");

  const swatches = Array.from(container.querySelectorAll<HTMLElement>("span[aria-hidden='true']"));
  expect(swatches).toHaveLength(2);
  const colours = swatches.map((element) => element.style.backgroundColor);
  expect(colours[0]).toBeTruthy();
  expect(colours[0]).not.toBe(colours[1]);
  // And the chart is given the same two colours, in series order, so a swatch cannot point at
  // a line drawn in another colour. The DOM normalises a hex to rgb() and the prop carries the
  // series' own value, so the comparison is made on the values rather than on the notation.
  expect(captured.props?.colors).toEqual(["#1a73e8", "#10b981"]);
  expect(colours).toEqual(["rgb(26, 115, 232)", "rgb(16, 185, 129)"]);
});

it("includes the money series' negative range in the domain", () => {
  // The money line goes below zero on a chargeback, and a scale pinned at zero puts that day
  // outside the plot: the line leaves the area, the fill bleeds past the axis, and the one day
  // the two bases separate is the day the chart cannot show.
  render(<RevenueChart />);

  expect(captured.props?.yScale?.min).toBeLessThan(0);
  expect(captured.props?.yScale?.max).toBeGreaterThan(0);
});


it("draws no area fill under either line", () => {
  // A fill means volume under one line; with two it means that twice, and the two translucent
  // areas overlap into a third colour that belongs to neither series and dominates the card.
  // The case is here because the fill was the single-series default and would come back with a
  // tidy-up of the chart config.
  render(<RevenueChart />);

  expect(captured.props?.enableArea).toBe(false);
});
