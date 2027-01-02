"use client";
import { EMPTY_BUYER_SUPPORT, type BuyerCaseState, type BuyerOrderSupport } from "@packages/utils/order-support";
import { couponTermsNote } from "apps/user-ui/src/shared/order-coupon-terms";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { Loader2, XCircle } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "react-hot-toast";
import { formatEgp } from "@packages/utils/currency";
import { orderReferenceOf } from "@packages/utils/order-number";
import { refundSettledRefusesCancel, refundStateRefusesCancel } from "@packages/utils/cancel-refusal";
import { stateOf } from "@packages/utils/refund-in-flight";
import {
  caseHandPayoutAnswer,
  refundCaveatOf,
  refundFailedLine,
  refundViewOf,
  refundWordInsteadOfPaid,
} from "apps/user-ui/src/shared/refund-status";
import {
  MONEY_STATES_THAT_SAY_THE_FAILURE,
  refundUnattributedOf,
  stateCarriesMoneyFact,
  type MoneyFactState,
} from "@packages/utils/order-state";
import {
  REFUSAL_FOLLOW_UP_HREF,
  REFUSAL_FOLLOW_UP_LEAD,
  REFUSAL_FOLLOW_UP_LINK,
  caseCashRefundLineFor,
  ledgerNamesAPayer,
  orderCashRefundLineFor,
  refundLineFor,
} from "@packages/utils/refund-copy";
import { CHANNELS, channelOf, isCashOnDelivery } from "@packages/utils/payment-method";
import { isCancellableDeliveryStatus } from "@packages/utils/delivery-status";
import { canReportDeliveryProblem } from "@packages/utils/delivery-dispute";
import { cancelledInLogRefusesCancel } from "@packages/utils/cancel-refusal";
import { CASE_NOTE_MIN_CHARS, CASE_NOTE_TOO_SHORT } from "@packages/utils/case-note";
import { ORDER_HEADLINE_UNAVAILABLE, type OrderHeadlineView } from "@packages/utils/order-headline";
import { moneyStatementForStatus, orderStatusLabel } from "@packages/utils/order-status";
import { isTerminalHeadline, orderAxisOf, orderStatusView } from "@packages/utils/order-state";
import { PAYMENT_LINE, cashOwedLineFor, paymentLineKeyOf, paymentLineOf } from "@packages/utils/payment-copy";
import { buyerMoneyBlockOf, refundStatusInForce, type BuyerMoneyLine } from "@packages/utils/buyer-money-block";
import { chargebackBankTookLine, type ChargebackLossFacts } from "@packages/utils/chargeback-close-copy";
import { moneyOutcomeOf } from "@packages/utils/money-outcome";
import { paymentDeclineOf } from "apps/user-ui/src/shared/payment-decline";
// The zone the buyer lives in, named once for the whole app rather than here.
import { MARKETPLACE_TIME_ZONE, businessDayWindow } from "@packages/utils/day-window";
import { IMAGE_FALLBACK, onImageError } from "@packages/utils/image-fallback";
import { formatDay } from "@packages/utils/date";
import {
  SCROLL_TO_TOP_BAND_REM,
  SCROLL_TO_TOP_CLEARANCE_REM,
} from "../../../../shared/components/homepage/ScrollToTopButton";

// Every date this page names is a day in the buyer's life, not a day in UTC.
//
// The estimated-delivery line below is the one exception and says so: it is the only
// instant on this page that every writer stores at midday UTC, so both zones name the
// same day for it. Everything else here carries the hour it happened, and an instant at
// 22:30Z is already the next day in Cairo.
const buyerDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: MARKETPLACE_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/**
 * The order's number, in the form a person can say out loud, with the id behind it.
 *
 * The heading used to print the last six characters of the ObjectId with the whole 24
 * characters under it and a button to copy those. Neither is something anyone keeps in
 * their head, writes on a slip of paper or reads down a phone, which is what the owner
 * said when he saw it. Every order now carries a short number - ORD-1042 - and that is
 * the thing this line offers: the heading prints it and the copy control copies it.
 *
 * The hex id stays on the page, small and selectable, because it is still the thing
 * support's systems and the URLs use and a buyer should be able to hand it over when
 * asked. It is no longer the thing the page puts in their hand.
 *
 * The number is a label, not a key: this page still loads and authorises by the id in the
 * URL, so a number someone guesses reads nothing. `orderReferenceOf` falls back to the six
 * characters for a row written before the numbers existed, so a legacy order still names
 * itself instead of printing a blank heading.
 *
 * The copy control has three states rather than two. A refused clipboard is not a quiet
 * success: a button that does nothing and says nothing is the same defect as a badge that
 * reads zero when the read failed. `Copied` clears in two seconds, `Copy failed` in four -
 * long enough to read, short enough not to sit there - and the number stays on screen and
 * selectable in all three, so the button is never the only way to get it.
 */
const OrderIdLine = ({ order }: { order: any }) => {
  const id = String(order?.id ?? "");
  // What the buyer is offered: the short number, or the old fragment on a row that has
  // none. Never blank.
  const reference = orderReferenceOf(order);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copy = async () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    try {
      // The number, not the hex: this is the button the buyer reaches for, and the hex
      // has its own selectable line below for the rare case support asks for it.
      await navigator.clipboard.writeText(reference);
      setCopyState("copied");
      resetTimer.current = setTimeout(() => setCopyState("idle"), 2000);
    } catch {
      // The clipboard refused - a page without permission, or not a secure context. Say so
      // rather than leaving a button that looks like it worked; the id is selectable below.
      setCopyState("failed");
      resetTimer.current = setTimeout(() => setCopyState("idle"), 4000);
    }
  };
  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);
  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-3">
        {/* The number is the label; the id below is the identifier. `orderReferenceOf` is the
            one place that decides between them, so this heading, the buyer's order list and
            the seller's and admin's screens cannot print two different names for one order. */}
        <h1 data-testid="order-number" className="text-2xl font-bold text-gray-800">
          Order {reference}
        </h1>
        <button
          type="button"
          onClick={copy}
          data-testid="copy-order-id"
          aria-label="Copy the order number"
          className="px-3 py-1 text-sm rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 transition-colors"
        >
          {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy number"}
        </button>
      </div>
      {/* The hex id, kept reachable but not offered: support, the API and the URL all use it,
          and a buyer asked for "the order id" should still be able to hand it over. Selectable
          and wrapping, so it works even when the clipboard is refused. */}
      <p className="mt-1 text-xs text-gray-500">
        Support reference:{" "}
        <span data-testid="full-order-id" className="font-mono break-all">
          {id}
        </span>
      </p>
    </div>
  );
};

/**
 * The case's refund states a card buyer's page may speak for. The map has a sentence for each of
 * them in the card voice; this list is what keeps an unknown value from reaching `refundLineFor`
 * and rendering words the copy module never wrote for it.
 */
const CARD_CASE_REFUND_STATES = [
  "refunded",
  "manual_pending",
  "manual_settled",
  "failed",
  "unverified",
  // Both were missing, and both have a card-voice sentence in the copy module: a case the sweep is
  // watching (`pending`) and one the buyer's bank is pulling back (`disputed`). A card buyer whose
  // case sat in either state heard nothing about the money on this page - not a wrong sentence, no
  // sentence - which is the same silence the rest of this list was added to end. `disputed` is not
  // withheld: its sentence is written to claim no refund, because the bank decides whether that
  // money moves, and it is printed where the dispute is known to be open.
  "pending",
  "disputed",
] as const;
type CardCaseRefundState = (typeof CARD_CASE_REFUND_STATES)[number];

