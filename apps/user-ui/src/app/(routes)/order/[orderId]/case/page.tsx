"use client";

// The buyer's side of a case (row 831).
//
// Before this page the buyer had no surface at all: the ask route, the case
// route and the eligibility rules were all real, and nothing in the buyer's app
// called them. Every sentence here is the state machine's own - no promised
// window, no promised outcome, and no button in a case state, because there is
// nothing the buyer can do in one.
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { formatEgp } from "@packages/utils/currency";
import { refundLine, refundStatusOf, type RefundStatus } from "apps/user-ui/src/shared/refund-status";
// The case row's refund words are not the order's, and a cash order has no order
// refund status at all, so the cash money line is read from the copy module that
// owns both vocabularies rather than mapped across here.
import {
  REFUSAL_FOLLOW_UP_HREF,
  REFUSAL_FOLLOW_UP_LEAD,
  REFUSAL_FOLLOW_UP_LINK,
  caseCashRefundLineFor,
  noRefundOrderLine,
  noRefundSentence,
} from "@packages/utils/refund-copy";
import { isCashOnDelivery } from "@packages/utils/payment-method";
// The zone the buyer lives in, named once for the whole app rather than here.
import { BUSINESS_TIME_ZONE } from "@packages/utils/day-window";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import React, { useEffect, useState } from "react";
import { toast } from "react-hot-toast";

type HelpState = {
  helpRequest: any;
  openCase: any;
  canOpenCase: boolean;
  reason: string | null;
  unlockAt: string | null;
  // Written by the server beside the reason, so this page shows the one copy.
  reasonSentence?: string | null;
  // The last day the case window is open on this order (row 221). The server computes
  // it with the same rule that refuses the case, so the date printed here and the date
  // enforced there are one fact.
  closesAt?: string | null;
};

// Every date on this page is a day in the buyer's life, not a day in UTC.
//
// Formatting in UTC printed the wrong day whenever an instant fell between 22:00 and 24:00
// UTC, which is 00:00-02:00 in Cairo: a cap instant of 30 June at 23:30Z is 1 July to the
// buyer reading it, and the page said 30 June while the window was still open, so a buyer
// in Cairo gave up a day they still had. The window's own arm is day-normalized and cannot
// move, but the cap arm and every stored timestamp here can, so the zone is the buyer's.
const dateWords = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: BUSINESS_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  });

// The four states a case can be in, in the words the state machine supports.
// "decided" and "closed" are not the same thing: a decided case has had its
// decision and can still be reopened by an admin, a closed one cannot be moved
// by the buyer at all.
// The decision names its outcome, because "decided" alone tells the buyer
// nothing about what was decided. No amount and no timing: the money's own state
// is read from the refund rows, not from this screen.
const decidedSentence = (
  outcome?: string | null,
  amountMinor?: number | null,
  reasonCode?: string | null
): string => {
  switch (outcome) {
    case "full_refund":
      return "Your case has been decided. The decision is a full refund of this order.";
    case "partial_refund":
      // The amount is part of the decision, not of the refund: naming it claims
      // only what was awarded, and the refund line underneath says whether it has
      // gone, is going, or needs the team.
      return typeof amountMinor === "number"
        ? `Your case has been decided. The decision is a partial refund of ${formatEgp(amountMinor / 100)}.`
        : "Your case has been decided. The decision is a partial refund of this order.";
    case "no_refund":
      // The order page shows this same decision, so it reads the same sentence -
      // and the same reason clause - from the shared copy module. Two screens
      // describing one decision in two voices is how a buyer learns to distrust
      // both.
      return noRefundSentence(reasonCode);
    case "replacement":
      return "Your case has been decided. The decision is a replacement for this order.";
    default:
      return "Your case has been decided.";
  }
};

const caseSentence = (
  status: string,
  outcome?: string | null,
  amountMinor?: number | null,
  reasonCode?: string | null,
  sellerMessagedAt?: string | null
): string => {
  switch (status) {
    case "open":
      return "Your case is open. An admin will look at it before anything is decided.";
    case "awaiting_seller":
      // The seller may already have written, and a buyer reading "we asked the
      // seller for an answer" while the seller is in the chat asking them a
      // question reads it as being ignored. A message is not an answer, so the
      // sentence that says they wrote says that too, and the one that does not
      // know claims nothing either way: it is true whether or not they wrote.
      //
      // The stamp is written only when the message could name one waiting case
      // (a conversation is per pair, not per order), so a buyer with two cases
      // open at the same shop gets the second sentence rather than a claim about
      // a case the message may not be about.
      return sellerMessagedAt
        ? "We have asked the seller for an answer. The seller has written to you in the conversation, and that is a question, not their answer. They have 48 hours to decide."
        : "We have asked the seller for an answer. They have 48 hours to decide, and anything they say in the conversation is a question, not their answer.";
    case "decided":
      return decidedSentence(outcome, amountMinor, reasonCode);
    case "closed":
      // A decided case ends closed, so the state it rests in has to carry the
      // outcome as well as the fact that it is closed.
      return `${decidedSentence(outcome, amountMinor, reasonCode)} This case is closed. Only an admin can reopen it.`;
    default:
      return "This case is with our team.";
  }
};

