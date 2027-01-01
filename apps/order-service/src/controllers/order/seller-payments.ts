import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { NotFoundError } from "@packages/error-handler";
import { DELIVERY_STATUSES, isDeliveryStatus } from "@packages/utils/delivery-status";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { orderIdSearchClause, sellerDeliveryWhere } from "../../utils/order-list-filters";
import { stringKeyedOrderIds, withShopScope } from "@packages/utils/shop-scoped-orders";
import { NET_MONEY_COLUMNS, NET_MONEY_SELECT, atRiskOf, refundOwedReading, reportedRevenueOf, revenueOf } from "@packages/utils/order-status";
import { moneyStateOfStoredRow, orderStateForScreen } from "@packages/utils/order-state";
import { pickFields } from "@packages/libs/user-view";
import { earningsTotalsOf } from "@packages/utils/order-money";
import { chargebackLossRecorded } from "@packages/utils/reconciliation-chargeback";
import { MARKETPLACE_TIME_ZONE, dayBoundsIn } from "@packages/utils/day-window";
import { orderMoneyOf } from "@packages/utils/order-money";
import { sellerPaymentWordOf } from "@packages/utils/refund-status";
import { releaseTermsForShop } from "@packages/libs/seller-trust";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

// The seller's payments page: the orders the platform has collected money for,
// with the totals the page reports.
//
// The totals are computed here, not in the browser, because this is the number a
// seller reads as what they earned. The page used to reduce the rows it had been
// given - one page of ten - and call that Total Revenue, and to recompute the
// platform fee from a 0.1 literal the server never sent. A seller with 25 paid
// orders was told their revenue was 10,000 when it was 25,000, and a fee that
// did not have to be the fee they were charged. Both are answered once, here,
// over every order the filter matches.
//
// The set is Paid and the endpoint takes no status: this is money that was
// collected, so a filter that could widen it to pending orders would turn a
// record into a promise. The other filters narrow the list and the totals
// together, because a total that ignores the date range beside it is the same
// mistake in a smaller font.
// What one row of this page answers with. The query is wider than this (the fold snapshot among
// it) because the money figures are priced from both sources; the response carries the columns and
// the buyer's name, and nothing the page does not print.
const SELLER_PAYMENT_ROW_VIEW: Record<string, any> = {
  id: true,
  status: true,
  deliveryStatus: true,
  createdAt: true,
  // Whether the buyer has confirmed receipt, which is the anchor the row's release date runs from.
  // The page prints it per row because that is the only level the fact is true at: the wallet's
  // figure is the whole shop's, and "the buyer has confirmed" says nothing about a balance.
  deliveryConfirmedAt: true,
  user: { select: { name: true } },
  ...NET_MONEY_COLUMNS,
};

const COLLECTED_STATUS = "Paid";

export type SellerPaymentsWhere = { where: Record<string, any> } | { error: string };

