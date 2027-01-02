import { Response } from "express";
import prisma from "@packages/libs/prisma";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { earningKeyOf, walletBalanceOf } from "@packages/utils/seller-ledger";
import {
  COUNTED_TOWARD_CAPS,
  withdrawalRequestStatementLines,
  withdrawalWaitSplitOf,
} from "@packages/utils/seller-withdrawal";
import { currentWithdrawalsOpen } from "../../utils/withdrawals-open";
import { releaseTermsForShop } from "@packages/libs/seller-trust";
import { pendingRequestRowsFor } from "../../utils/withdrawal-request-rows";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
  paidDirectlyToSellerMinor,
  feeUnknownForShop,
  unattributedMinorForShop,
  discountMinorForShop,
  syncSellerLedgerForOrder,
} from "../../utils/seller-ledger-write";
import { readShopLedgerWithGaps } from "../../utils/seller-ledger-gap";
import { MALFORMED_ROW_SAMPLE } from "../../utils/seller-ledger-malformed";
import { logger } from "./shared";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

// The seller's wallet: what the platform is holding for them, and why.
//
// Every figure here is a sum over the shop's ledger rows. Nothing on this screen
// computes money and nothing reads a stored balance, because there is no stored
// balance to read: a column that gets incremented is a column that can be
// incremented twice, and the seller is the one who finds out.
//
// Two figures are not sums over the ledger and both are named as such:
//
//   heldMinor            what a case is holding. A hold is a state, not a
//                        movement: the money has not gone anywhere yet, so
//                        writing it as a ledger row would be inventing a movement
//                        and later inventing its opposite. It is read from the
//                        orders a case has frozen, and only for money the wallet
//                        already counts.
//   paidDirectlyToSeller what the wallet deliberately excludes. Orders paid as a
//                        destination charge sent the money to the seller's own
//                        Stripe account at capture; counting them here would let a
//                        seller withdraw money they already have. The figure is
//                        reported so the wallet can say why it is smaller than
//                        the seller expects, and it goes to zero as those orders
//                        age out.
export const getSellerWallet = async (req: any, res: Response, next: any) => {
  try {
    const shop = await prisma.shops.findUnique({
      where: { sellerId: req.seller.id },
      select: { id: true },
    });
    if (!shop) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRead);

    const shopId = shop.id;
    // The statement is the last page of the same rows the balance sums, so the
    // number at the top and the list under it cannot come from two reads that
    // disagree.
    // The rows, and the ones the read could not convert. `createdAt` is required in the
    // schema and the generated filter is `DateTimeFilter`, so "rows where it holds a value"
    // cannot be expressed and the malformed row cannot be kept out of the read by narrowing;
    // it can only be found after the read has failed on it (seller-ledger-write.ts).
    const ledgerRead = await readShopLedgerWithGaps(shopId);
    const rows = ledgerRead.rows;

    const [heldMinor, refundReservedMinor, paidDirectly, unattributed, feeUnknown] = await Promise.all([
      heldMinorForShop(shopId),
      reservedRefundHoldMinorForShop(shopId),
      paidDirectlyToSellerMinor(shopId),
      unattributedMinorForShop(shopId),
      feeUnknownForShop(shopId),
    ]);
    const discountMinor = await discountMinorForShop(shopId);

    // What the seller has asked for and we have not finished paying. Read from the requests
    // themselves, in the statuses the caps count, so the figure this screen offers and the
    // figure the request route enforces are the same subtraction - and so the page never
    // has to subtract it a second time to be right.
    //
    // Two waits, not one: `pending` is waiting on us to decide and `approved` is waiting on
    // us to pay, and only the first of those is a decision outstanding. `withdrawalWaitSplitOf`
    // is the one place that says which is which (row 1220). The total is the same sum the caps
    // and the balance have always used, so what the seller can ask for does not move.
    // Both id forms on the shop, for the reason the figures module gives: the rows subtracted
    // here are money the shop has already asked for, and one this read cannot see is offered again.
    const pendingRequests = await pendingRequestRowsFor(prisma, shopId, COUNTED_TOWARD_CAPS);
    const waitSplit = withdrawalWaitSplitOf(pendingRequests as any[]);
    const pendingRequestMinor = waitSplit.countedTowardCapsMinor;

    const balance = walletBalanceOf(rows, {
      now: new Date(),
      heldMinor,
      pendingRequestMinor,
      refundReservedMinor,
    });

    // This shop's release terms, read through the helper the ledger itself uses, so every screen
    // that says when money becomes withdrawable names this shop's term rather than a platform
    // default. The wait is the trust ladder's rung (or an admin's override), and the rung travels
    // with it because the sentence has to say which one the seller is on - a seller reading "7 days
    // after delivery" yesterday and a bare number today has no way to know what changed.
    const release = await releaseTermsForShop(shopId);

    return res.status(200).json({
      success: true,
      wallet: {
        currency: "EGP",
        // How long this shop's money waits, in days, counted from the SALE: the figure the sentence
        // about release names, from the helper the ledger plans with.
        releaseDelayDays: release.days,
        // Which rung decided it, so the screen can say "new sellers wait" or "your record earns the
        // shorter wait" rather than printing a number with no reason beside it.
        releaseRung: release.rung,
        // The clock starts at the sale, not at the delivery. Sent rather than assumed, because the
        // sentence is the only place a seller learns it.
        releaseCountsFrom: "sale" as const,
        // The floor under that clock: nothing releases before the delivery plus this many days, and
        // an admin can move it, so the screen names the number in force rather than a constant.
        releaseBufferDays: release.thresholds.releaseBufferDays,
        // What is still missing before the fast rung, in the seller's words, computed where the rung
        // was decided: a screen prints what the server measured rather than re-deriving thresholds
        // from numbers it would have to be told separately.
        releaseShortfall: release.shortfall,
        // Minor units, the unit the ledger and the provider both use. The screen
        // formats; it does not divide by a hundred and round on its own.
        //
        // These are sums over the shop's ledger rows, and the rows for refunds and
        // chargebacks are written when the event is processed, not when some later sweep
        // happens to run: the dispute handler syncs every order of the payment as it opens,
        // wins or loses (orders.ts:1242), a settled refund syncs under the refunds' own key
        // (orders.ts:1457), and the pending-refund job catches a refund whose own route did
        // not sync (settle-pending-refund.ts:24). A refund or chargeback the platform has
        // processed is therefore already in these figures; one it has not processed yet is
        // not, and that is the only gap left.
        //
        // `availableMinor` below is what a seller may ask for, and the subtraction is done
        // here rather than on the page: it nets out what a case holds and what the seller
        // has already requested and nobody has decided, over the same statuses the request
        // route enforces. A screen that subtracted either one again would offer less than
        // the route allows; a screen that subtracted neither would offer money already
        // spoken for. Use it as given.
        // Gross of the two figures below, not net of them: `grossEarnedMinor`
        // includes money still waiting for its release date
        // (`pendingReleaseMinor`) and money the courier still has
        // (`awaitingRemittanceMinor`). Those are subsets, not siblings, and the
        // name says so because a number called "earned" reads as money in hand.
        grossEarnedMinor: balance.grossEarnedMinor,
        // What the seller can ask for right now: every figure above, less what a case holds,
        // less what they have already requested and nobody has decided. The request form
        // offers this number and nothing else, so there is one subtraction and it is here.
        //
        // Never below zero: refunds and chargebacks can take the sum negative, and a headline
        // reading minus 200.00 above a form that offers "up to 0.00" is two numbers
        // disagreeing about the same thing. What can be withdrawn is zero; the shortfall is
        // reported on the line below, named, rather than folded into this figure or hidden.
        availableMinor: Math.max(0, balance.availableMinor),
        // How far the shop is under, defined once in walletBalanceOf: every debit, plus a hold
        // with no credit left behind it, less the credits. It is not derived from
        // `availableMinor` here, because a pending request lowers what can be asked for without
        // being a debt - the two figures disagreed by exactly the pending request before row
        // 1183, and a shop holding 1,000 against a 1,000 request read as 1,000 in debt.
        owedMinor: balance.owedMinor,
        // Reported so the screen can say where the difference went, not so it can do the
        // arithmetic itself. The two figures below it are the same rows split by what they
        // are waiting for, and they add up to this one.
        pendingRequestMinor,
        // Waiting on us to decide: nothing has happened to these yet.
        awaitingDecisionMinor: waitSplit.awaitingDecisionMinor,
        // Waiting on us to pay: decided, and the money has not left.
        awaitingPaymentMinor: waitSplit.awaitingPaymentMinor,
        // What the shop's coupons cost it, on the orders it earned on. Its own
        // line: a discount comes out of the seller's money, and folding it into
        // the gross would hide the deduction on exactly the orders that carried it.
        discountMinor,
        pendingReleaseMinor: balance.pendingReleaseMinor,
        awaitingRemittanceMinor: balance.awaitingRemittanceMinor,
        withdrawnMinor: balance.withdrawnMinor,
        reversedMinor: balance.reversedMinor,
        chargedBackMinor: balance.chargedBackMinor,
        // Money a case is holding, reported so the seller can see where it went.
        // A frozen order whose release has not matured contributes nothing: the
        // hold is read from the ledger rows that exist, so it cannot take off
        // money the wallet has not counted - and that also means the figure can
        // show a case holding money with no marker on the release itself.
        heldMinor: balance.heldMinor,
        // The seller's share of refunds that are committed but have not settled. Held out
        // of `availableMinor` above, in the same subtraction as a case's hold, because the
        // reversal that will take it is written when the refund settles - and a seller who
        // withdrew it before then would be paid money the platform has already promised
        // back. Named on its own so the screen can say where that part of the balance went
        // rather than leaving a seller to wonder why the figure is lower than the earnings.
        refundReservedMinor: balance.refundReservedMinor,
        // Money Stripe paid to the seller's own account at capture. Not the
        // wallet's, and reported so a smaller figure is explainable.
        paidDirectlyToSellerMinor: paidDirectly,
        // Orders whose destination was never recorded. Excluded from every figure
        // above rather than guessed into one, and named so they can be chased.
        unattributedMinor: unattributed.minor,
        // Every match, not the length of the capped list below.
        unattributedCount: unattributed.count,
        unattributedOrderIds: unattributed.orderIds,
        // Orders the platform's cut was never recorded on. They earn nothing, so they
        // are not in any figure above and were named nowhere before this: a count and
        // a sample, read-only, so the gap is visible rather than silent.
        feeUnknownCount: feeUnknown.count,
        feeUnknownOrderIds: feeUnknown.orderIds,
        // Rows of this shop's own ledger that could not be read, and are therefore in no
        // figure above: a row with no readable date cannot be said to be released or held,
        // so it is left out rather than guessed in. Counted and sampled so the difference
        // between this screen and a seller's own arithmetic is explainable instead of a
        // smaller number with no cause on the page.
        ledgerGapCount: ledgerRead.gap.count,
        ledgerGapEntryIds: ledgerRead.gap.ids.slice(0, MALFORMED_ROW_SAMPLE),
        // The wallet is a record, not an offer, and whether it can be spent is one read:
        // `currentWithdrawalsOpen()` reads the admin setting, and the request route refuses on
        // the same function's answer - as does the console's queue. A copy of the value here
        // would let the screen and the endpoint disagree about whether a seller can be paid -
        // the screen shut with the endpoint open, or the form live and every submission refused
        // - which is why there is no literal and no second read.
        withdrawalsOpen: await currentWithdrawalsOpen(),
        caveat:
          "These figures are what the platform has recorded for your shop so far. They can change as refunds and bank disputes are posted. Orders without a recorded platform fee are counted separately and left out of these figures." +
          (ledgerRead.gap.count > 0
            ? ` ${ledgerRead.gap.count} row(s) of your ledger could not be read and are left out of every figure here, so the amounts below are incomplete until those rows are repaired.`
            : ""),
      },
      // The ledger's page plus the requests that are holding money without having written a ledger
      // row: a withdrawal asked for but not yet paid is in the balance's subtraction and was in no
      // line, so a seller watched the available figure fall with nothing accounting for it. The two
      // are merged by date rather than one appended to the other, because a request made this
      // morning belongs above an earning from last week, and the page stays one page of 50.
      //
      // Nothing here touches the arithmetic: the balance subtracts these requests once
      // (`pendingRequestMinor` above), and these lines are the statement of that same subtraction -
      // they are not added to any figure. A request that is paid leaves this list and appears as its
      // own `withdrawal_paid` row, so one payout is never two lines.
      statement: [
        ...withdrawalRequestStatementLines(pendingRequests as any[]),
        ...rows.map((row: any) => ({
          at: row.createdAt,
          type: row.entryType,
          direction: row.direction,
          amountMinor: row.amountMinor,
          availableAt: row.availableAt,
          memo: row.memo,
          orderId: row.orderId,
        })),
      ]
        .sort((a: any, b: any) => (Date.parse(String(b.at ?? "")) || 0) - (Date.parse(String(a.at ?? "")) || 0))
        .slice(0, 50),
    });
  } catch (error) {
    return next(error);
  }
};

