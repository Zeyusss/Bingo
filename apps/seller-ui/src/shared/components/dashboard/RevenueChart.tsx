import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ResponsiveLine } from "@nivo/line";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "./ui/Card";
import { Skeleton } from "./ui/Skeleton";
import { useMoneyData, useRevenueData } from "../../../hooks/useDashboardData";
import { TrendingUp, Banknote } from "lucide-react";
import { formatEgp, formatEgpCompact } from "@packages/utils/currency";
import { formatDayShort } from "@packages/utils/date";
import { yAxisGeometry } from "./revenue-axis";
import { xTickStepFor } from "./revenue-x-axis";

// The label and the request read the same constant, so the card cannot name a
// window it did not fetch. It said "Last 6 months" over a 30-day series; the
// seller service only serves 7d, 30d and 90d (getShopRevenue), so there is no
// six-month answer to ask for.
const REVENUE_WINDOW_LABELS = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
} as const;

const REVENUE_PERIOD: keyof typeof REVENUE_WINDOW_LABELS = "30d";

/**
 * What the money half of the card is showing: the sentence the caption prints, the entries the
 * chart is given, and whether the card offers to ask again. One value, so the two surfaces cannot
 * disagree about whether the series exists.
 */
type MoneyDisplay = {
  sentence: string;
  entries: any[];
  /** What the card offers beside the caption: ask again after a failure, or refresh stale data. */
  action: null | "retry" | "refresh";
};