// The seller order list's filters, over the same rows, so the total agrees with
// the list the seller can page through beside it. tests/unit/seller-payments-
// endpoint.spec.ts compares the two clauses directly: a filter that drifts here
// is a total that silently stops describing the list.
export const buildSellerPaymentsWhere = (
  query: Record<string, any>,
  shopId: string,
): SellerPaymentsWhere => {
  const search = String(query.search ?? "").trim();
  const deliveryStatus = String(query.deliveryStatus ?? "all");
  const dateFrom = String(query.dateFrom ?? "");
  const dateTo = String(query.dateTo ?? "");

  let where: Record<string, any> = {
    shopId,
    // The lifecycle cron soft-deletes abandoned orders; they are not part of the
    // seller's history.
    isDeleted: false,
    status: COLLECTED_STATUS,
  };

  if (search) {
    // The same arms as the order list: an order id prefix, then buyer name. Not
    // the buyer's email: sellers do not see or search by it. The term is escaped before it becomes a pattern, because `contains`
    // on the Mongo connector is a regex and an unescaped "+" or "(" either
    // misses or throws.
    const rx = escapeRegex(search);
    where.OR = [
      ...orderIdSearchClause(search),
      { user: { name: { contains: rx, mode: "insensitive" } } },
    ];
  }

  if (deliveryStatus !== "all" && deliveryStatus) {
    if (!isDeliveryStatus(deliveryStatus)) {
      return {
        error: `Unknown deliveryStatus "${deliveryStatus}". Use one of: ${DELIVERY_STATUSES.join(", ")}, or "all".`,
      };
    }
    where = sellerDeliveryWhere(where, deliveryStatus);
  }

  if (dateFrom && isNaN(new Date(dateFrom).getTime())) {
    return { error: "Invalid dateFrom value" };
  }
  if (dateTo && isNaN(new Date(dateTo).getTime())) {
    return { error: "Invalid dateTo value" };
  }

  if (dateFrom || dateTo) {
    // The seller picked these days on a calendar, so the boundary is the marketplace's day and not
    // the server's: `setHours(0,0,0,0)` read the process clock, which runs UTC, so a "1 January"
    // filter started and ended two hours late (three in summer) and the payments recorded in those
    // hours landed on the wrong side of it. One helper for both doors, so the two cannot disagree.
    const bounds = dayBoundsIn(MARKETPLACE_TIME_ZONE, dateFrom, dateTo);
    // A value the helper cannot read is refused rather than ignored: a filter that silently drops
    // its own date answers with the whole table, which reads as "every payment you ever took".
    if ((dateFrom && !bounds.gte) || (dateTo && !bounds.lte)) {
      return { error: "Invalid dateFrom value" };
    }
    where.createdAt = bounds;
  }

  return { where };
};

// What one order is worth to the shop, asked once for every screen that shows
// it: `packages/utils/order-money.ts` subtracts what was refunded, then takes the
// platform's cut of what was kept, from the same rate the payment intent is
// charged with. Before this, the summary and the rows here summed `total`, so a
// refunded order added its full value - and the dashboard's card of the same name
// was already net, which meant the two screens taught a new shop a definition
// that only held until its first refund (row 407).

// Money is stored as a float, so a sum of floats is rounded once at the end
// rather than printing 21249.999999999996 as an amount.
const round2 = (value: number): number => Math.round(value * 100) / 100;