// Cash that reached the platform. This is the one money movement the platform
// records by hand, because the courier is the party holding it in between, and a
// cash order earns its seller nothing until somebody has counted the money.
//
// The claim is guarded on `cashRemittedAt` being absent, so a double click, a
// retried request and two admins at once all land on one remittance: the second
// one matches no row and is told so instead of moving the seller's money twice.
export const recordCashRemittance = async (req: any, res: Response, next: any) => {
  try {
    const orderId = String(req.params.orderId ?? "");
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return sendApiError(res, 400, "Invalid order ID format");
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentMethod: true,
        deliveryStatus: true,
        cashRemittedAt: true,
      },
    });
    if (!order) return sendApiError(res, 404, "Order not found");

    if (!isCashOnDelivery(order.paymentMethod)) {
      return sendApiError(
        res,
        400,
        "Only a cash on delivery order has cash to remit. A card payment is collected by the platform when it is charged.",
      );
    }
    if (order.deliveryStatus !== "Delivered") {
      return sendApiError(
        res,
        400,
        "The courier cannot have remitted cash for an order that has not been delivered.",
      );
    }
    // The invariant, in one sentence: the remittance is recorded before the earning
    // it creates, so an earning row exists only for cash the platform has recorded
    // receiving, and a remittance with no earning row is an incomplete state that
    // this route finishes when it is called again and the repair sweep finishes on
    // its own.
    //
    // The claim stays guarded on `cashRemittedAt` being absent, so a double click,
    // a retried request and two admins at once all land on one remittance. What
    // changed is what a zero match means. It used to be refused outright, which made
    // a first call whose ledger write failed unrecoverable: the remittance was
    // recorded, the earning row was not, and every later call answered "already
    // recorded" while the seller's money was missing. A zero match with the earning
    // row absent is exactly that state, and finishing it is the point of the retry.
    const claimed = await prisma.orders.updateMany({
      where: { id: orderId, cashRemittedAt: { isSet: false } },
      data: {
        cashRemittedAt: new Date(),
        cashRemittedBy: req.user?.id ?? req.admin?.id ?? null,
        updatedAt: new Date(),
      },
    });
    const earningRow = async () =>
      prisma.ledger_entries.findFirst({
        where: { idempotencyKey: earningKeyOf(orderId) },
        select: { id: true },
      });
    if (claimed.count === 0 && (await earningRow())) {
      return sendApiError(res, 409, "This order's cash was already recorded as remitted.");
    }

    // Whether the order can earn at all yet. The courier hands the cash back before
    // the buyer taps anything, so the normal order of events is a remittance on an
    // order that is still Pending; the earning gate wants Paid and Delivered, so the
    // writer writes nothing and that is correct rather than a failure. Answering 502
    // there told an admin a person was needed on a routine order, which is how the
    // message that does matter gets ignored.
    const canEarn = order.status === "Paid" && order.deliveryStatus === "Delivered";
    const earningDue = {
      success: true,
      orderId,
      earningDue: "the seller's earning is written when the order is Paid and Delivered",
    };

    // The earning row is written here rather than left to a job: the money became
    // the seller's at this moment, and a wallet that lags the record by a sweep is
    // a wallet a seller will not trust. A failure is reported, not swallowed: the
    // remittance is recorded and the row is missing, and the response says both, so
    // an admin is never told a remittance succeeded while the seller has nothing.
    try {
      await syncSellerLedgerForOrder(orderId);
    } catch (error: any) {
      logger.error(
        `[seller-ledger] cash remittance recorded for order ${orderId} but its ledger row failed: ${error?.message}`,
      );
      if (!canEarn) return res.status(200).json(earningDue);
      return sendApiError(
        res,
        502,
        "The cash was recorded as remitted, but the seller's earning could not be written. Call this again: it writes the earning and changes nothing else.",
      );
    }
    if (!(await earningRow())) {
      if (!canEarn) return res.status(200).json(earningDue);
      logger.error(
        `[seller-ledger] cash remittance recorded for order ${orderId} and the ledger write reported success but wrote no earning row`,
      );
      return sendApiError(
        res,
        502,
        "The cash was recorded as remitted, but no earning row was written for it. Call this again, and if it answers the same way the order needs a person.",
      );
    }
    return res.status(200).json({ success: true, orderId, repaired: claimed.count === 0 });
  } catch (error) {
    return next(error);
  }
};