const page = () => {
  const params = useParams();
  const orderId = params.orderId as string;

  const [order, setOrder] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  // Why the fetch failed, when it did. A missing order and a failed request are
  // not the same thing, and neither is an expired session: telling a signed-out
  // buyer their order does not exist sends them to support instead of sign-in.
  const [loadError, setLoadError] = useState<"auth" | "forbidden" | "missing" | "failed" | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [disputing, setDisputing] = useState(false);
  // A saved ask changes the control immediately, before the next order read.
  const [savedAsk, setSavedAsk] = useState<{ orderId: string; summary: BuyerOrderSupport } | null>(null);
  // A cash order's money is described on its case row when there is one, and on the
  // order's own row when there is not: refundStatusOf answers null for a cash order
  // on purpose, and the cancel and dispute paths write "manual" only for cash that
  // was collected, so the order row is money the seller holds and still owes. Both
  // are read alongside that guard rather than the guard being loosened.
  const [orderCase, setOrderCase] = useState<any>(null);
  // The ledger's answer about who paid this case's refund, from the case route's response root. Read
  // here rather than off the case document, which does not carry it (row 2653).
  const [handPayoutRecorded, setHandPayoutRecorded] = useState<boolean | undefined>(undefined);
  const [helpForm, setHelpForm] = useState<null | { type: string; message: string }>(null);

  useEffect(() => { setHelpForm(null); setSavedAsk(null); }, [orderId]);

  const support: BuyerOrderSupport = (savedAsk?.orderId === orderId ? savedAsk.summary : null) ??
    (order?.id === orderId ? order.orderSupport : null) ?? { action: "unknown", ...EMPTY_BUYER_SUPPORT };
  const { action: supportAction, closesAt: caseClosesAt, refundLimitAt } = support;
  const hasSupportLink = supportAction === "view_case" || supportAction === "view_request";
  // One sentence per state the case model already has, in the buyer's terms. No deadline and
  // no promise: the case screen is where the decision and anything next are written, and a
  // second sentence here saying them again would be a second voice for one fact.
  // A sentence for every state the build can name. `in_review` gets none, and that is the
  // point of the null: it stands for a case row whose status this build does not know, and
  // a sentence here would be a claim about where the case is made by the same build that
  // has just admitted it cannot tell. What it says instead is only what the page knows -
  // that the problem was reported - and the link to the case is the same one every other
  // state gets. The map is exhaustive over the type, so a state added without a decision
  // fails to compile rather than printing a guess to a buyer.
  const CASE_STATE_SENTENCE: Record<BuyerCaseState, string | null> = {
    open: "Our team is looking at it.",
    awaiting_seller: "The shop is looking at it.",
    decided: "A decision has been made.",
    closed: "A decision has been made.",
    in_review: null,
  };
  const REPORTED_ONLY_SENTENCE = "You've already reported a problem on this order.";
  // What a buyer who reported a problem three days ago came to the page to find out. The
  // link alone told them what they already knew.
  const caseStateSentence = (() => {
    if (supportAction !== "view_case" || !support.caseState) return null;
    // Total at runtime, not only at compile time. `caseState` arrives as a string over the
    // network, so a service that ships ahead of this build hands the map a key it has never
    // seen - and an index miss here is `undefined`, which is what printed "You reported a
    // problem on 10 Dec 2026. undefined" on a live row. The `?? null` is the whole guard.
    const named = (CASE_STATE_SENTENCE as Record<string, string | null | undefined>)[support.caseState] ?? null;
    if (named === null) return REPORTED_ONLY_SENTENCE;
    return `You reported a problem${support.reportedAt ? ` on ${buyerDay(support.reportedAt)}` : ""}. ${named}`;
  })();

  const cashOrder = order ? isCashOnDelivery(order.paymentMethod) : false;
  const orderChannel = order ? channelOf(order) : null;
  // What a reported delivery problem promises, per method. The resolution (`resolveDeliveryDispute`)
  // has two arms and the sentences follow them rather than a status word: cash keeps the sentence it
  // has always printed, because the automatic receipt it holds back is real and the receipt sweep is
  // cash only; a card order has no automatic receipt to stop, so its sentence says what the decision
  // does instead - an adverse one cancels the order and sends the money back to the card. Neither
  // promises a timeline or an outcome. A row whose method names no channel takes the manual refund
  // arm, and its sentence names no card, because no card was ever charged.
  const disputePromise =
    orderChannel === CHANNELS.COD
      ? "The order will not be marked as received automatically until our team resolves it."
      : orderChannel === null
        ? "If our team decides in your favour, the order is cancelled and the refund is recorded for our team to send."
        : "If our team decides in your favour, the order is cancelled and your payment goes back to your card.";
  // What a cash-on-delivery buyer still has to hand over, for the arm of the block that has no
  // folded state to speak for the money. Both arms take the sentence from the same selector and
  // both read a null deliveryStatus as `unknown`: the column means "no event says where the
  // parcel is", and neither arm may turn that into a claim about arrival.
  // Gated on the cash being accounted for, not on the status word. This line used to require
  // `status === "Pending"`, and a delivered cash order whose status column carries a delivery
  // word - or anything else outside the lifecycle vocabulary - got no line at all: the buyer
  // saw a delivered parcel, a cash payment method and a total, and nothing saying the cash was
  // still owed. The column that says the cash was accounted for is `deliveryConfirmedAt`, which
  // the two receipt writers set in the same statement as `status: Paid` - the buyer's own
  // confirm, and the lifecycle auto-confirm, itself gated on the courier's cash having reached
  // the platform. It is not proof on its own: the seller's dispute resolution writes the same
  // column when an admin resolves a dispute as delivered, which says nothing about the cash.
  // That path appends an event, so a row it touches always has a log and never reaches this
  // arm - which is why the arm with a log does not use this gate.
  // `cashOwedLineFor` still answers null when nothing is owed or the total cannot be priced,
  // so this gate adds the one fact the page could not see and nothing else.
  //
  // Two status words stay, and neither is a proxy for the cash fact - that is the test this
  // gate failed the first time. "Cancelled": the cash sentence is a demand, and "you'll pay on
  // delivery" under a cancelled order tells the buyer to pay for something that is not coming.
  // "Paid": on a cash row Paid means the money was accounted for under BOTH models this column
  // has had - the current one sets it with `deliveryConfirmedAt` in the same statement, and the
  // one before it released Paid on delivery with the payout released - so it holds as a fact
  // rather than standing in for one. Without it, a cash order paid before `deliveryConfirmedAt`
  // existed (no backfill; the column arrived with its writers in #209) printed "not recorded as
  // collected" directly under "Total Paid", which is the false voice on the row. The arm with a
  // log says the cancelled fact from the fold's headline; a row with no log has only this column
  // to say either with.
  const cashOwedLine =
    order &&
    cashOrder &&
    !order.deliveryConfirmedAt &&
    order.status !== "Cancelled" &&
    order.status !== "Paid"
    ? cashOwedLineFor({
        totalMajor: order.total,
        // The column that means money actually moved. `refundedMinor` is a reservation the buyer
        // still owes the cash against, so subtracting it would understate what is collected.
        refundSettledMinor: order.refundSettledMinor ?? 0,
        delivery:
          order.deliveryStatus === "Delivered"
            ? "arrived"
            : order.deliveryStatus
              ? "not_arrived"
              : "unknown",
      })
    : null;
  // Where the buyer's money is, decided once. The card's stage line, its refund sentence and
  // the figures under it each used to infer this from a different column, and on a
  // chargeback-lost row two of the three were false: the log says the order was placed and
  // paid, the loss columns say the bank took it back, and the refund status still reads
  // unverified. Nothing owned the question; this does, and the three readers take it.
  // The row's own money columns travel with the state, for the same reason the headline reads them:
  // the fold answers what this order's writers did, and money that moved with no event behind it
  // leaves it silent. The mark blocks them - an unattributed row carries figures nobody can price.
  const moneyOutcome = moneyOutcomeOf({
    moneyState: order?.state?.moneyState ?? null,
    refundStatus: order?.refundStatus ?? null,
    refundSweepStopped: order?.refundSweepStopped ?? null,
    cashOnDelivery: cashOrder,
    refundedMinor: (order as any)?.refundedMinor ?? null,
    refundSettledMinor: (order as any)?.refundSettledMinor ?? null,
    totalMajor: (order as any)?.total ?? null,
    refundUnattributedAt: (order as any)?.refundUnattributedAt ?? null,
  });
  useEffect(() => {
    // Nothing here may outlive the order it describes. The App Router reuses this
    // component for the same route, so a new orderId is a rerender and not a fresh
    // mount, and the state below would otherwise still hold the previous order's
    // case row - printing one order's refund sentence above another order's.
    setOrderCase(null);
    setHandPayoutRecorded(undefined);
    // A cash order needs this because the hand state lives on the case. A card order needs it when
    // the order itself carries no refund state: a card row keeps its refund state on the order, but
    // the provider-failure path writes the CASE, so on that row the case is the only place the fact
    // lives. Reading it for every order would be a request whose answer nothing prints.
    const cardOrderWithNoRefundState = order !== null && !order?.refundStatus;
    if (!cashOrder && !cardOrderWithNoRefundState) return;
    let cancelled = false;
    axiosInstance
      .get(`/order/api/cases/${orderId}`)
      .then((res) => {
        if (!cancelled) {
          setOrderCase(res.data?.case ?? null);
          setHandPayoutRecorded(caseHandPayoutAnswer(res.data));
        }
      })
      // A 404 is the ordinary answer - most cash orders never open a case - so a
      // failed read shows no money line rather than the previous order's.
      .catch(() => {
        if (!cancelled) setOrderCase(null);
      });
    return () => {
      cancelled = true;
    };
  }, [orderId, reloadKey, cashOrder, order]);

  // Through the shared test, not a regex over the stored value: the writers store `cod` now, and a
  // page that matched "cash on delivery" stopped offering the cancel button on every COD order
  // placed after that change, with nothing red because every fixture carries the old literal.
  const isPendingCod = order?.status === "Pending" && isCashOnDelivery(order?.paymentMethod);
  // One trimmed read of each refund state, and every question on this page asked of it. The
  // in-flight gate trims through `stateOf`; the view builder, the cash and card-case lines, the
  // hand family and the unconfirmed check each compared the raw string, so a padded status passed
  // the gate, failed every exclusion, and - because the view was built from the raw value - printed
  // no state sentence at all. Normalising once here is what stops the next reader of these columns
  // from being the one that forgets.
  const orderRefundStatus = stateOf(order?.refundStatus);
  // The case's refund state, from two sources that answer for two different rows. The support payload
  // carries it on the ordinary path - the case row is already read for `caseState`, and the state is
  // one more projected field on that same read - so a card order whose column and case disagree needs
  // no second request. The case fetch above stays for the rows it was written for (a cash order, a
  // card order with no state of its own), and where it answered, its copy is the fuller one.
  const caseRefundStatus = stateOf(orderCase?.refundStatus ?? support.caseRefundStatus ?? null);
  // The case row's state in the cash voice, for the order the refund reader
  // deliberately says nothing about. Read through the copy module's map so this
  // page and the case page cannot describe the same money two ways.
  // The card buyer whose refund state the case holds. The order's own refundStatus is where a card
  // row keeps its state, and the refund paths that write the case instead leave it empty - so on
  // those rows the case is the only place the fact lives, and the page fetched it for cash orders
  // only. Every one of these states printed nothing about the money before this line.
  //
  // `manual_settled` is the one that needs the ledger. Three writers set that state and two of them
  // pay nobody (row 2617), so the case alone may not tell a buyer our team has paid them back; the
  // cash path suppresses it the same way and for the same reason.
  const cardCaseState =
    !cashOrder && order !== null && !orderRefundStatus && caseRefundStatus
      ? caseRefundStatus
      : null;
  const cardCaseRefundLine =
    cardCaseState !== null &&
    (CARD_CASE_REFUND_STATES as readonly string[]).includes(cardCaseState) &&
    !(cardCaseState === "manual_settled" && !ledgerNamesAPayer(handPayoutRecorded))
      ? refundLineFor(cardCaseState as CardCaseRefundState, "card")
      : null;
  const cashRefundLine = cashOrder
    ? // The case row speaks when it answers; the order's own row speaks when it does
      // not. Not "when there is no case row": an open, undecided case carries no
      // refund state, and a cash order can be cancelled while one is open, so the
      // buyer most likely to want the promise - a dispute in flight - is exactly
      // where suppressing the order row would print nothing. Both sentences come
      // from the copy module so this page and the case page cannot drift.
      // A case that reads `manual_settled` without a hand payout behind it has no paid sentence to
      // print: two of the three writers that set that state pay nobody (row 2617), so the case row
      // stays silent here and the order's own row answers if it can.
      (caseRefundStatus === "manual_settled" && !ledgerNamesAPayer(handPayoutRecorded)
        ? null
        : caseCashRefundLineFor(caseRefundStatus)) ?? orderCashRefundLineFor(orderRefundStatus)
    : null;
  // The case's automatic refund failed and the order still reads Paid: there is
  // no refund status to render, so without this the page shows a paid order and
  // says nothing about money that never came back. The paragraph it renders is the
  // resolver's answer, below - a second Refund line, never a replacement for the
  // first one.
  //
  // One resolver decides what this page says about the money, and the order list reads
  // the same one. The four arms that used to answer here each decided for themselves
  // which column was the truth, which is how one row could read Paid on this page and
  // carry a refund label in the list, and how a settled figure at the order's total with
  // no status printed nothing at all. Nothing on this screen picks a refund sentence.
  // The one read of the window: the sentence layer and the money block both need it, and a second
  // derivation of the same fact is what this family of rows exists to remove.
  // Which refund state is in force, from the one rule: a hand payout on the case wins, then the
  // order's column, then the case's. Both readers below take this value - the sentence layer and the
  // money block - so a row whose column says "refunded" while its case says a person still owes it
  // cannot print a complete-refund sentence over figures that say otherwise.
  const refundStatusInForceValue = refundStatusInForce(orderRefundStatus, caseRefundStatus);
  // The sentence layer reads the resolved value on the row the resolution is *for*: the order's own
  // column says one thing and the case says another. Where the column is empty there is nothing to
  // resolve, and the case's state already has a speaker further down - the case's own sentence, with
  // the ledger guard ahead of it - while the view speaks from the fold. Handing the case's state to
  // the view on those rows too is what made a card order whose log carried a part refund print the
  // case's "could not be confirmed" sentence over its figure, and it walked the hand sentence past
  // the ledger guard: two of the three writers that set `manual_settled` pay nobody (row 2617).
  // `stateOf` answers "" for a column that holds nothing, so the test is whether the column carries a
  // value at all, not whether it is `null`.
  const refundStatusForTheView = orderRefundStatus ? refundStatusInForceValue : null;
  const refundHandPaid = refundStatusForTheView === "manual_pending";
  const refundView = order
    ? refundViewOf({ ...order, refundStatus: refundStatusForTheView, state: order.state ?? null }, { moneyOutcome, refundHandPaid })
    : ({ kind: "silent" } as const);
  // A lost chargeback, as the two figures it is. The order row carries the SHOP'S LOSS and the payload
  // carries what the bank took beside it, and neither is derived from the other: on the order this was
  // found on the bank took 380.00 and the shop's loss was 28.31. Null when neither figure exists, so an
  // order with no chargeback prints nothing at all rather than a block of zeros.
  const chargebackFacts: ChargebackLossFacts | null = (() => {
    const bankMinor = typeof order?.chargebackBankMinor === "number" ? order.chargebackBankMinor : null;
    const shopLossMinor =
      typeof order?.chargebackLostMinor === "number" ? order.chargebackLostMinor : null;
    if (bankMinor === null && shopLossMinor === null) return null;
    return { bankMinor, shopLossMinor };
  })();
  const replacesRefusal = (refundView.kind === "partial" || refundView.kind === "settled") &&
    refundView.replacesRefusal === true;
  // A cash order is the one row the resolver does not ordinarily speak for: nothing went through
  // the platform, and its money is described by the case row above. The failure flag is
  // the only money fact such a row can carry here, so it keeps its own read of it.
  const cashRefundCaveat = cashOrder && order?.refundFailed === true ? refundFailedLine(order) : null;
  // The second Refund paragraph: a failure the line above does not already describe, or - when
  // the block has nothing to say - the cash case's own sentence. The view's `failed` arm is not
  // read here any more: the block's sentence is that line, and printing it from both places is
  // the same sentence twice.
  const refundCaveat =
    order === null || replacesRefusal
      ? null
      : (refundCaveatOf(refundView) ?? cashRefundCaveat);
  // Whether the fold's own line already says the failure, in which case this paragraph
  // would be the same sentence twice. The list lives in the state vocabulary so a spec
  // can guard it; it is empty today because no state's line can say a refund failed.
  const stateAlreadySaysTheFailure = MONEY_STATES_THAT_SAY_THE_FAILURE.includes(
    String(order?.state?.moneyState ?? "") as MoneyFactState,
  );
  // Null unless a card attempt on this order failed and the order is still
  // waiting for the money. See apps/user-ui/src/shared/payment-decline.ts.
  const decline = order ? paymentDeclineOf(order) : null;
  // Paid is the only status that has had the money. Everything else - a card
  // order still waiting, a cash order before the cash is collected, a cancelled
  // or swept one - must not print the word Paid or wear the paid colour. Keyed
  // on status === "Paid" rather than on pending_payment, so a status added later
  // cannot start claiming it was paid.
  const paid = order?.status === "Paid";
  // Row 1357: the note comes from the terms the order recorded, and from nothing else. Null on an
  // order placed before the snapshot existed - which is "not recorded", not a reason to read the
  // coupon row, whose terms are today's.
  const couponNote = order ? couponTermsNote(order.discountAmount, order.couponTerms) : null;
  const canReportProblem = supportAction === "report";
  // Whether the buyer has the goods to describe. Read from the same field the button
  // reads, so the reason list and the button cannot disagree about the state.
  const goodsInHand =
    (order?.state?.deliveryStatus ?? order?.deliveryStatus) === "Delivered";
  // The button and the sentence under it have to answer one question. This read `isPendingCod`,
  // which is a status word plus the payment method, while the cash sentence is gated on
  // `deliveryConfirmedAt` - so a delivered cash order whose status column had moved past "Pending"
  // printed "You still owe the courier 500.00 EGP in cash: the payment has not been recorded as
  // collected." with no way to record it. `deliveryConfirmedAt` is the fact that says the cash was
  // accounted for (both receipt writers set it with `status: Paid`), so it is the fact this gate
  // reads now, with the same two status guards the sentence uses: "Cancelled" because confirming
  // collection of a cancelled order is meaningless, and "Paid" because the column itself says the
  // money was accounted for under both models it has had.
  // The control is the buyer's on a card order too. It used to be cash-only, because a cash order is
  // the one that becomes Paid on the tap - but the tap is now the anchor the shop's release clock
  // runs from, and on a card order the seller's own delivery stamp was the only signal there was.
  // What the tap does differs by method and the sentence under the button says which: cash marks the
  // order paid, card records the receipt and releases the shop's payment.
  const awaitingReceiptConfirm =
    !order?.deliveryConfirmedAt &&
    order?.status !== "Cancelled" &&
    // A cash order the column already calls Paid is the older-model row: the money was accounted
    // for before the stamp existed, so there is nothing for the buyer to record. A card order is
    // Paid from checkout and that is exactly the row this control is for now.
    !(cashOrder && order?.status === "Paid") &&
    order?.deliveryStatus === "Delivered" &&
    !order?.deliveryDisputedAt;

  const handleConfirmReceived = async () => {
    try {
      setConfirming(true);
      await axiosInstance.post(`/order/api/confirm-delivery/${orderId}`);
      toast.success("Thank you! The order is marked as received.");
      setOrder((prev: any) => ({
        ...prev,
        status: "Paid",
        deliveryConfirmedAt: new Date().toISOString(),
      }));
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "Could not confirm the order.");
      }
      // The same rule as the case button below: a failed request leaves the page
      // not knowing whether the confirmation landed, and a live "Received the
      // order" invites a second click on work that may already be done. The order
      // knows, so read it again and let the answer decide what stays on screen.
      setReloadKey((key) => key + 1);
    } finally {
      setConfirming(false);
    }
  };

  // One entry point, two writes, in the order they matter (row 831). The ask is
  // what the buyer came to make: it creates the help request the seller answers
  // and the case unlocks from. The dispute stamp is the second write, and it is
  // what stops the order being marked received on its own.
  //
  // A stamp that fails after the ask landed must not read to the buyer as "your
  // message did not go": the request is already their record of asking, and the
  // seller has been notified for it. The page says the ask is saved and leaves
  // the stamp to the server, whose retry sweep is the thing that can still act.
  const submitProblem = async () => {
    const message = (helpForm?.message ?? "").trim();
    // The route refuses this too; the form says it before the round trip, and the
    // counter under the field is the same number from the same module.
    if (message.length < CASE_NOTE_MIN_CHARS) {
      toast.error(CASE_NOTE_TOO_SHORT);
      return;
    }
    try {
      setDisputing(true);
      const res = await axiosInstance.post(`/order/api/help-request`, {
        orderId,
        type: helpForm?.type,
        message,
      });
      const ask = res.data?.helpRequest;
      setSavedAsk({ orderId, summary: {
        ...support,
        action: "view_request",
        sellerNotifiedAt: ask?.sellerNotifiedAt ?? null,
        caseUnlockedAt: ask?.caseUnlockedAt ?? null,
      } });
      setHelpForm(null);
      // The stamp's route accepts a delivered order whose status is pending or paid, whatever the
      // buyer paid with - a cash order completes into `Pending` and a card order into `Paid` - so a
      // card order's help request writes the same stamp a cash order's does. The predicate is the
      // route's own, imported rather than copied (`orders.ts:7282`, the gate that answers "This
      // order cannot be reported as a delivery problem." on the next line): a copy here refused
      // every card order before the request left the browser, and the route that would have taken it
      // never heard of it. The ask is on record either way, and a stamp that fails leaves the screen
      // reading the server's answer below.
      const stampApplies = canReportDeliveryProblem(order);
      let stamped = false;
      try {
        if (!stampApplies) throw new Error("no stamp on this order");
        await axiosInstance.post(`/order/api/dispute-delivery/${orderId}`, { note: message });
        stamped = true;
        setOrder((prev: any) => ({
          ...prev,
          deliveryDisputedAt: new Date().toISOString(),
        }));
      } catch {
        // The ask is on record; only the stamp failed. Read the order back so the
        // screen shows whatever the server actually holds, and say nothing: an
        // error here would read as "your message did not go" about a request that
        // did. The stamp is the server's to retry, not the buyer's to re-click.
        if (stampApplies) setReloadKey((key) => key + 1);
      }
      // Saved, not sent: whether the seller was told is the server's best-effort
      // write and its own retry, and this page cannot see the outcome. The sentence
      // about what the report holds back is printed only when the stamp that causes
      // it actually landed, and it is the method's sentence - the cash one names an
      // automatic receipt a card order never had.
      toast.success(
        stamped
          ? orderChannel === CHANNELS.COD
            ? "Your problem is recorded, and the order will not be marked as received automatically."
            : `Your problem is recorded. ${disputePromise}`
          : "Your problem is recorded."
      );
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "Could not send your message. Try again.");
      }
      setReloadKey((key) => key + 1);
    } finally {
      setDisputing(false);
    }
  };

  const canCancel =
    (order?.status === "Paid" || isPendingCod) &&
    // The log's answer first: an order its own log has ended is not offered a cancel, whatever
    // the status column still says. The route refuses on the same fact, so the button and the
    // door cannot disagree about it.
    !cancelledInLogRefusesCancel(order?.state) &&
    // The route's own delivery rule, not a copy of it: `!deliveryStatus || deliveryStatus ===
    // "Ordered"` was a literal that hid the button on every step the route has never heard of,
    // and on `Cancelled` where the route would still take the cancel - a row the page refused to
    // offer and the door would have accepted. `isCancellableDeliveryStatus` is the list the route
    // refuses on (packed and past it), so the button and the door answer one question in one place.
    isCancellableDeliveryStatus(order?.deliveryStatus) &&
    // The bank has taken the payment back, so there is nothing here to cancel. This is not
    // only about the button: the cancel route refuses a row whose refund status says
    // disputed, and a lost chargeback keeps whatever status it had - reconciliation writes
    // the loss columns and never touches status - so the commonest loss row passes the
    // route's own guard, sets the status to pending and issues a refund on money the bank
    // has already taken. The screen must not offer it, and the route's own hole is a
    // separate row.
    // The same predicate the route refuses on, not a list of kinds: every state with a
    // refund status set is refused there, so naming kinds here means a button that always
    // comes back 409 for every kind nobody named (row 2101: a fully refunded order offered a
    // Cancel the route refused).
    !refundStateRefusesCancel(order?.refundStatus) &&
    // The same rule asked of the money that has already gone back, where no status records it:
    // the settled figure and the fold of the order's own log. The route refuses that row with
    // the same predicate, so the button and the door cannot disagree about it.
    // The page's own question, not a half-filled call into the route's: this payload has no total
    // and no committed figure, so the remainder cannot be priced here and a row that has money
    // back is refused rather than offered. That used to be the same code by accident, through an
    // arm the full predicate keeps for a caller that forgot its inputs.
    !refundSettledRefusesCancel({
      refundSettledMinor: order?.refundSettledMinor,
      moneyState: order?.state?.moneyState,
    }) &&
    // One screen-only exception, and the only kind this card hides that the route would
    // allow: a lost chargeback keeps no refund status, so the route would cancel it and
    // refund nothing. There is nothing left to cancel on that row, and a control whose only
    // effect is to close an order with nothing to give back does not belong on the card.
    moneyOutcome.kind !== "taken_back_by_bank";

  const handleCancel = async () => {
    if (!confirm("Are you sure you want to cancel this order? This cannot be undone.")) return;
    try {
      setCancelling(true);
      const res = await axiosInstance.put(`/order/api/cancel-order/${orderId}`);
      // The server knows whether the refund went through, is being retried, or
      // needs a person. Its wording is the honest one; a fixed "cancelled
      // successfully" hides all of that from the buyer.
      toast.success(res?.data?.message || "Order cancelled successfully.");
      // Read the order back rather than patching the row. The headline and the payment
      // block read the state the server folds from the order's own events, and the patch
      // that used to stand here set only `status` and `deliveryStatus`: the toast said
      // cancelled while the block under it still read "Order placed / You pay when it
      // arrives", and its refundStatus put "you will still be refunded" on a cash order
      // where nothing had been collected. Both answers are the server's, so this asks it.
      setReloadKey((key) => key + 1);
    } catch (error: any) {
      // 409 means the order is already cancelled, which is what the buyer asked
      // for: a second click, or a stale tab. Toasting that as a failure reads as
      // if the cancellation was rejected, so the page reloads instead and shows
      // the order in the state it is actually in.
      if (error?.response?.status === 409) {
        toast(error?.response?.data?.message || "This order is already cancelled.");
        setReloadKey((key) => key + 1);
        return;
      }
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "Failed to cancel order.");
      }
    } finally {
      setCancelling(false);
    }
  };

  useEffect(() => {
    // A second order opened before the first answers must not render the first
    // order's data under the second order's link.
    let stale = false;
    const fetchOrder = async () => {
      setLoading(true);
      // A retry keeps the failure on screen until the retry answers, so its button
      // stays where the buyer just clicked it; a success is what clears the panel.
      try {
        // Quiet: this request's failure is already stated in the page's own panel, and the
        // interceptor's 5xx toast said the same thing a second time - over a page that then
        // loaded, because nothing dismissed it. One failure, one sentence, and it is the one
        // that stays where the retry button is.
        const res = await axiosInstance.get(
          `/order/api/get-order-details/${orderId}`,
          { quiet: true }
        );
        if (stale) return;
        const nextOrder = res.data.order;
        // A toast raised by an earlier attempt (or by a request beside this one) does not outlive
        // the page it was about: the buyer is looking at a loaded order, and a red sentence
        // saying the order could not be loaded is now false on screen.
        // Both chains are for the specs that mount this page and stub the toast library with only
        // the methods the page used to call: the real module has `dismiss`, and a stub that does
        // not must not fail a fetch that succeeded.
        toast?.dismiss?.("server-maintenance-toast");
        setOrder(nextOrder);
        // Once the new read knows the request or a case exists, use the server view.
        if (["view_request", "view_case", "none"].includes(nextOrder?.orderSupport?.action)) {
          setSavedAsk((current) => current?.orderId === orderId ? null : current);
        }
        setLoadError(null);
      } catch (error: any) {
        if (stale) return;
        // The server already knows which of these it is: 401 means the session
        // is gone, 403 means the order is not on this account, 404 means it is
        // not there. Anything else (a 500, a dropped connection) is worth
        // retrying, and "not found" would be a lie the buyer cannot act on.
        const status = error?.response?.status;
        if (status === 401) setLoadError("auth");
        else if (status === 403) setLoadError("forbidden");
        else if (status === 404) setLoadError("missing");
        else setLoadError("failed");
        console.error("Failed to fetch order details", error);
      } finally {
        if (!stale) setLoading(false);
      }
    };
    if (orderId) fetchOrder();
    return () => {
      stale = true;
    };
  }, [orderId, reloadKey]);

  // A retry keeps the panel and its button on screen: swapping them for a spinner
  // unmounts the button the buyer just clicked, so the click looks lost while the
  // retry it started is already running.
  if (loading && !loadError) {
    return (
      <div className="flex justify-center items-center h-[40vh]">
        <Loader2 className="animate-spin w-6 h-6 text-gray-600" />
      </div>
    );
  }

  if (loadError === "auth") {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center">
        <p className="text-lg font-semibold text-gray-900">Sign in to see this order</p>
        <p className="mt-2 text-sm text-gray-600">
          Your session has ended, so we cannot show it here. Sign in again and open this link, or find the
          order in your account.
        </p>
        <Link
          href="/login"
          className="mt-6 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          Sign in
        </Link>
      </div>
    );
  }

  if (loadError === "forbidden") {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center">
        <p className="text-lg font-semibold text-gray-900">This order is not on your account</p>
        <p className="mt-2 text-sm text-gray-600">
          If you ordered it with a different account, sign in with that one. Otherwise check the link, or contact us.
        </p>
        <Link
          href="/login"
          className="mt-6 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          Sign in with a different account
        </Link>
      </div>
    );
  }

  if (loadError === "missing") {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center">
        <p className="text-lg font-semibold text-gray-900">We could not find that order</p>
        <p className="mt-2 text-sm text-gray-600">
          The link may be wrong, or the order may have been removed. You can check your orders from your
          account.
        </p>
        <Link href="/profile" className="mt-6 inline-block text-sm font-medium text-blue-600 underline">
          Go to my account
        </Link>
      </div>
    );
  }

  // "failed" is about a read, not about the order: a refetch that fails while the page already
  // holds the order must not replace it with "we could not load this order". The other three
  // arms are answers about the order itself (401, 403, 404) and stay terminal.
  if ((loadError === "failed" && !order) || (!order && !loading)) {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center" role="alert">
        <p className="text-lg font-semibold text-gray-900">We could not load this order</p>
        <p className="mt-2 text-sm text-gray-600">
          This is usually temporary. Your order itself is unaffected.
        </p>
        <button
          type="button"
          onClick={() => setReloadKey((key) => key + 1)}
          disabled={loading}
          aria-busy={loading}
          className="mt-6 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
        >
          Try again
        </button>
        {loading ? <p className="mt-3 text-xs text-gray-500">Trying again</p> : null}
      </div>
    );
  }

  // The server folds the order's history once and sends the state; the words come
  // from the module the fold lives in, so the page and its tests cannot drift into
  // two descriptions of one order. A null state is an order with no history yet.
  const statusView = order?.state
    ? orderStatusView(order.state, {
        cashOnDelivery: cashOrder,
        // The fold cannot see the loss columns, so the money's answer is passed in.
        moneyOutcome,
        cancelledBy: order.cancelledBy ?? null,
        // Why it was cancelled, off the same event (row 2222). Without it a shop an operator
        // closed and an order a newer checkout replaced read identically to the buyer.
        cancelledCause: order.cancelledCause ?? null,
        // Whether the refund went through, so the shop-closed sentence does not promise one the
        // event says failed.
        cancelledRefunded: order.cancelledRefunded ?? null,
        totalMajor: order.total ?? null,
        refundMethod: order.refundMethod ?? null,
        // The window the fold cannot carry: the refund has been handed to a person to pay. Both
        // windows read `refund_pending`, and the sentences differ. `manual_pending` only - a `manual`
        // row may still have the provider in flight, and the log outranks the column there.
        refundHandPaid,
        // The provider could not be read while the log still calls the refund partial. The fold has
        // no arm for the pair, so the page passes the column and the state module stops at the part.
        // The same normalised read the guards above use, not a second one: `refundStateUnconfirmed`
        // compares through `stateOf`, so a padded column would pass that guard and fail a raw
        // comparison here, and the sentence this boolean selects would be skipped on a row the page
        // had just called unconfirmed (row: guards that normalise on one side of a partition only).
        refundUnconfirmed: orderRefundStatus === "unverified",
        refundAmountReplacesRefusal: replacesRefusal,
        // Which refund-sweep guard has stopped this row being asked again. The state cannot
        // carry it - the guards are columns the log never sees - so the sentence that says
        // "we will try again" is chosen from it in the state module.
        refundSweepStopped: order.refundSweepStopped ?? null,
        // The row's own column, and only ever a veto: the fold's step comes from the log, and a
        // delivery that predates the log leaves the log saying "Ordered" - the row the live
        // verifier photographed, where the column said Delivered and the buyer was told their
        // refund came back before goods they had. The server's headline takes the same column
        // (order-headline.ts:120); without this line the page builds its own view and never asks.
        deliveryStatusColumn: order.deliveryStatus ?? null,
      })
    : null;
  // The service's common headline wins. The old view still supplies the detail lines
  // and is the fallback during a rolling deploy with an older service.
  const orderHeadline: Pick<OrderHeadlineView, "label" | "sentence" | "stateSentence"> = order.orderHeadline ?? statusView ?? ORDER_HEADLINE_UNAVAILABLE;
  // The code of the sentence the page is actually rendering, by provenance rather than by text.
  // The headline carries its own code now (`OrderHeadlineView.key`), on the arms whose sentence is
  // the status view's - the arms that render a refund reader's line, a record step or the empty
  // buyer-only copy leave it absent, and absent is "not comparable", where the block prints its own
  // line. Before the headline carried it, every order the service answered was incomparable and the
  // page printed both statements: one fact, two voices, one of them without the figure.
  const orderHeadlineKey: string | undefined = order.orderHeadline
    ? order.orderHeadline.key
    : statusView?.key;
  const paymentLineKey = order?.state
    ? paymentLineKeyOf(
        { ...order.state, delivery: order.deliveryStatus === "Delivered" ? "arrived" : order.deliveryStatus ? "not_arrived" : "unknown" },
        {
          moneyOutcome,
          refundView,
          settledMinor: order?.refundSettledMinor ?? 0,
          totalMajor: order?.total,
        },
      )
    : null;
  const paymentLine = order?.state
    ? paymentLineOf(
        {
          ...order.state,
          // The parcel's place, said explicitly: the fold's column is the same one the page's
          // other gates read, and a null there is "no event says", which is not the same as
          // "not delivered".
          delivery:
            order.deliveryStatus === "Delivered"
              ? "arrived"
              : order.deliveryStatus
                ? "not_arrived"
                : "unknown",
        },
        {
        moneyOutcome,
        refundView,
        // The same two figures the block's own arithmetic is given, so the sentence and the
        // figures judge "the whole refund came back" with one rule rather than two.
          settledMinor: order?.refundSettledMinor ?? 0,
          totalMajor: order?.total,
        },
      )
    : null;
  // One comparison, used twice: it decides whether the block prints its own sentence, and it
  // suppresses the headline's copy of it. Two callers of one comparison cannot disagree.
  const sameSentenceKey =
    paymentLineKey !== null && orderHeadlineKey !== undefined && paymentLineKey === orderHeadlineKey;
  // Same code and the same words: one statement, and the headline already renders it above the
  // block. Same code with different words is the cash case - the block's copy carries the figure
  // - so the block prints and the headline's figure-less copy is suppressed instead.
  const sameStatement = sameSentenceKey && paymentLine !== null && paymentLine === orderHeadline.sentence;

  // The third site that can print a cash instruction, and the one the settled-in-full fix missed.
  // On the service-served path the headline's sentence arrives empty (`sentence: ""`), so there is
  // no text to compare, `orderHeadlineKey` is undefined, and this line refilled the empty sentence
  // from the status view without asking any code - which put "You pay when it arrives." directly
  // above "Nothing left to pay". The status view carries the code of the sentence it set, so a
  // comparison the older two sites cannot make is available here: when that code is the block's,
  // the block already prints the same fact with the figure in it, and this line stands down.
  //
  // Said precisely, because the difference is what the older sites' behaviour rests on: they
  // compare a code AND the words, and the words half is switched off whenever the payload carries
  // a headline, which is every service-served order (`orderHeadlineKey` is undefined there by
  // construction, above). This line compares the code alone. That is not "the same comparison" -
  // it is the half that still works on the payloads the page is served.
  const statusSentenceIsTheBlocks =
    statusView?.key !== undefined && paymentLineKey !== null && statusView.key === paymentLineKey;
  const specificStatusLine = order.orderHeadline && !orderHeadline.sentence && statusView?.sentence &&
    orderHeadline.label === statusView.label &&
    statusView.sentence !== orderHeadline.sentence &&
    !statusSentenceIsTheBlocks
      ? statusView.sentence
      : null;
  // Two ways a refund is a person's job rather than the payment method's: the row's own state says
  // so, or the sentence the refund view chose is one of the module's hand-payout sentences. Either
  // one means the money does not travel back through the payment method, so the sentence below
  // would name a rail the payout never used.
  // A silent view carries no sentence at all, so it cannot be one of the hand-payout sentences:
  // reading `.line` off the union is a compile error on that member, and an empty string is the
  // honest answer rather than a narrowing written to keep the read.
  const refundViewLine = refundView.kind === "silent" ? "" : String(refundView.line ?? "");
  // There was a completion line here: "X of this order has been refunded to your payment method",
  // gated on `!refundGoesBackByHand && !refundStateUnconfirmed && refundInFlight(...)`. It could
  // never print. `refundInFlight` accepts exactly manual_pending, pending, manual and unverified;
  // the hand family covers the first two and `refundStateUnconfirmed` the other two, so every state
  // the line needed was caught by one of its own guards, and the three `!refundFinishLine`
  // conditions below were permanently true.
  //
  // It is removed rather than given a state to print on, because the gate it sat behind is the
  // in-flight gate and "has been refunded to your payment method" describes a completed refund.
  // In flight is exactly when the money has not gone back, so the sentence was on the wrong arm
  // rather than missing a state. A completion sentence for a partial settlement belongs on a
  // settled arm; if one is wanted there it is a new line written for that arm.
  //
  // Neither #2210 nor #2215 caused this - the line was unreachable before both.
  const terminalState = order?.state ? isTerminalHeadline(order.state.headline) : false;
  // The page's one lifecycle reading, and the value the two delivery guards below use. The log's
  // ending comes first because it is the only thing that can say an order was cancelled while its
  // delivery column still holds the parcel's last step - a provider webhook settling money after a
  // cancellation writes the status column again and leaves the delivery one where it was. The
  // columns answer only when the row has no log to fold, which is the legacy population the axis
  // keeps its status-column arm for.
  //
  // What this replaces: both guards below tested `deliveryStatus !== "Cancelled"`, a lifecycle word
  // compared against a delivery column that no writer ever puts it in, so the guard never fired and
  // a cancelled order kept "this order is past the date it was promised" under its own cancellation.
  const orderAxis = order
    ? order.state?.axis ?? orderAxisOf({ status: order.status, deliveryStatus: order.deliveryStatus })
    : null;
  const orderEnded = orderAxis === "cancelled" || orderAxis === "closed_unpaid";
  // Whether the promise this order carries has already run out, with the parcel not here and
  // the order not over. The card used to print "Estimated delivery: 7 Dec" and a present-tense
  // sentence under it with nothing saying the date had gone by: a reassurance the page's own
  // date had contradicted. The clock is read here rather than in the fold, because the fold is
  // a function of the log and has to answer the same thing on every replay.
  // The end of the day the card prints, not the stored instant. Estimates are written at
  // midday UTC, so comparing the instant told a buyer at 17:00 Cairo that a promise for today
  // had already gone by - the same mistake `caseWindowClosesAt` documents one screen over:
  // "a day is a day, so the window shuts at the end of that day rather than at the instant the
  // storage convention happened to produce". The zone comes from day-window.ts, never a +2.
  const estimatePassed =
    Boolean(order?.estimatedDeliveryAt) &&
    businessDayWindow(new Date(order.estimatedDeliveryAt as string), MARKETPLACE_TIME_ZONE).end.getTime() <
      Date.now();
  const parcelMoving =
    order?.deliveryStatus === "Shipped" || order?.deliveryStatus === "Out for Delivery";
  const foldedStep = order.state?.deliveryStatus;
  const unshippedStep = (step: unknown) => step === "Ordered" || step === "Packed";
  // The unshipped arm needs a record that actually says the parcel has not left: the column, or
  // the fold. A null column is the absence of a record, not a record of absence - on that row the
  // box above this line prints "We cannot show this order's status", and "the shop has not shipped
  // it yet" is a shipping fact the page has just said it cannot produce. Same sentence the strip's
  // bucket rests on: absence of a record is not a record of absence.
  const unshippedRecorded = unshippedStep(order?.deliveryStatus) || unshippedStep(foldedStep);
  const lateLine =
    estimatePassed &&
    !terminalState &&
    !orderEnded &&
    order?.deliveryStatus !== "Delivered"
      ? parcelMoving
        ? "This order is past the date it was promised. The parcel is with the carrier."
        : unshippedRecorded
          ? "This order is past the date it was promised, and the shop has not shipped it yet."
          : null
      : null;
  // The missed estimate is the buyer's current status when an ordinary parcel is
  // still unshipped. Don't let that clock replace a refund, problem, or payment
  // decision, or claim an unshipped step when either record says it moved.
  const lateUnshippedHeadline = Boolean(lateLine) && unshippedStep(foldedStep) &&
    (order.deliveryStatus == null || unshippedStep(order.deliveryStatus)) &&
    (order.state.headline === "placed" || order.state.headline === "packed") &&
    order.state.moneyState === "paid" && !order.state.problemResolved && !order.state.problemOpen &&
    ((order.state.headline === "placed" && orderHeadline.label === "Order placed") ||
      (order.state.headline === "packed" && orderHeadline.label === "Packed")) &&
    moneyOutcome.kind !== "taken_back_by_bank" && moneyOutcome.kind !== "disputed_open";
  const headlineSentence = lateUnshippedHeadline
    ? "This order is past its estimated delivery date and has not shipped yet."
    : sameSentenceKey && !sameStatement
      ? // The block prints this same statement with the figure in it; two copies on one screen is
        // two voices for one fact, and the one with the figure is the one that answers the buyer.
        // When the words are identical the block stands down instead and this line keeps printing.
        ""
      // The partial arm serves a state-only form beside the sentence, because this page prints the
      // settled and total figures in its money block. Saying them again in the status line is the
      // second vocabulary row 2271 was filed about; a surface without the block keeps the sentence.
      : orderHeadline.stateSentence ?? orderHeadline.sentence;
  // The two dates the window gives, and the 180-day limit when it gives none: the server
  // answers them from the same rule the case route refuses on, so this page cannot name a
  // day the app would not honour, and it omits them for a used window or an unknown read.
  const caseDeadlineLine =
    caseClosesAt ? (
      <p className="mt-2 text-sm text-gray-700">
        {new Date(caseClosesAt).getTime() < Date.now()
          ? `The last day to open one was ${buyerDay(caseClosesAt)}.`
          : `The last day to open one is ${buyerDay(caseClosesAt)}.`}
      </p>
    ) : refundLimitAt ? (
      // No claim about the delivery date. The server nulls closesAt for two different reasons -
      // a window already spent, and a window the rule cannot count - and this line used to say
      // the second one on both, so a delivered order read "This order has no delivery date to
      // count a window from" three lines under a box saying it was delivered. What is true
      // whichever reason it is: the 180-day limit is the date, and it is the server's.
      <p className="mt-2 text-sm text-gray-700">
        {new Date(refundLimitAt).getTime() < Date.now()
          ? `A case could be opened until ${buyerDay(refundLimitAt)}, 180 days after you ordered.`
          : `A case can be opened until ${buyerDay(refundLimitAt)}, 180 days after you ordered.`}
      </p>
    ) : null;
  // The third state the block has to answer: nothing delivered, no estimate, nothing asked.
  // The 180-day clock from the order's own date is running and the block below renders
  // neither a deadline nor a control there, because both of its conditions require
  // "Delivered". What the buyer can do in this state is ask the seller - the not-received
  // case is refused without a delivery date (cases.ts:893) - so the block says the date and
  // offers that, rather than a deadline with a button the route would refuse.
  // Whether the window is what closed the case route, which is the page's arm to name: the deadline
  // is the page's to compute, and the server's refusal is about the order's own state instead.
  const caseWindowClosed = Boolean(caseClosesAt) && new Date(String(caseClosesAt)).getTime() < Date.now();
  // The second clock the case route refuses on, and the one this page did not test: past the
  // 180-day refund limit no case can end in a refund, whatever the return window says
  // (case-rules.ts, past_refund_limit). The deadline line above already carries that date in its
  // own past tense, so the two clocks are joined only where the page's answer is the same one:
  // the line above says it, and this arm adds nothing.
  const caseLimitSpent =
    Boolean(refundLimitAt) && new Date(String(refundLimitAt)).getTime() < Date.now();
  const caseClockSpent = caseWindowClosed || caseLimitSpent;
  const canMessageSeller =
    !hasSupportLink &&
    supportAction !== "unknown" &&
    !awaitingReceiptConfirm &&
    !canReportProblem &&
    Boolean(refundLimitAt);
  // The line for that state: it says what the buyer can still do, and it names no date,
  // because messaging has none. `createHelpRequest` refuses on the order's own state -
  // cancelled, disputed, refunded, owed - and never reads the window, so "you can message the
  // seller until <date>" would invent a deadline the enabled button under it does not have,
  // and once that date passed the sentence and the button would disagree about the same act.
  // The verb is still the button's verb: "raise a problem" is our word for a case, and the
  // case route refuses one in this state.
  const sellerDeadlineLine = canMessageSeller ? (
    <p className="mt-2 w-full text-sm text-gray-700">
      You can message the seller about this order at any time.
    </p>
  ) : null;
  // The arm with a date on the row and no refusal to print. The sentence it used to get said the
  // order had no delivery date, on an order printing one four lines above. What is true there is
  // the rule the case route applies to a not-received claim: the unlock is the later of the ask's
  // 48 hours and the promise (case-rules.ts caseUnlockAt). The sentence names both, and claims
  // nothing about whether the parcel has moved - a null status is the absence of a record, not a
  // record of absence, so "has not shipped" would be a fact this page cannot produce.
  const deliveryDateCaseLine = order?.estimatedDeliveryAt
    ? `A case for a parcel that never arrived opens 48 hours after you message the seller, or on ${formatDay(
        order.estimatedDeliveryAt,
      )}, whichever is later.`
    : null;
  // A delivery problem already reported is the banner below's to state, and it states it in full.
  const deliveryProblemReported = Boolean(order?.deliveryDisputedAt);

  // The payment block speaks from the log when the order has one, and says nothing
  // when the state has no sentence for it - the status headline and the refund line
  // have already answered in those states. Without a log it keeps the column, which
  // is the only truth an order without a history has.
  // Money arrived at some point in every money state except unpaid, so the figure is
  // labelled from the log rather than from the column's `status === "Paid"`.
  const moneyArrived = order?.state
    ? order.state.moneyState !== "unpaid"
    : paid;
  // A row with no log has two sentences about its money and no third: the payment line and
  // the refund line. "Paid" above a refund line saying the money came back is two answers to
  // one question, and it was the shape this page kept on every order without a history. So
  // when the refund view has something to say, the payment line says its word - the label
  // off the same function the refund block calls (refundLabelFor), so the two cannot drift:
  // there is no second vocabulary here to edit, and changing either sentence moves both.
  // The word only replaces a claim about the money, and the rule for which word that is lives
  // in refund-status.ts, shared with the orders list: "Paid" is the claim, "Cancelled" is a
  // fact about the order, and a failed refund leaves the money where it was.
  const columnPaymentWord = orderStatusLabel(order.status);
  const refundWord = order
    ? refundWordInsteadOfPaid({ ...order, state: order.state ?? null }, columnPaymentWord)
    : null;
  // The whole block, from the one window: five lines and one sentence, chosen together.
  //
  // Every figure and every label here comes out of `buyerMoneyBlockOf`, which switches once over
  // `refundView.kind` and returns the lines and the sentence from the same arm. This page used to
  // choose the label over a figure here and the sentence beside it three places further down, from
  // different inputs, which is how one screen came to print "Total Paid 500.00 EGP" directly over
  // "The refund has been issued to your payment method".
  //
  // The window is the value derived above, once: `refundViewOf` over the row's own refund columns.
  // Nothing here reads a refund figure off the fold - `moneyState` is passed for the one rule that
  // needs it, a null commitment that must not print as a zero, and the comment on that line in the
  // module says why the column and not the projection answers the rest.
  // Whether the payment sentence actually renders above the block. One expression, used by the
  // render and by the block: the cash instruction is a sentence the payment line can already be
  // printing, and the block's fourth line is the same fact with the same figure - two copies of it
  // on one screen is the duplicate this whole cut is about, arriving from the other side.
  const paymentLinePrints =
    paymentLine !== null &&
    !sameStatement &&
    (!lateUnshippedHeadline || paymentLine !== PAYMENT_LINE.paidInProgress);
  const moneyBlock = order
    ? buyerMoneyBlockOf(
        {
          total: order.total,
          paymentMethod: order.paymentMethod,
          refundStatus: refundStatusInForceValue,
          // The order's own column, which is the other half of the disagreement: `refundStatus` above
          // is the state in force, and a block asked to suppress a figure has to see both records.
          orderRefundStatus: orderRefundStatus,
          // The commitment and the money that moved, both off the row: `refundedMinor` is what a
          // decision or a hand payout put on the order, `refundSettledMinor` what actually left.
          refundedMinor: order.refundedMinor ?? null,
          refundSettledMinor: order.refundSettledMinor ?? null,
          moneyState: order.state?.moneyState ?? null,
          // The mark from both homes. The page read neither: `refundUnattributedAt` was not in the
          // block's row and the fold's `unattributedAt` was not asked for, so an order whose refund
          // moved with no amount recorded printed nothing about it at all - not the figure, which it
          // cannot know, and not the fact, which it can.
          refundUnattributed: refundUnattributedOf({
            refundUnattributedAt: order.refundUnattributedAt ?? null,
            state: order.state ?? null,
          }),
          // A live case moves the remainder's word from "Remaining" to "Still with the shop": the
          // money is not late, it is with the shop while the case is open, and that is the only
          // place on the page that answers "when".
          caseState: support.caseState ?? null,
          // The case's own refund state, for the card order whose column is blank and whose refund
          // the case holds. The block reads it only where the order's column carries nothing.
          caseRefundStatus: caseRefundStatus ?? null,
          // Did this order ever take money. The fold answers it when the order has a log and the
          // status column when it does not - the same split `orderTotalLabel` documents.
          paid: moneyArrived,
          // The cash a delivery buyer still hands over, from the selector that already carries the
          // parcel's state and answers null when nothing is owed. Suppressed where the payment
          // sentence above the block is already that same instruction: the block's line would be
          // the same sentence with the same figure, printed twice.
          cashOwed: paymentLineKey === "cash_instruction" && paymentLinePrints ? null : cashOwedLine,
        },
        refundView,
      )
    : { lines: [] as BuyerMoneyLine[], sentence: null };
  // The status block's last job: not saying what the money block already says. The fold's own
  // refund line states the amount that came back, and on the hand-payout and part-refund shapes
  // the block below prints that same amount as a figure - "Refund owed 30.00 EGP" under a line
  // reading "30.00 EGP of 80.00 EGP has been refunded", which is not only a duplicate but a
  // contradiction on the row whose label says the money is owed (row 2271).
  //
  // Scoped by the arm that produced the status line, not by an exemption list. The drop is right
  // only where the status line is the state form - where the line itself is telling the buyer what
  // the money is doing, so the block underneath owns the numbers. On every other arm the status
  // line is a different fact (the cancellation cause, the delivery step) and the fold's refund line
  // is the only place the refund appears above the block, so it stays. Two landed cases hold that
  // sentence on the cancelled arm; an "except cancelled" rule would answer this arm and leave the
  // next one to ask the same question again.
  const statusLineIsStateForm =
    orderHeadline.stateSentence !== undefined && headlineSentence === orderHeadline.stateSentence;
  const blockRefundFigures = moneyBlock.lines.filter(
    (line) => line.kind === "returned" || line.kind === "owed",
  );
  // What this instrument cannot see, named so nobody trusts it further than it goes: the test is a
  // substring match on a formatted figure, so a fold line stating a different quantity that formats
  // to the same string as a block figure would be dropped silently. No line order-state emits today
  // can do that, and neither of us could construct one - but the match cannot tell "the same amount"
  // from "the same text", and a future line that could would lose its sentence without a red.
  const restatesABlockFigure = (line: string): boolean =>
    statusLineIsStateForm &&
    blockRefundFigures.some((figure) => figure.value !== "" && line.includes(figure.value));

  // Whether a paragraph stating the refund prints below, in any of the five shapes this block has:
  // the card case's sentence, the cash order's, the block's own sentence, the caveat under a partial
  // refund, and the refusal's `Case decision:` framing. One expression, read by the payment line
  // above and by the paragraphs themselves, because they answer one question - is this page saying
  // something about the money besides the block's figures.
  //
  // The payment line used to print the refund's own word on these rows too, so a refunded order read
  // "Payment Status: Refunded" directly above a "Refund:" paragraph carrying the same word: one
  // fact twice, once under a label promising a status. It prints only where nothing below states
  // the refund, which is the rows where that word is the page's only money sentence.
  //
  // The refusal is in the union rather than left out because of the refund view's word: a
  // `manual_refused` row renders no `Refund:` paragraph at all - its sentence sits under `Case
  // decision:` - so a union built from the four `Refund:` gates alone would let the payment line
  // print the refund word beside that framing, and suppressing on the view's word alone would leave
  // the page saying nothing about the money anywhere.
  const refundLinePrints =
    // 1. the card case's own sentence
    (Boolean(cardCaseRefundLine) &&
      !stateCarriesMoneyFact(order?.state) &&
      cardCaseRefundLine !== refundViewLine &&
      refundView.kind !== "settled" &&
      refundView.kind !== "partial" &&
      refundView.kind !== "failed" &&
      moneyBlock.sentence === null) ||
    // 2. the cash order's sentence
    (!replacesRefusal && !stateCarriesMoneyFact(order?.state) && Boolean(cashRefundLine)) ||
    // 3. the block's one sentence
    ((replacesRefusal || !stateCarriesMoneyFact(order?.state)) &&
      moneyBlock.sentence !== null &&
      refundView.kind !== "refused" &&
      !stateAlreadySaysTheFailure &&
      moneyBlock.sentence !== orderHeadline.sentence &&
      !restatesABlockFigure(moneyBlock.sentence)) ||
    // 4. the caveat under a partial refund
    (!stateAlreadySaysTheFailure && Boolean(refundCaveat)) ||
    // 5. the refusal's own framing
    (refundView.kind === "refused" && moneyBlock.sentence !== null);

  return (
    <div
      data-testid="order-page"
      className="max-w-5xl mx-auto px-4 pt-10"
      // The fixed scroll-to-top control covers the band from 6rem to 9rem above the bottom edge of
      // the viewport, 3rem wide, and this page's last row can come to rest under it: at 390 the
      // price "1,550.00 EGP" sat at x238-x353, y687-y743 while the control sat at x318-x366,
      // y700-y748, over the currency. The page reserves the band - the control's height plus its
      // offset, and a rem more so the row is not merely touching it - rather than moving, hiding or
      // fading a control people use. It is reserved at every height, because the condition is
      // removed rather than adjusted for one phone.
      //
      // Reserved in rem, and as a rem string, because the control's own classes are rem: the two
      // scale together at whatever root the reader has. A constant number of pixels is right only at
      // the 16px default - 160 there, and the same 160 against a control that has grown to 180 at a
      // 20px root - which is the overlap this reservation exists to prevent.
      style={{ paddingBottom: `${SCROLL_TO_TOP_BAND_REM + SCROLL_TO_TOP_CLEARANCE_REM}rem` }}
    >
      <OrderIdLine order={order} />
      {/* One status line, then the sentences the fold's state produces. The five
          step bar that used to stand here mapped one column onto five strings and
          fell back to a stand-in word for anything else, which matched no step, so
          every dot drew grey with nothing marked. A sentence cannot draw a wrong
          bar, and it says the same thing when the state is unknown. */}
      <div data-testid="status-block" className="my-4 rounded-lg border border-gray-200 p-4">
        <p className="text-lg font-semibold text-gray-900">
          {orderHeadline.label}
        </p>
        {headlineSentence && (
          <p data-testid="order-headline-sentence" className="mt-1 text-sm text-gray-700">{headlineSentence}</p>
        )}
        {!lateUnshippedHeadline && specificStatusLine && <p className="mt-2 text-sm text-gray-600">{specificStatusLine}</p>}
        {statusView?.lines.filter((line) => line !== orderHeadline.sentence && !restatesABlockFigure(line)).map((line) => (
          <p key={line} className="mt-2 text-sm text-gray-600">
            {line}
          </p>
        ))}
      </div>
      {/* The one fact the state's own sentences cannot carry: the date has passed. It sits
          outside the status box on purpose. It is a statement about the calendar rather than
          about the order's state, and it is the most actionable sentence on the page, so it
          must not read as a footnote inside a box whose job is to say how much the page knows
          - on a legacy row the box used to open by disclaiming knowledge and then print this
          line from the row's own column, which is one answer too many in one box. It says
          what is true of the parcel now instead of promising a new date in place of the
          missed one. */}
      {lateLine && !lateUnshippedHeadline ? (
        <p data-testid="status-late" className="mb-4 text-sm font-medium text-amber-700">
          {lateLine}
        </p>
      ) : null}
      {order?.estimatedDeliveryAt &&
      !terminalState &&
      !orderEnded &&
      order?.deliveryStatus !== "Delivered" ? (
        // The date the seller promised when they shipped. Written on the order,
        // so the buyer can hold the promise rather than guess at it - but only
        // while the order is on its way (row 520).
        //
        // Delivered: the promise has been kept, and printing it under a stepper
        // that already says Delivered reads as though the parcel is still coming.
        //
        // Cancelled: nothing in the repo clears `estimatedDeliveryAt` - its only
        // writer is the ship step - and both cancel paths write `deliveryStatus`
        // "Cancelled" and leave the estimate in place: the dispute resolution and
        // the case-decision cancel, whose claim matches the order's own
        // deliveryStatus so it accepts a shipped order. A cancelled order would
        // otherwise print "Cancelled", a refund line, and a delivery promise for
        // a parcel that is not coming.
        //
        // "Returned" is deliberately not here: nothing in apps or packages writes
        // it, so it is not a live state to guard against.
        <p className="mb-4 text-sm text-gray-700">
          {estimatePassed ? "Estimated delivery was" : "Estimated delivery:"}{" "}
          <span className="font-medium">
            {formatDay(order.estimatedDeliveryAt)}
          </span>
        </p>
      ) : null}
      {(awaitingReceiptConfirm || canReportProblem || canMessageSeller) && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          {awaitingReceiptConfirm && (
          <button
            onClick={handleConfirmReceived}
            disabled={confirming || disputing}
            className="flex items-center gap-2 px-4 py-2 bg-green-50 text-green-700 border border-green-200 rounded-lg hover:bg-green-100 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {confirming && <Loader2 className="w-4 h-4 animate-spin" />}
            {confirming ? "Confirming..." : "Received the order"}
          </button>
          )}
          {canReportProblem && (
          <button
            onClick={() => setHelpForm({ type: "", message: "" })}
            disabled={confirming || disputing}
            className="flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg hover:bg-amber-100 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {disputing && <Loader2 className="w-4 h-4 animate-spin" />}
            {disputing ? "Reporting..." : goodsInHand ? "There's a problem" : "It hasn't arrived"}
          </button>
          )}
          {!awaitingReceiptConfirm && order?.deliveryConfirmedAt ? (
            // The record, on the page of the person it costs. An admin can now record this on the
            // buyer's behalf after a call, and a wrong record has to be visible to the buyer rather
            // than sitting in an admin log they cannot read - so the date is printed where they
            // already look for the parcel.
            <p className="text-xs text-gray-500 w-full" data-testid="receipt-recorded">
              We have a record that this order was received, on{" "}
              {new Date(order.deliveryConfirmedAt).toLocaleDateString("en-GB", {
                day: "numeric",
                month: "short",
                year: "numeric",
              })}
              . If that is not right, report a problem with the order.
            </p>
          ) : null}
          {awaitingReceiptConfirm && (
          <p className="text-xs text-gray-500 w-full">
            {cashOrder
              ? "Confirming tells us the order arrived and that you paid the courier. If you do nothing, the order is marked as received automatically 7 days after delivery."
              : order?.shopPaidAt
                ? `Confirming tells us the order arrived, and it starts the shop's payment. If you do nothing, the shop is paid on ${formatDay(order.shopPaidAt)}.`
                : "Confirming tells us the order arrived, and it starts the shop's payment. If you do nothing, the shop is paid on our usual schedule."}
          </p>
          )}
          {/* The window's last day, drawn where the two actions are. Both render sites
              below need a request or an open form, so on the state that most needs the
              date - delivered, nothing asked, nothing open - the sentence was computed
              and printed nowhere. It is the pre-ask copy only: the block below draws it
              once a request exists, and the form draws its own while it is open, so the
              buyer reads one date and never two. Never on an unknown read: the date the
              server could not send is not a date this page may invent. */}
          {!helpForm && !hasSupportLink && supportAction !== "unknown" && (!canMessageSeller || caseClockSpent) && caseDeadlineLine}
          {!helpForm && canMessageSeller && (
            <>
              {sellerDeadlineLine}
              <button
                onClick={() => setHelpForm({ type: "not_received", message: "" })}
                disabled={confirming || disputing}
                className="flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg hover:bg-amber-100 transition-colors text-sm font-medium disabled:opacity-50"
              >
                Message the seller
              </button>
              {/* Why this is a message and not a case, one arm per reason the buyer is on it. The
                  refusal is the service's own words when it sends one - cancelled, disputed, owed,
                  refunded - so the sentence and the route that would refuse come from one function.
                  A spent clock (the return window, or the 180-day limit past it) is the deadline
                  line above, which says the date in the past tense; a reason here would name a
                  second one. A reported delivery problem is the banner below's. What is left is the
                  delivery date: named when the row has one, and its absence named only on the row
                  that has none, which is the one state the old sentence was ever true in. */}
              {support.reasonSentence ? (
                <p className="w-full text-xs text-gray-500">{support.reasonSentence}</p>
              ) : caseClockSpent || deliveryProblemReported ? null : deliveryDateCaseLine ? (
                <p className="w-full text-xs text-gray-500">{deliveryDateCaseLine}</p>
              ) : (
                <p className="w-full text-xs text-gray-500">
                  A case cannot open until this order has a delivery date, so the seller is who to
                  ask about it.
                </p>
              )}
            </>
          )}
        </div>
      )}
      {/* The stamp is the whole gate, and it is the server's fact: `resolveDeliveryDispute` writes
          `deliveryDisputedAt: null` on both arms, so a banner drawn on the stamp alone cannot outlive
          the decision. It used to be gated on `isPendingCod` as well, which drew nothing at all on a
          card order - the buyer reported a problem and the page said nothing about it. No status word
          belongs in this gate: that is the term that drifted away from the server the first time. */}
      {order?.deliveryDisputedAt && (
        <div className="mb-4 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-4 py-2">
          You reported a problem with this delivery. {disputePromise}
        </div>
      )}
      {order && (
        <div className="mb-4">
          {hasSupportLink ? (
            // The case screen reads the same order, so the link only appears once
            // there is something there: an ask, or a case opened from it.
            <div>
              {caseStateSentence && (
                <p className="text-sm text-gray-700">{caseStateSentence}</p>
              )}
              <Link
                href={`/order/${orderId}/case`}
                className="inline-flex items-center gap-2 px-4 py-2 bg-gray-50 text-gray-700 border border-gray-200 rounded-lg hover:bg-gray-100 transition-colors text-sm font-medium"
              >
                {supportAction === "view_case" ? "See your case" : "See your request"}
              </Link>
              {support.sellerNotifiedAt ? (
                // Both halves are on the request row and both are true: the notice
                // was written, and the unlock date is the one the case route reads.
                <p className="mt-2 text-sm text-gray-700">
                  The seller has been told.
                  {/* The date is printed only while it is still ahead: a stored
                      date in the past would promise an unlock that already went,
                      and the case page says why the case cannot open instead. */}
                  {support.caseUnlockedAt &&
                  new Date(support.caseUnlockedAt).getTime() > Date.now()
                    // In the buyer's zone, because this instant is not day-normalized: it
                    // is the ask's own hour plus the seller's 48, so an ask at 22:30Z unlocks
                    // at 22:30Z two days later, which is the next calendar day in Cairo. Read
                    // in UTC this line named a day the buyer could not act on, and it named a
                    // different day from the case page for the same instant.
                    ? ` A case can open on ${buyerDay(support.caseUnlockedAt)}.`
                    : ""}
                </p>
              ) : null}
              {caseDeadlineLine}
            </div>
          ) : supportAction === "unknown" && !helpForm ? (
            <p className="text-sm text-gray-700">
              We could not check support for this order.{" "}
              <button type="button" onClick={() => setReloadKey((key) => key + 1)} className="underline">
                Try again
              </button>
            </p>
          ) : helpForm && canReportProblem ? (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
              <label className="block text-sm font-medium text-gray-700 mb-2" htmlFor="help-type">
                What went wrong?
              </label>
              <select
                id="help-type"
                value={helpForm.type}
                onChange={(e) => setHelpForm({ ...helpForm, type: e.target.value })}
                className="mb-3 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm"
              >
                {/* No default: the page already says whether the order arrived,
                    and pre-selecting "never arrived" invites a claim that
                    contradicts it. */}
                <option value="">Choose what went wrong</option>
                <option value="not_received">The parcel never arrived</option>
                {/* Only the reasons a buyer can know before the parcel is in their
                    hands. "It arrived damaged" and "not as described" describe a
                    parcel they have opened, and on a shipped order they are a guess
                    about something that has not happened yet - and a case opened on
                    one of them freezes the seller's money for a delay the seller does
                    not control. A not-received claim is offered because it is the one
                    this state is about; the case behind it is refused while the
                    carrier still holds the parcel, so the click becomes the ask. */}
                {goodsInHand ? (
                  <>
                    <option value="damaged">It arrived damaged</option>
                    <option value="not_as_described">It is not as described</option>
                  </>
                ) : null}
                <option value="other">Something else</option>
              </select>
              {/* The list is shorter before the parcel arrives, and a shorter list with no
                  sentence reads as an omission: a buyer looking for "It arrived damaged"
                  finds a list that does not have it and nothing saying why. The two reasons
                  that need the goods are named here instead of offered there, because
                  offering them on a parcel nobody has opened invites the speculative case
                  that freezes the seller's money for a courier's delay. */}
              {goodsInHand ? null : (
                <p className="mb-3 text-xs text-gray-500">
                  Damage and "not as described" open once the parcel arrives.
                </p>
              )}
              <label className="block text-sm font-medium text-gray-700 mb-2" htmlFor="help-message">
                What happened?
              </label>
              <textarea
                id="help-message"
                value={helpForm.message}
                onChange={(e) => setHelpForm({ ...helpForm, message: e.target.value })}
                rows={3}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm"
              />
              {/* The count the route measures by. It says what is still needed rather
                  than only refusing: a buyer who has typed a line and is told "invalid
                  request" does not write it again. */}
              <p
                className={`mt-1 mb-3 text-xs ${
                  helpForm.message.trim().length >= CASE_NOTE_MIN_CHARS ? "text-gray-500" : "text-amber-700"
                }`}
              >
                {helpForm.message.trim().length >= CASE_NOTE_MIN_CHARS
                  ? `${helpForm.message.trim().length} characters. That is enough for the seller to answer.`
                  : `${helpForm.message.trim().length} of ${CASE_NOTE_MIN_CHARS} characters. Say what happened and where, so the seller can answer without asking you first.`}
              </p>
              {/* The counter above speaks about length and nothing speaks about the reason, so a
                  buyer who types first - the natural order for someone describing what went wrong -
                  reads "That is enough for the seller to answer" beside a Send that will not fire,
                  with no sentence anywhere naming what is missing. Send waits on a reason AND on a
                  message long enough to answer, so the line names both in the state where both are
                  missing and only the reason once the message is there - a sentence about one gate
                  written as though it were the only gate is the same fault this panel had. It is
                  text rather than a tooltip: the buyer may be on a phone. */}
              {!helpForm.type ? (
                <p id="help-type-required" className="mb-3 text-xs text-amber-700">
                  {helpForm.message.trim().length < CASE_NOTE_MIN_CHARS
                    ? "Choose what went wrong above and say what happened: Send becomes available once both are there."
                    : "Choose what went wrong above: Send becomes available once a reason is chosen."}
                </p>
              ) : null}
              <div className="flex items-center gap-3">
                <button
                  onClick={submitProblem}
                  aria-describedby={!helpForm.type ? "help-type-required" : undefined}
                  disabled={disputing || !helpForm.type || helpForm.message.trim().length < CASE_NOTE_MIN_CHARS}
                  className="flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg hover:bg-amber-100 transition-colors text-sm font-medium disabled:opacity-50"
                >
                  {disputing && <Loader2 className="w-4 h-4 animate-spin" />}
                  {disputing ? "Sending..." : "Send to the seller"}
                </button>
                <button
                  onClick={() => setHelpForm(null)}
                  disabled={disputing}
                  className="text-sm text-gray-600 underline disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
              {/* Before the ask the window is already running, so the deadline is here too:
                  it is the reason to send the message today rather than next week. */}
              {caseDeadlineLine}
            </div>
          ) : null}
        </div>
      )}
      {canCancel && (
        <div className="mb-4">
          <button
            onClick={handleCancel}
            disabled={cancelling}
            className="flex items-center gap-2 px-4 py-2 bg-red-50 text-red-600 border border-red-200 rounded-lg hover:bg-red-100 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {cancelling ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <XCircle className="w-4 h-4" />
            )}
            {cancelling ? "Cancelling..." : "Cancel Order"}
          </button>
        </div>
      )}
      {decline && (
        <div className="mb-4 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          <p className="font-medium">{decline.line}</p>
          <p className="mt-1">
            We have no record of a payment for this order. You can{" "}
            <Link href="/cart" className="underline">
              try the payment again
            </Link>{" "}
            from your cart
            {/* Row 1184. The promise is only made while it is true: an order under review
                is one a person is deciding about, and nothing automatic closes it, so the
                sentence would be false on exactly the rows that say so. Nothing is written
                in its place - what the buyer should be told instead is a decision that is
                not mine to make. */}
            {decline.closesOnItsOwn ? (
              <>; if you don&apos;t, this order will close on its own.</>
            ) : (
              "."
            )}
          </p>
        </div>
      )}
      <div data-testid="money-block" className="mb-6 space-y-1 text-sm text-gray-700">
        {order?.state ? (
          // The block adds a sentence; it never repeats one. On the states where the
          // status sentence is already the payment answer - a cash order, an order
          // that closed without payment - the same sentence would render twice on one
          // screen, which is two voices for one fact even when both are true.
          // Compared by identity, not by text: the block's cash sentence carries the figure, so a
          // text comparison stopped matching the moment the figure went in and the page printed
          // both. An absent key on either side is not comparable, and not comparable prints both:
          // dropping a sentence because it could not be identified reads as fine and is not.
          //
          // A matching code with the same words is one statement the headline already prints;
          // a matching code with different words is the block's richer copy, which prints while
          // the headline's is suppressed from the same comparison.
          <>
            {paymentLinePrints ? (
              <p>
                <span className="font-semibold">Payment</span>{" "}
                <span className="font-medium">{paymentLine}</span>
              </p>
            ) : null}
          </>
        ) : (
          // One fact, because the other one moved into the block below: the method is line 1's
          // now, on every row, which is what fixed the refunded order that never said how it was
          // paid. What is left here is the status's own money meaning - never its label, which is
          // how a delivered order came to read "Payment Status Delivered".
          <>
            {/* Nothing to say when the block below states the refund: the word here would be the
                same fact under a label promising a status, which is the duplicate this cut removes.
                In braces, because `//` between two tags is not a comment - it is text, and the first
                version of this cut printed these two lines above the payment line on every order. */}
            {!refundLinePrints && (refundWord ?? moneyStatementForStatus(order?.status)) ? (
              <p>
                <span className="font-semibold">Payment Status</span>{" "}
                <span className="text-gray-700 font-medium">
                  {refundWord ?? moneyStatementForStatus(order?.status)}
                </span>
              </p>
            ) : null}
          </>
        )}
        {/* The five lines, in the order that makes each one answer its own question. Line 1
            names the method on every row; line 2 is the money that moved; line 3 is what a
            person still owes; line 4 is what the buyer still hands the courier; line 5 is the
            sentence below. A label is produced inside the case that produced the number, so no
            line can wear another line's word. */}
        {moneyBlock.lines.map((line) =>
          line.kind === "cash" ? (
            <p key={`cash:${line.sentence}`} className="text-gray-700">
              {line.sentence}
            </p>
          ) : (
            <p key={line.kind}>
              <span className="font-semibold">{line.label}</span>{" "}
              <span className="font-medium">{line.value}</span>
              {line.kind === "cost" && line.method ? (
                <span className="text-gray-600"> ({line.method})</span>
              ) : null}
            </p>
          ),
        )}
        {/* Gated on the sentence as well as the kind, because the union above reads this paragraph:
            a refused row with no sentence would otherwise suppress the payment line and print the
            framing with nothing in it. */}
        {refundView.kind === "refused" && moneyBlock.sentence !== null && (
          <p>
            <span className="font-semibold">Case decision:</span>{" "}
            <span className="font-medium">
              {moneyBlock.sentence}{" "}
              {REFUSAL_FOLLOW_UP_LEAD}{" "}
              <Link href={REFUSAL_FOLLOW_UP_HREF} className="text-blue-600 underline whitespace-nowrap">
                {REFUSAL_FOLLOW_UP_LINK}
              </Link>
              .
            </span>
          </p>
        )}
        {/* When the order has a history, the refund line comes from the state above:
            one money sentence, in the place the design puts it. These blocks stay for
            the orders that have no log yet, which is the only case where the order's
            own columns are the whole truth. */}
        {cardCaseRefundLine && !stateCarriesMoneyFact(order?.state) &&
        cardCaseRefundLine !== refundViewLine &&
        // The view's own money sentence wins wherever it exists. The case sentences are written for a
        // row where nothing has moved - "nothing has come back on your payment method yet", "being
        // processed", "still owed" - and beside the view's "200.00 EGP of 500.00 EGP has been
        // refunded" every one of them is false. The view is the one that knows the figure.
        //
        // All three arms that print a sentence, not only the two that print a figure: the failed
        // view renders as the second Refund paragraph below, so leaving it out printed "the money is
        // still owed" and "the automatic refund did not go through" one under the other. A guard
        // that named two of the three arms would be the same shape as reading one source while the
        // fact lives in two.
        refundView.kind !== "settled" && refundView.kind !== "partial" &&
        refundView.kind !== "failed" && moneyBlock.sentence === null && (
          // The one sentence this buyer gets about the money. It used to have a neighbour that
          // claimed the refund was complete; that line could never print and has been removed, so
          // there is nothing here for this sentence to sit beside.
          //
          // Compared with the view's own line, the way every neighbour in this block is. The detail
          // route derives `refundMethod` from the ledger row, so the same row that sets
          // `handPayoutRecorded` is the one that makes the view print the hand-paid sentence - and
          // without this check that row printed it twice, once from the view and once from here.
          //
          // The state's own money line wins where it exists. Every other paragraph in this block is
          // gated on `!stateCarriesMoneyFact`, and this one was not: a row whose fold already
          // carried `refund_unverified` printed the same sentence twice. That row may be
          // unreachable today - the sweep writes the column in the same call as the event - but a
          // page that is right only because no writer happens to produce the row is right by
          // accident, and it leaves this paragraph as the one neighbour that reads differently.
          <p>
            <span className="font-semibold">Refund:</span>{" "}
            <span className="font-medium">{cardCaseRefundLine}</span>
          </p>
        )}
        {/* A lost chargeback is its own fact and gets its own heading.
            It used to appear only inside the refund block: a "Refund:" line with no figure, beside
            "Refunded: None recorded on the order" - two sentences that read as a contradiction, and
            neither of them the number the buyer needs. The two figures are named the way every other
            surface names them (chargeback-close-copy): what the bank took.

            It prints the bank's figure and NOT the shop's loss, and that is deliberate rather than a
            missing half. The shop's loss is the smaller of the bank's figure and what the shop earned
            on this order, so printing it tells the buyer the shop's margin on the sale - a
            commercial figure about somebody else, on a page that belongs to the buyer. The buyer
            already has the fact they need: their bank took the money, which this line states, and
            the label above it says the payment was reversed. Whether the shop's own loss belongs on
            a buyer's page is a decision for the money lane, not a sentence to add here. */}
        {chargebackFacts && chargebackFacts.bankMinor !== null ? (
          <p>
            <span className="font-semibold">Chargeback:</span>{" "}
            <span className="font-medium">{chargebackBankTookLine(chargebackFacts)}</span>
          </p>
        ) : null}
        {!replacesRefusal && !stateCarriesMoneyFact(order?.state) && cashRefundLine ? (
          // A cash order: the case row is the only place its refund is described,
          // and the sentence is the copy module's, not a second one written here.
          <p>
            <span className="font-semibold">Refund:</span>{" "}
            <span className="font-medium">{cashRefundLine}</span>
          </p>
        ) : null}
        {/* The block's one sentence, and the only paragraph on this page that speaks for the
            refund view. It is the sentence the same switch arm produced beside the figures above,
            so it cannot describe a different payment from the one they print. The arms it stands
            down for are named: the refusal has its own framing with the follow-up link, a fold
            line already saying it wins, and a line that restates a figure the block prints is the
            duplicate row 2271 removed. */}
        {(replacesRefusal || !stateCarriesMoneyFact(order?.state)) &&
        moneyBlock.sentence !== null &&
        refundView.kind !== "refused" &&
        !stateAlreadySaysTheFailure &&
        moneyBlock.sentence !== orderHeadline.sentence &&
        !restatesABlockFigure(moneyBlock.sentence) ? (
          <p>
            <span className="font-semibold">Refund:</span>{" "}
            <span className="font-medium">{moneyBlock.sentence}</span>
            {refundView.kind === "status" && refundView.status === "manual" ? (
              <>
                {" "}If you have questions,{" "}
                <Link href="/contact" className="text-blue-600 underline">
                  contact us
                </Link>
                .
              </>
            ) : null}
          </p>
        ) : null}
        {/* The waiting window under a partial refund, when the view carries one: a fact about the
            card rail rather than about the state, and the same string the copy module writes for
            it. It prints only where the sentence above printed, which is why it is inside that
            arm's neighbour rather than behind a second gate of its own. */}
        {(replacesRefusal || !stateCarriesMoneyFact(order?.state)) && moneyBlock.sentence !== null && moneyBlock.note ? (
          <p className="text-xs text-gray-500">{moneyBlock.note}</p>
        ) : null}
        {!stateAlreadySaysTheFailure && refundCaveat && (
          <p>
            <span className="font-semibold">Refund:</span>{" "}
            <span className="font-medium">{refundCaveat}</span>
          </p>
        )}
        {order.discountAmount > 0 && (
          <p>
            <span className="font-semibold">Discount Applied :</span>{" "}
            <span className="text-green-700">
              -{formatEgp(order.discountAmount)}
              {couponNote ? ` (${couponNote})` : ""}
            </span>
          </p>
        )}
        {/* Row 1357: the code the order stores, and the amount it stores. Nothing here reads the
            coupon row's current terms - a code edited after this order would state today's
            percentage beside what yesterday's percentage actually took, which is a false
            statement about this sale. "Terms not recorded" and "no coupon" are different
            sentences, and an order with no code prints nothing at all. */}
        {order.couponCodeUsed && (
          <p>
            <span className="font-semibold">Coupon :</span>{" "}
            <span className="text-blue-700">{order.couponCodeUsed}</span>
          </p>
        )}
        {order.couponCodeUsed && !order.couponTerms && (
          <p className="text-xs text-gray-500">
            This coupon&apos;s terms are not recorded for this order, so its face value is not
            shown - only what it took off.
          </p>
        )}
        <p>
          <span className="font-semibold">Date :</span>{" "}
          {formatDay(order.createdAt)}
        </p>
      </div>
      {order.shippingAddress ? (
        <div className="mb-6 text-sm text-gray-700">
          <h2 className="text-md font-semibold mb-2">Shipping Address</h2>
          {order.shippingAddress.name && <p>{order.shippingAddress.name}</p>}
          {order.shippingAddress.phone && <p>{order.shippingAddress.phone}</p>}
          <p>
            {order.shippingAddress.street}, {order.shippingAddress.city},{" "}
            {order.shippingAddress.country}
          </p>
          {order.shippingAddress.zip && <p>ZIP: {order.shippingAddress.zip}</p>}
        </div>
      ) : order.shippingAddressId ? (
        <div className="mb-6 text-sm text-gray-700">
          <h2 className="text-md font-semibold mb-2">Shipping Address</h2>
          <p className="text-gray-500">Address details not available</p>
        </div>
      ) : null}