// Whether the window the server answered with has already closed.
//
// Read from the date, not from the refusal's reason. The rule answers a date whenever one
// can be counted from, so a buyer waiting on a carrier has a deadline running just as much
// as one who can open a case today, and the page must not decide by hand which refusals
// are worth a date. The tense is the only thing the date decides.
const windowHasPassed = (closesAt: string): boolean => new Date(closesAt).getTime() < Date.now();

// The last day the window is open, in the buyer's own terms.
//
// Read from the server's closesAt and never computed here: the number is the rule's own, so
// a change to the window moves this line with it. It prints wherever the rule returns a
// date and nowhere it returns null, which is the rule's own answer to "is there anything to
// count from". A buyer who has already ordered can open this screen days later, so the
// closed window is a sentence with the date in it and not an empty space.
const deadlineLine = (help: HelpState | null): string | null => {
  if (!help?.closesAt) return null;
  const date = dateWords(help.closesAt);
  return windowHasPassed(help.closesAt)
    ? `The last day to open one was ${date}.`
    : `The last day to open one is ${date}.`;
};

const page = () => {
  const params = useParams();
  const orderId = params.orderId as string;

  const [help, setHelp] = useState<HelpState | null>(null);
  const [orderCase, setOrderCase] = useState<any>(null);
  // The order's own refund state, so this screen and the order page cannot read
  // the same money two ways.
  const [order, setOrder] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    axiosInstance
      .get(`/order/api/get-order-details/${orderId}`)
      .then((res) => {
        if (!cancelled) setOrder(res.data?.order ?? null);
      })
      .catch(() => {});
    axiosInstance
      .get(`/order/api/help-request/${orderId}`)
      .then(async (res) => {
        if (cancelled) return;
        const state: HelpState = {
          helpRequest: res.data?.helpRequest ?? null,
          openCase: res.data?.openCase ?? null,
          canOpenCase: Boolean(res.data?.canOpenCase),
          reason: res.data?.reason ?? null,
          unlockAt: res.data?.unlockAt ?? null,
          reasonSentence: res.data?.reasonSentence ?? null,
          closesAt: res.data?.closesAt ?? null,
        };
        setHelp(state);
        // The case is read only when the request says one exists, and its own
        // read is what decides the words: a case that moved on between the two
        // reads is described by the later one.
        // A decided or closed case is not in the route's openCase (that read only
        // matches open and awaiting_seller), but the request carries caseOpenedAt,
        // so the case is fetched from that and the outcome sentences can render.
        if (state.openCase?.id || state.helpRequest?.caseOpenedAt) {
          try {
            const caseRes = await axiosInstance.get(`/order/api/cases/${orderId}`);
            if (!cancelled) setOrderCase(caseRes.data?.case ?? null);
          } catch {
            if (!cancelled) setOrderCase(state.openCase);
          }
        } else if (!cancelled) {
          setOrderCase(null);
        }
      })
      .catch((error: any) => {
        if (cancelled) return;
        const status = error?.response?.status;
        setLoadError(
          status === 401
            ? "Sign in to see this order."
            : status === 403
              ? "This order is not on your account."
              : status === 404
                ? "We could not find this order."
                : "Could not load this order. Try again."
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [orderId, reloadKey]);

  // The order's refund status, and the case's own when the order has none: a cash
  // order never gets one from refundStatusOf, and for cash the money is settled by
  // hand, so its state matters more rather than less.
  const caseRefundStatus = orderCase?.refundStatus;
  const refundState: RefundStatus | null =
    (order ? refundStatusOf(order) : null) ??
    (caseRefundStatus === "refunded" || caseRefundStatus === "pending" || caseRefundStatus === "manual"
      ? caseRefundStatus
      : null);

  // A cash order never gets a refund status of its own - refundStatusOf answers
  // null for one on purpose - so the case row is the only place its money is
  // described. The case row does not speak the order's vocabulary either: it says
  // manual_pending, manual_settled, refunded or failed, and the first two are not
  // values the order can hold. Read through the copy module's own map rather than
  // mapped across, because "manual_pending" is a hand-over that is still owed and
  // "manual_settled" is one that already happened, and the card sentence for
  // either describes a mechanism a cash order never went through.
  const cashRefundLine =
    order && isCashOnDelivery(order.paymentMethod) ? caseCashRefundLineFor(caseRefundStatus) : null;
  const refundSentence: string | null = cashRefundLine ?? (refundState ? refundLine(refundState) : null);

  const openCase = async () => {
    try {
      setOpening(true);
      await axiosInstance.post(`/order/api/cases`, { orderId });
      toast.success("Your case is open.");
      setReloadKey((key) => key + 1);
    } catch (error: any) {
      if (!(error as any)?.__timeoutToastShown) {
        toast.error(error?.response?.data?.message || "Could not open a case. Try again.");
      }
      // A refusal here is the server telling this page its copy of the order is
      // old, so read it again rather than leave a button on a state that moved.
      setReloadKey((key) => key + 1);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        {/* The heading follows the state: before a case exists this is a request. */}
        <h1 className="text-2xl font-semibold text-gray-800">{orderCase ? "Your case" : "Your request"}</h1>
        <Link href={`/order/${orderId}`} className="text-sm text-blue-600 underline">
          Back to the order
        </Link>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading...
        </div>
      ) : loadError ? (
        <p className="text-sm text-red-600">{loadError}</p>
      ) : orderCase ? (
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            {caseSentence(String(orderCase.status), orderCase.decisionOutcome, orderCase.decisionAmountMinor, orderCase.reasonCode, orderCase.sellerMessagedAt)}
            {orderCase.decisionOutcome === "no_refund" ? (
              // A refusal is the one decision that leaves the buyer with nothing to do
              // about it, so it carries the same offer, in the same words and to the
              // same page, as the order page's own refusal line.
              <>
                {" "}
                {REFUSAL_FOLLOW_UP_LEAD}{" "}
                <Link href={REFUSAL_FOLLOW_UP_HREF} className="text-blue-600 underline whitespace-nowrap">
                  {REFUSAL_FOLLOW_UP_LINK}
                </Link>
                .
              </>
            ) : null}
          </p>
          {orderCase.decisionOutcome === "no_refund" && noRefundOrderLine(orderCase.reasonCode) ? (
            // Not printed under every refusal: the reason says what happened to the
            // order, and one of the reasons says it was changed.
            <p className="mt-2 text-sm text-gray-700">{noRefundOrderLine(orderCase.reasonCode)}</p>
          ) : null}
          {orderCase.decidedAt ? (
            <p className="mt-2 text-xs text-gray-500">Decided on {dateWords(orderCase.decidedAt)}.</p>
          ) : null}
          {/* The decision is a fact; whether the money moved is another, and the
              line is the same one the order page prints for the same status. */}
          {orderCase.decisionOutcome && refundSentence ? (
            <p className="mt-2 text-sm text-gray-700">Refund: {refundSentence}</p>
          ) : null}
          {orderCase.openedAt ? (
            <p className="mt-2 text-xs text-gray-500">Opened on {dateWords(orderCase.openedAt)}.</p>
          ) : null}
        </div>
      ) : !help?.helpRequest ? (
        // Nothing has been asked, so there is nothing about cases to say. The
        // order page is where an ask starts.
        <div>
          <p className="text-sm text-gray-700">You have not asked the seller about this order.</p>
          {help?.closesAt ? (
            // Before the ask, the deadline is still running: the buyer who has not
            // messaged the seller yet is the one the date matters most to. The tense is
            // the date's, so a buyer who comes back after it has passed is not told a
            // window is open when it is not.
            <p className="mt-2 text-sm text-gray-700">
              {windowHasPassed(help.closesAt)
                ? `A case could be opened until ${dateWords(help.closesAt)}.`
                : `A case can be opened until ${dateWords(help.closesAt)}.`}
            </p>
          ) : null}
        </div>
      ) : help.canOpenCase ? (
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            The seller has had their window to answer. You can open a case now.
          </p>
          {deadlineLine(help) ? (
            <p className="mt-2 text-sm text-gray-700">{deadlineLine(help)}</p>
          ) : null}
          <button
            onClick={openCase}
            disabled={opening}
            className="mt-3 flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 border border-amber-200 rounded-lg hover:bg-amber-100 transition-colors text-sm font-medium disabled:opacity-50"
          >
            {opening && <Loader2 className="w-4 h-4 animate-spin" />}
            {opening ? "Opening..." : "Open a case"}
          </button>
        </div>
      ) : (
        // Waiting, and the state machine has nothing to promise. The date is
        // printed only when the server says a date is what is being waited for;
        // every other refusal is waiting on something else and gets no date.
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm text-gray-800">
            You asked the seller about this order on {dateWords(help.helpRequest.createdAt)}.
          </p>
          {help.unlockAt ? (
            <p className="mt-2 text-sm text-gray-700">You can open a case on {dateWords(help.unlockAt)}.</p>
          ) : help.reasonSentence ? (
            <p className="mt-2 text-sm text-gray-700">{help.reasonSentence}</p>
          ) : null}
          {deadlineLine(help) ? (
            // Beside the refusal, whatever the refusal is: a buyer waiting on the carrier
            // or on the seller's window has the same deadline running, and the line prints
            // whenever the rule answered a date.
            <p className="mt-2 text-sm text-gray-700">{deadlineLine(help)}</p>
          ) : null}
          {help.helpRequest.sellerFirstReplyAt ? (
            // The answer itself lives in the conversation the notification opened;
            // this page only knows that one was given, and when.
            <p className="mt-2 text-sm text-gray-700">
              The seller answered on {dateWords(help.helpRequest.sellerFirstReplyAt)}.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
};

export default page;
