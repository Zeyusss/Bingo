import React from "react";
import { MetricCard } from "./ui/MetricCard";
import { useSystemStats } from "../../../hooks/useDashboardData";
import {
  Package,
  ShoppingCart,
  TrendingUp,
  Star,
  Store,
  Banknote,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { Button } from "./ui/Button";
import { formatEgp } from "@packages/utils/currency";

export const MetricsOverview: React.FC = () => {
  const { data: stats, isLoading, error, refetch } = useSystemStats();

  if (error) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-3 gap-4">
        <div className="col-span-full">
          <div className="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
            <AlertCircle className="h-8 w-8 text-red-500 mx-auto mb-3" />
            <h3 className="text-lg font-semibold text-red-900 mb-2">
              Failed to load metrics
            </h3>
            <p className="text-red-700 mb-4">
              {error instanceof Error
                ? error.message
                : "An error occurred while loading dashboard data"}
            </p>
            <Button
              onClick={() => refetch()}
              variant="outline"
              size="sm"
              className="flex items-center gap-2 mx-auto"
            >
              <RefreshCw className="h-4 w-4" />
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const metrics = [
    {
      title: "Total Products",
      value: stats?.totalProducts || 0,
      description: "All products",
      icon: <Package className="h-5 w-5" />,
    },
    {
      title: "Active Listings",
      value: stats?.activeListings || 0,
      // The figure counts what the storefront shows - status Active, not deleted -
      // so the description says that rather than "in stock products", which is
      // what it used to count (row 320).
      description: "Live on your storefront",
      icon: <Store className="h-5 w-5" />,
    },
    {
      // Which day, and whose: Cairo midnight to Cairo midnight, not the server's
      // day and not the reader's. The card used to count the server's local day,
      // so for two hours every night it was counting yesterday (row 418). The
      // label names the clock, so a seller in another country is not misled.
      title: "Orders placed today",
      value: stats?.ordersToday || 0,
      description: "Placed today, Cairo midnight to midnight, and paid",
      icon: <ShoppingCart className="h-5 w-5" />,
    },
    {
      // Net of refunds, and the description says what came back: the card used to
      // read "All time earnings" over a gross sum, and after the sum was netted it
      // still gave no reason for being smaller than the totals on the payments
      // page (row 407).
      //
      // It is still not earnings. The figure is net of refunds and chargeback
      // losses and inclusive of the platform fee (`reportedRevenueOf` in
      // packages/utils/order-status.ts), while the payments page prints the same
      // total, the fee beside it, and "Your earnings (after refunds)" below.
      // "All time earnings" was only ever the no-refund fallback, and it named
      // money the platform had already taken its fee from: on three ordinary paid
      // orders the dashboard read 2,700.00 as earnings and the seller is paid
      // 2,430.00 (row 1820). Every branch says which side of the fee it is on now;
      // the figure itself is untouched, because this payload carries no fee to
      // subtract.
      //
      // The deduction is not refunds alone: `refundsTotal` is gross minus
      // `totalRevenue` (dashboardData.ts), and `reportedRevenueOf` subtracts a
      // chargeback loss too, so a 300.00 deduction can be 200.00 refunded and
      // 100.00 lost. The payload does not separate them, so the noun covers both
      // rather than calling a loss a refund - that split is its own row.
      // The label states its period. The card is all time and the chart beside it is
      // a window, so "Total Revenue" over both invited a reader to compare a month of
      // bars with a lifetime figure and call the gap a defect in the bars.
      title: "Total Revenue (all time)",
      value: formatEgp(stats?.totalRevenue || 0),
      // A negative figure is a refund that came out of money the shop never took
      // in, and "net of X refunds" would read as an ordinary deduction. Below
      // zero the line says what was refunded and what it was refunded against,
      // so the number is explained rather than left to be worked out (row 840).
      description:
        (stats?.totalRevenue || 0) < 0 && stats?.refundsTotal
          ? `refunds and chargebacks ${formatEgp(stats.refundsTotal)} on ${formatEgp((stats?.totalRevenue || 0) + stats.refundsTotal)} of orders, before fees`
          : stats?.refundsTotal
            ? `All time, net of ${formatEgp(stats.refundsTotal)} in refunds and chargebacks, before fees`
            : "All time, after refunds, before fees",
      // Two statements, each shown only when it is true of this shop, because a warning
      // every seller sees about a thing that never happened to them is how a real one
      // becomes wallpaper.
      //
      // The first is beside the revenue, not inside it: a chargeback has taken nothing
      // yet (row 840). The second explains a gap that has no other explanation on either
      // screen: on a destination charge the seller's own connected account was paid at
      // capture, so when the bank takes that order's money the loss lands there and no
      // ledger row debits a balance that never held it - while the figure above subtracts
      // the loss anyway, because the seller did lose it. Said in the seller's terms, so it
      // reads as where the money went rather than as plumbing.
      notes: [
        stats?.atRiskTotal
          ? `${formatEgp(stats.atRiskTotal)} at risk in open chargebacks`
          : "",
        stats?.connectedAccountLossTotal
          ? `${formatEgp(stats.connectedAccountLossTotal)} of this came out of your connected account, so it does not appear in your balance here`
          : "",
      ].filter(Boolean),
      icon: <Banknote className="h-5 w-5" />,
    },
    {
      // The denominator is unique signed-in visitors, not sessions and not
      // anonymous traffic: the visitor counter is written only for a signed-in
      // user (row 409). The description says which population it counts, so a
      // rate above 100% reads as what it is - the denominator missing traffic -
      // rather than as a perfect score.
      //
      // The numerator is orders worth money after refunds, not a count of paid
      // orders: `netRevenueOf(order) > 0` in dashboardData.ts drops a fully
      // refunded order that is still Paid, so the description claimed a count the
      // number is not (row 737).
      title: "Conversion Rate",
      value: `${stats?.conversionRate || 0}%`,
      description: "Orders worth money after refunds, per signed-in visitor",
      icon: <TrendingUp className="h-5 w-5" />,
    },
    {
      title: "Shop Rating",
      value: stats?.averageRating
        ? `${stats.averageRating.toFixed(1)}★`
        : "N/A",
      description: "Average rating",
      icon: <Star className="h-5 w-5" />,
    },
  ];

  // A zero that comes with no reason is its own kind of lie: the seller reads
  // their listings gone. The server says why the storefront is not showing the
  // shop, so the card says it too, in the same words the count uses.
  const hiddenNotice =
    stats?.shopHiddenReason === "blocked"
      ? "Your shop is blocked, so buyers cannot see your listings right now."
      : stats?.shopHiddenReason === "unverified"
        ? "Your shop is awaiting verification, so buyers cannot see your listings yet."
        : stats?.shopHiddenReason === "deleted"
          ? "This shop is closed, so buyers cannot see your listings."
          : null;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-3 gap-4">
        {metrics.map((metric, index) => (
          <MetricCard
            key={index}
            className="min-w-0"
            title={metric.title}
            value={metric.value}
            description={metric.description}
            notes={metric.notes}
            icon={metric.icon}
            isLoading={isLoading}
          />
        ))}
      </div>
      {!isLoading && hiddenNotice && (
        <p
          className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
          role="status"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span>{hiddenNotice}</span>
        </p>
      )}
    </div>
  );
};