const RevenueChart: React.FC = () => {
  const { data, isLoading, error } = useRevenueData(REVENUE_PERIOD);
  // The second base, on its own query and its own series: sales are bucketed by the day the
  // order was placed, money by the day it moved. A single series could not be both, and the
  // defect this replaces was one series quietly doing the first while its caption described
  // the second.
  // The money query's own state, not only its data. The card printed a money total of
  // "0.00 EGP" whenever this request had failed or had not answered yet, because a missing
  // answer and a series of zeroes arrive here as the same value - and "no money moved" is a
  // statement about the shop, while "we could not ask" is a statement about the request.
  const {
    data: moneyData,
    isLoading: moneyLoading,
    error: moneyError,
    isPending: moneyPending,
    isStale: moneyStale,
    refetch: refetchMoney,
  } = useMoneyData(REVENUE_PERIOD);

  // Every hook this component owns is declared here, above the two early returns below - the
  // loading skeleton and the error card - and in a fixed order. It had none before the axis cut,
  // so returning early there was safe; the three hooks added for the axis sat below those returns,
  // so the first paint ran one hook and the render with data ran four, which React refuses with
  // error #310. There is no third return for an empty series: the no-data path falls through to
  // the chart at the bottom with an empty points array, so it runs the same hooks as the data path
  // and the count that changes is loading against everything after it. A hook below an early
  // return is the same bug whichever hook it is, so they all live together here.
  const [chartWidth, setChartWidth] = useState<number | undefined>(undefined);
  const chartRef = useRef<HTMLDivElement | null>(null);
  // Whether the chart itself is on screen. The first render is the loading skeleton, so the
  // element the observer needs does not exist yet, and with an empty dependency list the effect
  // would run once against nothing and never attach: the card would keep the fallback eight
  // labels for the whole session, which is the phone defect the axis cut fixed. Depending on this
  // boolean re-attaches the observer on the render that actually draws the chart.
  const chartRendered = Boolean(data?.[0]?.data?.length);
  // Measured BEFORE the browser paints, not after it. This was a passive effect, and a passive
  // effect runs after paint while a real ResizeObserver delivers its first entry asynchronously
  // after layout - so the render that first has data, and therefore the first paint of the chart,
  // was painted with no width and drew the fallback eight labels on top of each other. On the live
  // stack that state lasted 962ms, about 55 frames, at 390x844.
  //
  // The box is read synchronously here for that reason: by the time this returns the width is set
  // and React re-renders before the browser paints, so a client never shows the fallback. The
  // observer stays for later resizes, which arrive asynchronously and are meant to.
  //
  // Isomorphic rather than a plain `useLayoutEffect`: a server render has no layout to read and
  // React warns when a layout effect runs on the server. There the width stays undefined and the
  // fallback eight are drawn, which is the behaviour the wiring spec pins ("keeps the old eight
  // labels when nothing can be measured") - a server render has no pixels to overlap.
  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useIsomorphicLayoutEffect(() => {
    const element = chartRef.current;
    if (!element) return;
    const measured = element.getBoundingClientRect().width;
    if (Number.isFinite(measured) && measured > 0) setChartWidth(measured);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (typeof width === "number" && width > 0) setChartWidth(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [chartRendered]);

  if (isLoading) {
    return (
      <Card className="h-full">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="space-y-2">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-4 w-48" />
            </div>
            <Skeleton className="h-8 w-8 rounded" />
          </div>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-64 w-full" />
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="text-red-600">Revenue Chart</CardTitle>
          <CardDescription>Failed to load revenue data</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center h-64 text-gray-500">
            Unable to load chart data
          </div>
        </CardContent>
      </Card>
    );
  }

  const totalRevenue =
    data?.[0]?.data?.reduce(
      (sum: number, point: any) => sum + (point.y || 0),
      0
    ) || 0;
  // One local money-display state, read by the caption and the chart both. Two things follow from
  // that and both are the point of it: a line cannot be plotted that the caption calls
  // unavailable, and a caption cannot name a figure the chart was not given.
  //
  // The state is not "did the query settle". A settled query with no error can still carry no
  // payload, or something that is not a series, or points that are not the shape the service
  // sends - and every one of those used to reach the caption as a sum of zero, which is a
  // statement about the shop where the truth was a statement about the request.
  //
  // The points are checked strictly, as the producer sends them: `y` a number and not a value a
  // coercion would turn into zero, `x` a non-empty string.
  //
  // A paused first fetch is `isPending` and nothing in flight, so it reads as loading above rather
  // than as a missing answer; `fetchStatus` is not consulted, because a paused refetch on data that
  // is still current is not a reason to hide it.
  //
  // A stale answer is its own state, not a variant of a failure. An idle dashboard stops asking -
  // no interval, no refetch on focus - so the last answer can be hours old while nothing is wrong.
  // It is not shown: a figure that cannot be called current is the defect this card is being
  // fixed for, and labelling it would still put yesterday's money where today's goes. The caption
  // says the card is out of date and offers to ask again.
  //
  // Exactly one series is accepted, because that is what the producer sends. A second entry is
  // not something this card can total honestly: the caption names one figure and the chart would
  // draw two lines, so an answer of any other shape is no usable answer.
  const moneyPointsOf = (entry: any): any[] | null => {
    const points = entry?.data;
    if (!Array.isArray(points)) return null;
    const shaped = points.every(
      (point: any) =>
        point !== null &&
        typeof point === "object" &&
        typeof point.x === "string" &&
        point.x.length > 0 &&
        typeof point.y === "number" &&
        Number.isFinite(point.y),
    );
    return shaped ? points : null;
  };
  const moneyEntries = Array.isArray(moneyData) ? moneyData : [];
  // The endpoint names its arms: the sales series arrives with `id: "sales"` and the money one with
  // `id: "money"`. Checking only that there is one series would accept the sales shape - it has the
  // same points - and print and plot it as money, which is a real zero where the number is simply
  // the wrong series. The id is part of the answer, so it is checked before anything is named.
  const moneyPoints =
    moneyEntries.length === 1 && moneyEntries[0]?.id === "money" ? moneyPointsOf(moneyEntries[0]) : null;
  const moneyTotal = moneyPoints
    ? moneyPoints.reduce((sum: number, point: any) => sum + point.y, 0)
    : null;
  const moneyDisplay: MoneyDisplay = moneyError
    ? { sentence: "request failed", entries: [], action: "retry" }
    : moneyLoading || moneyPending === true
      ? { sentence: "loading", entries: [], action: null }
      : moneyTotal === null
        ? { sentence: "no usable answer", entries: [], action: "retry" }
        : moneyStale === true
          ? { sentence: "out of date", entries: [], action: "refresh" }
          : {
              // A successful answer with no points, or with points that are all zero, is a real
              // zero and keeps its figure: that is the case where nothing moved.
              sentence: formatEgp(moneyTotal),
              entries: moneyEntries,
              action: null,
            };
  // The two series, named for their bases. The names are the legend and the caption both, so
  // there is one place a reader can learn which line is which.
  // One colour per series, and the palette is the same list the legend chips read: a legend
  // whose swatches are one colour maps neither label to either line. The server sends a colour
  // per series and it is used when present, so the two surfaces cannot disagree about which
  // line is which.
  const SERIES_COLOURS = ["#3b82f6", "#10b981"];
  const series = [
    ...(data ?? []).map((entry: any, index: number) => ({
      ...entry,
      id: "Sales, by order date",
      color: entry.color ?? SERIES_COLOURS[index % SERIES_COLOURS.length],
    })),
    // The entries the display state carries, which are none unless the caption named a figure - and
    // only those that actually draw a line. The legend below is built from this array, so an empty
    // money series printed "0.00 EGP" beside a green chip with nothing behind it: a legend entry for
    // something the reader cannot see. An all-zero series has points, so it keeps its chip.
    ...moneyDisplay.entries
      .filter((entry: any) => Array.isArray(entry.data) && entry.data.length > 0)
      .map((entry: any) => ({
        ...entry,
        id: "Money moved, by day",
        color: SERIES_COLOURS[1],
      })),
  ];

  // The domain has to include what the money series actually does. A money line that goes
  // below zero on a scale pinned at zero is not a cosmetic problem: the line leaves the plot,
  // the area fill bleeds past the axis, and there is no negative tick to read - so the one day
  // the two bases separate is the day the chart cannot show. Computed from the points rather
  // than left to `min: 0`.
  const allValues = series.flatMap((entry: any) =>
    (entry.data ?? []).map((point: any) => Number(point.y) || 0),
  );
  const lowest = allValues.length ? Math.min(...allValues) : 0;
  const highest = allValues.length ? Math.max(...allValues) : 0;
  const yMin = Math.min(0, lowest);
  // A little headroom above the highest point, and a floor of zero when nothing is positive.
  const yMax = highest > 0 ? highest * 1.1 : 0;

  // One label every few points. Thirty ISO dates at 13px do not fit across a card
  // this wide however far they are rotated, and a rotated axis whose labels collide
  // is harder to read than a shorter axis that does not: the seller needs to know
  // which day a dip happened, not that every day has a tick. The step used to come from
  // the point count alone, which drew eight labels on a 390px phone and printed them over
  // each other; it now knows the card's width as well, so the same thirty days carry three
  // labels there and eight on a desktop. Unmeasured - a server render, a chart that has not
  // laid out yet - leaves the width undefined and the step falls back to the old eight, so
  // nothing depends on the observer having fired.

  const points: any[] = data?.[0]?.data ?? [];
  const tickStep = xTickStepFor(points.length, chartWidth);
  const tickValues = points
    .filter((_: any, index: number) => index % tickStep === 0)
    .map((point: any) => point.x);

  // The widest y label is what the axis title has to clear, and it grows with the shop's
  // revenue: "1,000 EGP" is 64px and "10,000 EGP" is 70.8px at 13px. The margin and the
  // title offset are derived from it together, so the title cannot land inside a label.
  const maxY = points.reduce((max: number, point: any) => {
    const value = Number(point?.y);
    return Number.isFinite(value) && value > max ? value : max;
  }, 0);
  const yAxis = yAxisGeometry(maxY);

  return (
    <Card className="h-full hover:shadow-lg transition-shadow duration-200">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <Banknote className="h-6 w-6 text-orange-600" />
              Sales and money moved
            </CardTitle>
            {/* Two bases, each stated with its own total, because the two lines answer two
                questions and only one of them is net of a chargeback loss.
                Sales is the order's own money on the day the order was placed, net of refunds.
                Money moved is what left or entered the balance, by the day it did - so a loss
                decided today on an order placed forty days ago is on today's bar here and on
                forty days ago's bar there, and neither chart is lying. */}
            <CardDescription>
              {REVENUE_WINDOW_LABELS[REVENUE_PERIOD]} • Sales, by order date, net of refunds:{" "}
              {formatEgp(totalRevenue)} • Money moved, by day, net of recorded chargeback
              losses: {moneyDisplay.sentence}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            {/* The recovery path for the states that carry no series. Without it a failed request
                leaves the card saying so until the page is reloaded, and the query's own retries
                have already given up by then. */}
            {moneyDisplay.action ? (
              <button
                type="button"
                onClick={() => refetchMoney?.()}
                // One word on screen and the same word inside the accessible name, so a voice user
                // saying what they can see matches the control. It does not wrap and it does not
                // shrink: at 720 the two-word label broke into three lines against the trend arrow.
                aria-label={moneyDisplay.action === "retry" ? "Retry money totals" : "Refresh money totals"}
                className="shrink-0 whitespace-nowrap text-xs font-medium text-blue-600 underline"
              >
                {moneyDisplay.action === "retry" ? "Retry" : "Refresh"}
              </button>
            ) : null}
            <div className="flex items-center gap-1 text-sm text-green-600">
              <TrendingUp className="h-4 w-4" />
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {/* The UI case measures this chart, so it is located by an attribute rather than by
            the height class that happens to be on it: a case that reads `div.h-80` breaks the
            day someone changes the height, and it is the class rather than the chart being
            measured. */}
        <div className="h-80" data-chart="revenue-trends" ref={chartRef}>
          <ResponsiveLine
            data={series}
            margin={{ top: 30, right: 30, bottom: 60, left: yAxis.marginLeft }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: yMin,
              max: yMax,
              stacked: false,
              reverse: false,
            }}
            yFormat={(value) => formatEgpCompact(value)}
            curve="monotoneX"
            lineWidth={3}
            axisTop={null}
            axisRight={null}
            axisBottom={{
              tickSize: 0,
              tickPadding: 8,
              // The labels are short and thinned, so they sit flat: rotation was the
              // workaround for full dates at every point, and it cost more height
              // than it bought in legibility.
              tickRotation: 0,
              tickValues,
              format: (value: any) => formatDayShort(value),
              legend: "Day",
              legendOffset: 40,
              legendPosition: "middle",
            }}
            axisLeft={{
              tickSize: 0,
              tickPadding: 12,
              tickRotation: 0,
              legend: "EGP",
              // Derived from the widest label the axis will print, not pinned: the fixed
              // -88 cleared "1,000 EGP" and sat inside "10,000 EGP". revenue-axis.ts holds
              // the arithmetic and its measurement.
              legendOffset: yAxis.legendOffset,
              legendPosition: "middle",
              format: (value: number) => formatEgpCompact(value),
            }}
            pointSize={10}
            pointColor={{ from: "color" }}
            pointBorderWidth={3}
            pointBorderColor={{ from: "serieColor" }}
            pointLabelYOffset={-12}
            // No area fill on either series. A fill means "volume under this line", and with
            // two lines it means that twice: the two translucent areas overlap into a third
            // colour that belongs to neither series and is the largest coloured shape on the
            // card, so a seller reads a teal block with two lines on top of it rather than two
            // lines. It was the single-series default carried over; nothing depended on it -
            // the totals are in the caption and the strokes and points carry each series.
            enableArea={false}
            useMesh={true}
            enableSlices="x"
            // One colour per series, in series order: a single-colour palette draws both
            // lines the same and makes every legend swatch identical, which is a legend that
            // cannot do the one thing a legend is for.
            colors={series.map((entry: any) => entry.color)}
            theme={{
              background: "transparent",
              axis: {
                domain: {
                  line: {
                    stroke: "transparent",
                  },
                },
                ticks: {
                  line: {
                    stroke: "transparent",
                  },
                  text: {
                    fontSize: 13,
                    fill: "#6b7280",
                    fontWeight: 500,
                  },
                },
                legend: {
                  text: {
                    fontSize: 14,
                    fill: "#374151",
                    fontWeight: 600,
                  },
                },
              },
              grid: {
                line: {
                  stroke: "#f1f5f9",
                  strokeWidth: 1,
                  strokeDasharray: "2 4",
                },
              },
              crosshair: {
                line: {
                  stroke: "#3b82f6",
                  strokeWidth: 1,
                  strokeOpacity: 0.5,
                  strokeDasharray: "6 6",
                },
              },
              tooltip: {
                container: {
                  background: "#ffffff",
                  color: "#1f2937",
                  fontSize: 14,
                  fontWeight: 500,
                  borderRadius: 12,
                  boxShadow:
                    "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
                  border: "1px solid #e2e8f0",
                  padding: "12px 16px",
                },
              },
            }}
            sliceTooltip={({ slice }) => {
              return (
                <div className="bg-white rounded-lg shadow-lg border border-gray-200 p-3">
                  <div className="text-sm font-semibold text-gray-900 mb-2">
                    {slice.points[0].data.xFormatted}
                  </div>
                  {slice.points.map((point) => (
                    <div key={point.id} className="flex items-center gap-2">
                      <div
                        className="w-3 h-3 rounded-full"
                        style={{ backgroundColor: point.seriesColor }}
                      />

                      <span className="text-sm text-gray-600">{String(point.seriesId)}:</span>
                      <span className="text-sm font-semibold text-gray-900">
                        {point.data.yFormatted}
                      </span>
                    </div>
                  ))}
                </div>
              );
            }}
          />
        </div>
        {/* The legend is HTML rather than the chart library's. Two 190px SVG items cannot fit a
            308px phone plot, and the library cuts the first label to "y day" rather than
            wrapping it - a legend that hides one of two labels looks complete and is worse than
            none. A wrapped row of chips cannot be clipped by the plot area, and the swatch is
            the only thing that ties a colour to a line. */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
          {series.map((entry: any) => (
            <span key={entry.id} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: entry.color }}
                aria-hidden="true"
              />
              {entry.id}
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  );
};

export default RevenueChart;
