import React from "react";
import { MetricCard } from "./ui/MetricCard";
import { METRIC_IDS, METRIC_TITLES } from "./metricTitles";
import { useSystemStats } from "../../../hooks/useDashboardData";
import {
  Package,
  ShoppingCart,
  TrendingUp,
  Star,
  Store,
  Banknote,
  Wallet,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { Button } from "./ui/Button";
import { MISSING_AMOUNT, formatEgp } from "@packages/utils/currency";

/**
 * What the wallet said, as three states rather than a number and a boolean.
 *
 * The card must not print a balance it does not have: a failed read, one that has not answered,
 * and an answer with no figure are three different facts about the request, and only a number is
 * a fact about the shop. `{ availableMinor: undefined }` would let a caller pass a reading that
 * renders as a zero, which is the defect row 1842 removed from the revenue card.
 */
export type WalletReading =
  | { state: "reading" }
  | { state: "unreadable" }
  | {
      state: "read";
      availableMinor: number;
      /** The wait this shop's money carries, in days, counted from the SALE. */
      releaseDelayDays?: number;
      /** The floor under it: how long after the delivery the money waits at the earliest. */
      releaseBufferDays?: number;
    };


/**
 * The shop's hold, as a rule about the shop's setting rather than about the figure above it.
 *
 * `availableMinor` is money the ledger has already released, so the term cannot hang off the
 * balance: "Your wallet's balance, released 7 days after delivery" tells a seller the money in
 * front of them lands next week, and on the zero arm it promises something about the order they
 * happen to be looking at. The balance says it is available now; the term says what the shop's
 * rule is for money still to come.
 *
 * The hold is the shop's own (sellers.releaseDelayDays, honoured by the ledger), so the card names
 * the term that applies here rather than the platform default. Zero and one are said as sentences
 * rather than as "0 days later" and "1 days later". A reading that arrived without the term says
 * the balance and no term at all, rather than falling back to a default this shop may not have.
 */
/**
 * A money figure, or the dash that means there is none.
 *
 * Not `formatEgp(value || 0)`: that prints "0.00 EGP" for a figure the read never sent, and the
 * card cannot tell an absent field from a real zero. Two paths reach it here - a response that
 * arrived without the field, and a paused read, where useSystemStats is a plain useQuery and
 * reports isLoading false with no data while the connection is down. Both are a statement about
 * the request, and a dash is what this currency module uses for a figure that is not there.
 */
// The two causes of the gap between sales and revenue, named apart (row 1366). A decided
// chargeback loss is not a refund: the bank took that money and the seller never sent it back, so
// printing it inside "Refunds" told a seller they had paid out money they had not. Each is named
// only when it is non-zero, and the sentence reads the same when only one of them applies.
const refundsAndLosses = (stats: { refundsTotal?: number; lossesTotal?: number }) => {
  const refunds = stats?.refundsTotal ?? 0;
  const losses = stats?.lossesTotal ?? 0;
  if (losses > 0 && refunds > 0) {
    return `${formatEgp(refunds)} in refunds and ${formatEgp(losses)} in chargeback losses`;
  }
  if (losses > 0) return `${formatEgp(losses)} in chargeback losses`;
  return `${formatEgp(refunds)} in refunds`;
};

const figureOrMissing = (value: unknown): string =>
  typeof value === "number" && Number.isFinite(value) ? formatEgp(value) : MISSING_AMOUNT;

const releaseRuleOf = (reading: {
  releaseDelayDays?: number;
  releaseBufferDays?: number;
}): string | null => {
  const days = reading.releaseDelayDays;
  // A reading that arrived without a term says the balance and no term at all, rather than falling
  // back to a default this shop may not be on.
  if (typeof days !== "number" || !Number.isFinite(days)) return null;
  // The clock starts at the SALE, so the wait is said against the sale. A zero-day term is "no wait
  // after the sale" rather than "as soon as it is paid", because the delivery floor below still
  // applies and a seller on a zero-day override would otherwise be promised money for a parcel that
  // has not arrived.
  const wait =
    days === 0
      ? "with no wait after the sale"
      : days === 1
        ? "a day after the sale"
        : `${days} days after the sale`;
  // The floor the delivery puts under the sale clock. Named with its own number rather than a
  // constant, because an admin can move it and a card that printed 3 regardless would describe a
  // rule the ledger is not following.
  const buffer = reading.releaseBufferDays;
  const floor =
    typeof buffer === "number" && Number.isFinite(buffer)
      ? buffer === 0
        ? ", and never before the order is delivered."
        : buffer === 1
          ? ", and never before a day after delivery."
          : `, and never before ${buffer} days after delivery.`
      : ".";
  // The confirmation comes first because it is the anchor: a buyer who confirms releases the money
  // as soon as the delivery floor allows, and the sale's wait is what happens when they do not. The
  // sentence said only the sale clock, which after this change would describe a rule the ledger is
  // not following - and a seller whose date moved because a buyer had not tapped would read that as
  // the platform holding their money.
  return `Money is released as soon as the buyer confirms receipt, or ${wait} if they do not${floor}`;
};

/**
 * What the wallet card says, from the reading alone.
 *
 * Three states, said three ways: a figure with the shop's term, a read still in flight, and a read
 * that failed. The term is appended only when the payload carried one, and it is the term the ledger
 * plans with rather than a default printed over this shop's.
 */
const walletDescriptionOf = (wallet: WalletReading): string => {
  if (wallet.state === "reading") return "Reading your wallet's balance.";
  if (wallet.state === "unreadable") {
    return "Your wallet could not be read just now, so there is no balance to show. Your earnings above count paid orders and are not this balance.";
  }
  const rule = releaseRuleOf(wallet);
  return `Your wallet's balance, available now.${rule ? ` ${rule}` : ""} Your earnings above count paid orders that may not be released yet.`;
};

export const MetricsOverview: React.FC<{ wallet: WalletReading }> = ({ wallet }) => {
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
      id: METRIC_IDS.products,
      title: METRIC_TITLES.products,
      value: stats?.totalProducts || 0,
      description: "All products",
      icon: <Package className="h-5 w-5" />,
    },
    {
      id: METRIC_IDS.listings,
      title: METRIC_TITLES.listings,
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
      id: METRIC_IDS.ordersToday,
      title: METRIC_TITLES.ordersToday,
      value: stats?.ordersToday || 0,
      description: "Placed today, Cairo midnight to midnight, and paid",
      icon: <ShoppingCart className="h-5 w-5" />,
    },
    {
      // The headline is earnings, and this card is where that was wrong for longest.
      //
      // It read "Total Revenue (all time)" over a figure that is net of refunds and
      // chargeback losses but still inclusive of the platform fee, so the largest number on
      // the seller's dashboard was money the platform had already kept: on three ordinary paid
      // orders it read 2,700.00 and the seller is paid 2,430.00 (row 1820). Three figures
      // existed for one order - 400 of revenue, 350 in the wallet, 450 of earning - and no
      // screen said which was the seller's money, because two were gross of the fee and one
      // was not.
      //
      // Earnings is net revenue less the recorded fee, less the chargeback loss a person
      // recorded, and it is the same figure the payments page headlines, so the two screens
      // name one number as the seller's money. Revenue keeps a supporting row with its own
      // name - it is what the fee and the per-row totals are computed against, and a seller
      // comparing a row to the headline needs to see the step between them.
      //
      // The label states its period: the card is all time and the chart beside it is a
      // window, so a bare "Total Revenue" over both invited a reader to compare a month of
      // bars with a lifetime figure and call the gap a defect in the bars.
      id: METRIC_IDS.earnings,
      title: METRIC_TITLES.earnings,
      value: figureOrMissing(stats?.earningsTotal),
      // The two supporting rows, named, so the gross figure stays visible without being
      // mistaken for the seller's money - and the deduction named with its amount, because a
      // card whose job is explaining why earnings are less than sales has to say how much came
      // off. "Platform fee and recorded chargebacks deducted" said that a deduction happened
      // and not what it was; row 407's sentence carried the figure and this one has to keep it.
      description:
        (stats?.earningsTotal || 0) < 0
          ? (stats?.refundsTotal || stats?.lossesTotal)
            // "refunds and chargebacks" over a figure that is refunds only is the same lie in
            // the other direction (row 1366): the chargeback loss has its own figure now, and it
            // is named beside the refunds rather than inside them.
            ? `All time. Sales ${figureOrMissing(stats?.salesTotal)}; ${refundsAndLosses(stats)} came out of more than this shop earned here, so the figure is below zero; revenue before fees ${figureOrMissing(stats?.totalRevenue)}.`
            : `All time. Sales ${figureOrMissing(stats?.salesTotal)}; the platform fee and recorded chargebacks came out of more than this shop earned here, so the figure is below zero; revenue before fees ${figureOrMissing(stats?.totalRevenue)}.`
          : (stats?.refundsTotal || stats?.lossesTotal)
            ? `All time. Sales ${figureOrMissing(stats?.salesTotal)}; net of ${refundsAndLosses(stats)}, before fees: ${figureOrMissing(stats?.totalRevenue)} of revenue; the platform fee comes off that as well.`
            : `All time. Sales ${figureOrMissing(stats?.salesTotal)}; revenue before fees: ${figureOrMissing(stats?.totalRevenue)}; the platform fee and any recorded chargebacks come off that.`,
      // Each statement appears only when it is true of this shop, because a warning every
      // seller sees about a thing that never happened to them is how a real one becomes
      // wallpaper.
      notes: [
        // A total that leaves rows out has to say so, or it reads as the whole figure. These
        // are the orders with no earning to compute - a cash order, or a card order whose fee
        // was never recorded - where null is not zero.
        stats?.unpricedCount
          ? `${stats.unpricedCount} ${stats.unpricedCount === 1 ? "order is" : "orders are"} not in this figure: no fee was recorded, so no earning could be worked out`
          : "",
        // What the deduction actually took, named here because this card headlines the figure it
        // changed. The payments page has carried this line since row 407 and the dashboard did not,
        // so one screen named the chargebacks behind a lower earnings figure and the other explained
        // the gap with the platform fee alone. Same words as dashboard/payments/page.tsx: the two
        // screens describe one deduction, so they cannot word it two ways.
        (stats?.lossesDeductedTotal || 0) > 0
          ? `Chargebacks deducted: ${formatEgp(stats?.lossesDeductedTotal ?? 0)}`
          : "",
        // The clamp, said out loud. A loss can exceed what its row has left to absorb for two
        // reasons - it is bigger than the order, or the fee was - so the sentence names the
        // effect (nothing left to absorb) rather than the cause it cannot see from here.
        stats?.lossesExceedingEarningTotal
          ? `${formatEgp(stats.lossesExceedingEarningTotal)} of recorded losses found nothing left to absorb on its own order and is not deducted here`
          : "",
        // Beside the figure, not inside it: a chargeback has taken nothing yet (row 840).
        stats?.atRiskTotal
          ? `${formatEgp(stats.atRiskTotal)} at risk in open chargebacks`
          : "",
        // The gap with no other explanation on either screen: on a destination charge the
        // seller's own connected account was paid at capture, so when the bank takes that
        // order's money the loss lands there and no ledger row debits a balance that never
        // held it - while this figure subtracts the loss anyway, because the seller did lose
        // it. Said in the seller's terms, so it reads as where the money went.
        stats?.connectedAccountLossTotal
          ? `${formatEgp(stats.connectedAccountLossTotal)} of this came out of your connected account, so it does not appear in your balance here`
          : "",
      ].filter(Boolean),
      icon: <Banknote className="h-5 w-5" />,
    },
    {
      // The figure a seller can act on, beside the one they earned. "Your earnings" above is a sum
      // over paid orders; the wallet credits an order when it is delivered and releases it after
      // this shop's hold - sellers.releaseDelayDays, which the ledger plans with, and the platform
      // default only for a shop that has not set one - so a shop can have earned 2,700.00 and be
      // able to withdraw nothing, and that larger number was the only money figure on this screen.
      //
      // It is read from the wallet's own endpoint, through the module the payments page reads, so
      // the two screens cannot name different balances. A read that failed, one that has not
      // answered and one that came back without a figure each name no figure at all: "0.00 EGP"
      // over a failed request is a statement about the shop where the truth is a statement about
      // the request (row 1842), and a dash is what the currency module uses for that.
      id: METRIC_IDS.wallet,
      title: METRIC_TITLES.wallet,
      value: wallet.state === "read" ? formatEgp(wallet.availableMinor / 100) : MISSING_AMOUNT,
      description: walletDescriptionOf(wallet),
      icon: <Wallet className="h-5 w-5" />,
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
      id: METRIC_IDS.conversion,
      title: METRIC_TITLES.conversion,
      value: `${stats?.conversionRate || 0}%`,
      description: "Orders worth money after refunds, per signed-in visitor",
      icon: <TrendingUp className="h-5 w-5" />,
    },
    {
      id: METRIC_IDS.rating,
      title: METRIC_TITLES.rating,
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
            // The earnings card is the one a browser check and the money-figures case
            // both point at. The handle comes from the entry's id, not from the words it
            // prints: the title is copy, and a case that anchored on it red while the card
            // was right and stayed green if the label moved onto a neighbour's entry.
            testId={metric.id === METRIC_IDS.earnings ? "earnings-card" : undefined}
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