export const getSellerPayments = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
    });

    if (!shop) {
      return next(new NotFoundError(MONEY_REFUSALS.noShopOnRead));
    }

    const built = buildSellerPaymentsWhere(req.query ?? {}, shop.id);
    if ("error" in built) {
      return res.status(400).json({ message: built.error });
    }
    const { where } = built;

    // The shop id, matched against both types the column holds. `orders.shopId` is
    // `String @db.ObjectId`, so the typed filter above coerces it and cannot match a row written
    // with the same id as a plain string; the seller ledger matches both and holds entries for
    // those orders, so a figure built on the typed read alone disagreed with the wallet beside it
    // while the sentence under it said it counted every paid order the filter matches. The raw
    // read is the anomalous set only, and the typed read is scoped to it alongside the normal arm.
    //
    // The empty branch is an optimisation, not a correctness requirement: `OR: [{ shopId }, { id: { in:
    // [] } }]` was driven against a real replica set and returned exactly what `{ shopId }` alone
    // returned, because a bare `in: []` matches nothing and Prisma does not throw on it. It is kept
    // because the clause then reads as what it is - a shop with no anomaly, scoped by its own id.
    const stringKeyedIds = await stringKeyedOrderIds(prisma, shop.id);
    withShopScope(where as Record<string, any>, shop.id, stringKeyedIds);

    const page = Math.max(1, parseInt(String(req.query?.page ?? ""), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query?.limit ?? ""), 10) || 10));
    const skip = (page - 1) * limit;

    const sortBy = String(req.query?.sortBy ?? "createdAt");
    const sortOrder = String(req.query?.sortOrder ?? "desc") === "asc" ? "asc" : "desc";
    const orderBy: any = {};
    if (["total", "status", "deliveryStatus"].includes(sortBy)) {
      orderBy[sortBy] = sortOrder;
    } else {
      orderBy.createdAt = sortOrder;
    }

    const [pageOrders, matching] = await Promise.all([
      prisma.orders.findMany({
        where,
        select: {
          id: true,
          status: true,
          deliveryStatus: true,
          createdAt: true,
          user: { select: { name: true } },
          // The row's own earning is net too: a refunded order that printed its
          // full total beside a summary that had subtracted it would be the same
          // disagreement in a smaller font. NET_MONEY_SELECT carries `total` with
          // the three refund columns, so no caller can compute one without them.
          ...NET_MONEY_SELECT,
        },
        orderBy,
        skip,
        take: limit,
      }),
      // Every order the filter matches. It cannot be folded into a single
      // database aggregate: the fee is a function of one order's total and payment
      // method, and what was refunded is a function of its own refund columns, so
      // the sum of the per-order answers is not the answer of the sum.
      prisma.orders.findMany({
        where,
        // The whole money projection, snapshot included. Narrowing this to the columns looked like a
        // saving and was a defect: the loop below prices every row from the fold as well, so a sum
        // read without the snapshot prices the columns while the rows printed beside it price the
        // fold - 900 above a list that adds to 450, and no refund reported on a row the fold says
        // was refunded in full. The snapshot costs a JSON blob per matching row; that is the price
        // of the total agreeing with the page under it.
        select: { ...NET_MONEY_SELECT },
      }),
    ]);

    // Every total here is net of what was given back. `totalRevenue` is the money
    // the shop kept, not the money that passed through it: the page says so in its
    // label, and the dashboard card with the same name is the same figure.
    let totalRevenue = 0;
    let platformFeeTotal = 0;
    let sellerEarnings = 0;
    // How many of the rows above carry a refund the platform paid out by hand. The commission on
    // what those rows kept came back from the platform rather than from the card provider - all of
    // it on a full refund, its share on a part one - and the fee line says which rail gave it back:
    // a commission given back on a refunded order otherwise reads as one nobody recorded, whether
    // it came back whole or in part.
    let feeReturnedByHandCount = 0;
    // The two halves of the gap between what passed through the shop and what it
    // kept: gross is every matching order's total, refunds is the part of it that
    // went back. The net figure is the one to lead with - it is what the seller is
    // paid on - but on its own it gives no reason for being lower than the totals
    // printed on the rows beside it, so the two that explain the gap are reported
    // with it and printed under it (row 407; Zeyad 2026-12-07: a seller has to see
    // what they will actually receive, with the refunds as their own visible line).
    let grossRevenue = 0;
    let refundsTotal = 0;
    let lossesTotal = 0;
    // A chargeback is not a refund: the bank has taken nothing yet and may take
    // nothing. It is reported beside the net figure rather than subtracted from
    // it, and what is at risk is what is still on the order (row 840).
    //
    // Only while no loss is recorded. A lost chargeback keeps `refundStatus`
    // "disputed" - the close records the loss and leaves the flag, because clearing
    // it would make the order shippable and refundable again - so the status alone
    // reports a final loss as money still in play, and nothing ever reduces it.
    let atRiskTotal = 0;
    // What is waiting to be sent: a hand refund's reservation, or a queued refund
    // the provider has not settled. Never subtracted - the money has not gone
    // back - but it answers "what do I still owe", which the page used to answer
    // by quietly subtracting it from revenue.
    let owedTotal = 0;
    let owedUnknownCount = 0;
    let owedVerifyingCount = 0;
    // Orders whose fee was never recorded, so the fee and the earning are not
    // known for them. They are counted, not summed: printing 0.00 for one would
    // claim the platform took nothing, and folding it into the total silently
    // would make the total look complete. Their revenue still counts - that
    // number does not need the fee.
    let unrecordedFeePayments = 0;
    // The order value of those rows. Their earning is unknown - nobody recorded the fee -
    // but the money they are worth is on the row, and a count with no figure beside it is a
    // number a seller cannot reconcile against anything.
    let unrecordedFeeTotal = 0;
    for (const order of matching) {
      const money = orderMoneyOf(order);
      const gross = Number(order.total ?? 0);
      // The reported figure, so a decided chargeback loss leaves the revenue it was
      // taken out of (row 1267). That subtraction is two different things and this line
      // used to name both as refunds: `gross - netRevenueOf` is what went back to buyers
      // as a refund, and `netRevenueOf - reportedRevenueOf` is what the bank took as a
      // decided loss. A lost chargeback printed under "Refunds" tells a seller they
      // refunded money they never refunded, while the same screen lists that chargeback
      // as a loss elsewhere.
      // Both halves from the same source. `reported` is the figure the dashboard prints and
      // `refunded` is what the two lines under it are built from: pricing one from the fold and the
      // other from the columns is how this screen came to say a shop kept 500 on an order its own
      // dashboard priced at nothing.
      const moneyState = moneyStateOfStoredRow(order);
      const reported = reportedRevenueOf(order, moneyState);
      const refunded = revenueOf(order, moneyState);
      grossRevenue += gross;
      refundsTotal += gross - refunded;
      lossesTotal += refunded - reported;
      totalRevenue += reported;
      if (order.refundStatus === "disputed" && !chargebackLossRecorded(order)) {
        atRiskTotal += atRiskOf(order);
      }
      // A held refund whose amount nobody recorded is NOT added to the total. It used to
      // be: with no cap the reader falls back to `total - settled`, so the row was counted
      // at the whole order's value - a figure with no basis on the row - while the seller's
      // order card named no figure at all. Two surfaces, opposite errors, one row. The
      // total now sums only what it can price, and the count beside it says how many rows
      // it could not. Same shape as `unrecordedFeePayments` below, for the same reason.
      // The fold, for the same reason the page below builds it: a row whose cap column is absent
      // and whose snapshot carries the commitment is money owed, not a row nobody can price. The
      // snapshot is already on this query (`NET_MONEY_SELECT`), so this reads it rather than
      // asking for it. It narrows the gap rather than closing it - the fold is the snapshot
      // replayed with an empty events array, so a row whose snapshot predates the commitment is
      // still unpriced here.
      const owedReading = refundOwedReading(
        order,
        orderStateForScreen(order.stateProjection, order.stateVersion, [], order.refundedMinor ?? null),
      );
      if (owedReading.kind === "priced") {
        owedTotal += owedReading.owedMinor / 100;
      } else if (owedReading.kind === "verifying") {
        // Its own count: the provider has not confirmed, so this is not a figure to send and
        // not a row missing a price either. Summing it anywhere would put a number the system
        // cannot stand behind on a money line.
        owedVerifyingCount += 1;
      } else if (owedReading.kind === "unpriced") {
        owedUnknownCount += 1;
      }
      if (money.platformFee === null || money.sellerEarning === null) {
        unrecordedFeePayments += 1;
        unrecordedFeeTotal += gross;
        continue;
      }
      platformFeeTotal += money.platformFee;
      sellerEarnings += money.sellerEarning;
      if (money.feeReturnedByHand) feeReturnedByHandCount += 1;
    }

    // One pass over the same rows the loop above already priced, so the two figures cannot
    // disagree about which rows were in scope.
    const earnings = earningsTotalsOf(matching);

    // This shop's release terms, read through the helper the ledger itself uses, so the sentence the
    // page prints about when money becomes withdrawable names this shop's term and not a platform
    // default - and names the rung it is on, since the wait now depends on the shop's record.
    const release = await releaseTermsForShop(shop.id);

    const total = matching.length;
    const totalPages = Math.ceil(total / limit);

    res.status(200).json({
      success: true,
      payments: pageOrders.map((order) => {
        const money = orderMoneyOf(order);
        return {
          // Through the view, not `...order`: the query asks for the fold snapshot because the
          // figures below are priced from it, and this response is the boundary where it stops.
          // The other three readers of NET_MONEY_SELECT answer through a view already; this was
          // the one that spread the row.
          ...pickFields(order, SELLER_PAYMENT_ROW_VIEW),
          platformFee: money.platformFee,
          sellerEarning: money.sellerEarning,
          // False says "the fee was never recorded", which the page prints as
          // "Not recorded" instead of a number. A recorded zero is a different
          // answer, and it has two causes: a cash order, which takes no fee
          // online, and a card order charged at a waived (0%) commission.
          feeRecorded: money.feeRecorded,
          // The Status column's word. It is the same reading the counts above are built from,
          // so the pill and the rows cannot name different populations: a fully refunded row,
          // one whose refund the provider has not confirmed and one holding a refund nobody
          // priced each say so in their own row instead of reading a green "Paid" under a pill
          // that counts them.
          // Same fold as the figures above: the snapshot the money is priced from is the one the
          // word is read from, so a row the fold says was refunded in full cannot print a green
          // "Paid" beside an earning of 0.
          // The same fold, built once and used for both fields: the word and the reading are two
          // readings of one state, and building it twice is how they come to disagree.
          ...(() => {
            const state = orderStateForScreen(order.stateProjection, order.stateVersion, [], order.refundedMinor ?? null);
            return {
              paymentWord: sellerPaymentWordOf({ ...order, state }),
              owedReading: refundOwedReading(order, state),
              // The row's own reading, so the page's Owed column prints the figure the summary
              // above it was priced from. Without this the endpoint priced a row from the fold and
              // the cell beside it answered "No cap recorded" from the column alone - the total and
              // the row under it disagreeing, which is the defect the comment above the total is
              // about, one layer out.

            };
          })(),
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      summary: {
        totalRevenue: round2(totalRevenue),
        // What was taken, and what went back: `grossRevenue - refundsTotal` is
        // `totalRevenue` to the cent, so the page can print the net figure with its
        // cause beside it instead of a number that is lower for no stated reason.
        grossRevenue: round2(grossRevenue),
        refundsTotal: round2(refundsTotal),
        lossesTotal: round2(lossesTotal),
        // Both sit beside the net figure and are never folded into it: at risk is
        // money that may not come back, owed is money that has not left yet.
        atRiskTotal: round2(atRiskTotal),
        owedTotal: round2(owedTotal),
        // How many of the rows above hold a refund whose amount nobody recorded. They
        // add nothing to `owedTotal`, so the page prints this beside the figure: a
        // partial total read as a whole one is the defect this count exists to stop.
        owedUnknownCount,
        owedVerifyingCount,
        platformFeeTotal: round2(platformFeeTotal),
        // Printed beside the fee line, not folded into it: the figure is the commission the shop
        // paid, and this says how many of the refunded rows had it given back by the platform
        // instead of by the card provider.
        feeReturnedByHandCount,
        sellerEarnings: round2(sellerEarnings),
        // The headline, and the two halves of the deduction behind it.
        //
        // `sellerEarnings` above is every priced row's earning before the recorded chargeback
        // losses, which `netRevenueOf` deliberately does not net (the ledger prices from the
        // un-netted figure, row 1267). What the seller is actually paid is that less the losses
        // their own rows could absorb, and the loss a row had nothing left to absorb is
        // reported beside it rather than dropped: a total built from clamped rows deducts less
        // than the losses recorded, and a person reading it has to be able to see why.
        earningsAfterLossesTotal: round2(earnings.earningsMinor / 100),
        lossesDeductedTotal: round2(earnings.deductedLossMinor / 100),
        lossesExceedingEarningTotal: round2(earnings.excessLossMinor / 100),
        totalPayments: total,
        // The shop's own wait, counted from the sale, and the rung that decided it.
        releaseDelayDays: release.days,
        releaseRung: release.rung,
        releaseCountsFrom: "sale" as const,
        // The delivery floor under the sale clock, from the same read the ledger plans with.
        releaseBufferDays: release.thresholds.releaseBufferDays,
        // The same sentences the wallet sends: one place decides what a seller is short of.
        releaseShortfall: release.shortfall,
        // How many of the rows above are left out of the fee and earning totals
        // because their fee was never recorded. The page prints it beside the
        // figures so a partial total cannot be read as a whole one.
        unrecordedFeePayments,
        // What those rows are worth, beside the count. The earning is unknown and is not
        // guessed at; the order value is what the seller can see on the rows themselves, and
        // it is the scale of what the figures above leave out.
        unrecordedFeeTotal: round2(unrecordedFeeTotal),
      },
    });
  } catch (error) {
    return next(error);
  }
};