<section>
  <h2 className="text-xl font-bold text-gray-800 mb-6">Order Items</h2>
  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
    {order.items.map((item: any) => (
      <div
        key={item.productId}
        className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 flex gap-5 items-start hover:shadow-md transition-shadow duration-200"
      >
        <img
          src={item.product?.images?.[0]?.url || IMAGE_FALLBACK}
          alt={item.product?.title || "Product image"}
          className="w-20 h-20 object-cover rounded-lg border border-gray-300 bg-gray-100 flex-shrink-0"
          onError={onImageError}
        />
        <div className="flex-1 space-y-1">
          <p className="font-semibold text-gray-900">
            {item.product?.title || "Unnamed Product"}
          </p>
          <p className="text-sm text-gray-600">
            Quantity:{" "}
            <span className="font-medium text-gray-800">{item.quantity}</span>
          </p>

          {item.selectedOptions &&
            Object.keys(item.selectedOptions).length > 0 && (
              <div className="flex flex-wrap gap-2 mt-2">
                {Object.entries(item.selectedOptions).map(
                  ([key, value]: [string, any]) =>
                    value && (
                      <span
                        key={key}
                        className="bg-gray-100 text-gray-700 px-2 py-1 rounded-md text-xs font-medium border border-gray-300"
                      >
                        {key}: {value}
                      </span>
                    )
                )}
              </div>
            )}
        </div>
        <div className="text-right">
          <p className="text-lg font-bold text-blue-600">
            {formatEgp(item.price)}
          </p>
        </div>
      </div>
    ))}
  </div>
</section>
    </div>
  );
};

export default page;
