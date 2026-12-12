import React, { useEffect, useRef, useState } from "react";
import { ResponsiveLine } from "@nivo/line";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "./ui/Card";
import { Skeleton } from "./ui/Skeleton";
import { useRevenueData } from "../../../hooks/useDashboardData";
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

const RevenueChart: React.FC = () => {
  const { data, isLoading, error } = useRevenueData(REVENUE_PERIOD);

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
  useEffect(() => {
    const element = chartRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (typeof width === "number") setChartWidth(width);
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
          <div>
            <CardTitle className="flex items-center gap-2">
              <Banknote className="h-6 w-6 text-orange-600" />
              Revenue Trends
            </CardTitle>
            <CardDescription>
              {REVENUE_WINDOW_LABELS[REVENUE_PERIOD]} • Total, net of refunds and
              recorded chargeback losses, before fees: {formatEgp(totalRevenue)}
            </CardDescription>
          </div>
          <div className="flex items-center gap-1 text-sm text-green-600">
            <TrendingUp className="h-4 w-4" />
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
            data={data || []}
            margin={{ top: 30, right: 30, bottom: 60, left: yAxis.marginLeft }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: 0,
              max: "auto",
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
              legend: "Revenue",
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
            enableArea={true}
            areaBaselineValue={0}
            areaOpacity={0.15}
            useMesh={true}
            enableSlices="x"
            colors={["#3b82f6"]}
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
                      <span className="text-sm text-gray-600">Revenue:</span>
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
      </CardContent>
    </Card>
  );
};

export default RevenueChart;
