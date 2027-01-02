"use client";
import { civilDayIn, MARKETPLACE_TIME_ZONE } from "@packages/utils/day-window";
import React, { useEffect, useState } from "react";
import { ArrowLeft, Loader2, CheckCircle2, XCircle } from "lucide-react";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { formatEgp } from "@packages/utils/currency";
import { updateStatusMessage } from "apps/seller-ui/src/shared/utils/update-status-message";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import { isDeadEnd, refusalSentenceOf } from "apps/seller-ui/src/utils/refusal";
import { shortOrderId } from "apps/seller-ui/src/shared/utils/short-order-id";
import { orderPaymentSummary, type OrderPaymentRow } from "apps/seller-ui/src/shared/utils/order-payment-summary";
import { DELIVERY_STEPS, deliveryProgressOf } from "@packages/utils/delivery-status";
import { paidForSeller } from "@packages/utils/money-outcome";
import { sellerCancelledByLine, type DerivedOrderState, type OrderCancellationCause } from "@packages/utils/order-state";
import DeliveryProgress from "packages/ui/components/delivery-progress";
import { IMAGE_FALLBACK, onImageError } from "@packages/utils/image-fallback";
import { formatDay, formatMoment, formatTime } from "@packages/utils/date";
import UncollectedCodCloseCard, {
  type UncollectedCodCloseAnswer,
} from "apps/seller-ui/src/shared/components/uncollected-cod-close";

interface OrderItem {
  productId: string;
  product?: {
    title?: string;
    images?: { url: string }[];
  };
  quantity: number;
  price: number;
  selectedOptions?: Record<string, any>;
}

interface CouponCode {
  public_name: string;
  discountType: string;
  discountValue: number;
}

interface ShippingAddress {
  street: string;
  city: string;
  zip: string;
  country: string;
  name: string;
  phone?: string;
}

interface Order {
  id: string;
  deliveryStatus: string;
  status: string;
  // The order's own state, folded from its history by the order service and sent to every
  // audience. The money block answers "is this paid" and "what state is it in" from here
  // rather than from the columns: apps/seller-service reads no events at all, so this is
  // the only way the seller's page can see the same answer the buyer's page sees.
  //
  // Typed as the fold's own answer, not as a copy of it: a hand-written copy drifted the
  // moment the fold grew a money state the copy did not know, and the page went on
  // compiling against a shape nothing produces.
  state?: DerivedOrderState | null;
  stateKnown?: boolean;
  // Whether this order can be closed as cash that never came, answered by the order service from
  // the same rule the close route enforces: `available` draws the button, `blocked` prints the
  // route's sentence, and `not_this_shape` draws nothing. Absent on an older server.
  uncollectedCodClose?: UncollectedCodCloseAnswer;
  total: number;
  // The delivery charge as copied onto the order at checkout. Printed beside the total because the
  // courier collects both: an order whose row shows only the goods understates what the buyer hands
  // over, and the seller is the person answering the phone when it does not add up.
  shippingFeeMinor?: number | null;
  discountAmount: number;
  couponCode?: CouponCode;
  createdAt: string;
  shippingAddress?: ShippingAddress;
  // A refunded order has had the money taken back, so it is not paid either.
  refundStatus?: string | null;
  refundCaseCloseReason?: OrderPaymentRow["refundCaseCloseReason"];
  // The refund figures, in minor units, read by `orderPaymentSummary` through
  // `netRevenueOf`. The seller's order detail carries them and the other two
  // audiences do not: the buyer's page has its own refund copy and the admin
  // reads the queue.
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundOwedMinor?: number | null;
  refundUnattributedAt?: string | null;
  // Who cancelled, off the `cancelled` event's actor (row 1431). The order service reads it
  // for every audience (orders.ts:4387); the buyer's page has used it since the state module
  // took it, and the seller's page was the one screen that showed a cancelled order and could
  // not say whose cancellation it was.
  cancelledBy?: "buyer" | "seller" | "admin" | "system" | "provider" | null;
  // What that cancellation recorded about the money: true refunded, false a refund that did not
  // go through, null nothing recorded. The sentence for a provider cancellation needs it - the
  // provider closes refunded orders and unpaid ones, and they are not the same story.
  cancelledRefunded?: boolean | null;
  // Why it was cancelled, when the writer recorded a cause (row 2222): a newer checkout replaced
  // the order, an operator closed the shop, the payment never completed, or the cash on a
  // delivered order was never collected. Typed as the module's own vocabulary rather than as a
  // copy of it: the copy was written when there were three causes, and a cause the page cannot
  // name is a cause it cannot pass on to the sentence that would say it.
  cancelledCause?: OrderCancellationCause | null;
  // The date promised to the buyer when this order shipped. The server fills it
  // from the seller's input, or seven days from the moment of shipping when the
  // seller left it empty.
  estimatedDeliveryAt?: string | null;
  // Who set that date: "seller", "admin_override" or "platform_default".
  estimatedDeliverySource?: string | null;
  items: OrderItem[];
}

/**
 * The case on this order, as the seller's own case read answers it.
 *
 * The page said what happened to the money and stopped, so a seller whose order
 * had a case open - including one sitting at awaiting_seller, waiting on that
 * very seller - could not tell from the page they would look at that anything was
 * happening. They could not prepare, and could not tell an admin anything the
 * admin might need. The money block is right and stays; this is the line beside
 * it, and it carries the case's state and the next step rather than its contents:
 * the buyer's photos, the reason and the admin's notes belong to the case, and
 * putting them on an order row is a different decision than this one.
 */
type CaseOnOrder = {
  status: string | null;
  openedAt: string | null;
  adminRequestAt: string | null;
  adminRequestDueAt: string | null;
  sellerAnsweredAt: string | null;
  decidedAt: string | null;
  /**
   * The request this case was opened from: the only id the answer route takes.
   *
   * Required and unique on the row (prisma/schema.prisma, order_cases.helpRequestId), so a
   * case without one cannot exist and no caller has to render for that state. It is typed
   * as present for the same reason the schema says so.
   */
  helpRequestId: string;
};

/**
 * The read's answer, with "there is no case" kept apart from "the read failed".
 *
 * The route answers 404 for an order with no case, which is a fact about the
 * order. Any other failure is not, and printing it as "no case" would be the same
 * defect this line exists to fix, one layer down: a page that says nothing while
 * a case waits on the person reading it.
 */
// `deadEnd` is a different fact from "the read failed": a retry cannot clear it, because the row
// behind it is what is broken, and telling the seller to try again asks for the one action that
// cannot work (the withdrawals panel has made this distinction since it was written; this screen
// printed one sentence for both).
type CaseRead =
  | { kind: "case"; row: CaseOnOrder }
  | { kind: "none" }
  | { kind: "unreadable"; deadEnd: boolean };

/**
 * What to say when a request failed, from the shared reader.
 *
 * Re-exported under this name because `seller-order-page-dead-end-says-so.spec.tsx` imports it from
 * here, and because a page that answered its own failures with its own copy is how five surfaces came
 * to print "Try again in a moment" over a dead end. The rule itself lives in
 * `apps/seller-ui/src/utils/refusal.ts`.
 */
export { refusalSentenceOf };


/**
 * A moment with the month written out.
 *
 * This is an Egyptian marketplace, and "08/12/2026" is 8 December to one reader and
 * 12 August to another. On a deadline that is a seller being told the wrong month for
 * the one thing they have to act on, and on a decision date it reads as a decision
 * that landed four months ago. The month is a word, and the time stays because a
 * deadline is a moment rather than a day.
 *
 * Both halves are the shop's: the day and the clock. The clock used to be read from the
 * device - `date.getHours()` - while the day was already the shop's, so a reader behind
 * the shop was told a moment twenty-four hours from the real one: the fixture case
 * `2026-12-21T22:30:00Z` printed "22 December 2026 at 00:30" in Cairo and "22 December
 * 2026 at 14:30" in Los Angeles. The page's own header read the same instant identically
 * in both, because it formats through the shared readers in `@packages/utils/date`, and
 * the clock half now goes through the same module (`formatTime`) rather than through a
 * second formatter written here.
 */
export const caseMoment = (value: string | null): string | null => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // The day in the shop's own zone, the same constant the buyer's pages use: a device set away
  // from Cairo printed a different day for the same instant near midnight. The clock beside it is
  // the same shop zone now - it goes through `formatTime` above rather than the device's hours -
  // so both halves of the line read the shop's moment, which is what
  // `case-moment-clock-is-the-shops.spec.ts` pins.
  const day = date.toLocaleDateString("en-GB", {
    timeZone: MARKETPLACE_TIME_ZONE,
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return `${day} at ${formatTime(value)}`;
};

// What the money block's colour is allowed to say, chosen per state rather than
// fallen out of a predicate (row 1222). A completed refund is a closed state,
// not an alarm: amber there put a finished refund in the same colour as one that
// has not been sent. Green stays for money that arrived and stayed.
const STATUS_TONE_CLASS = {
  paid: "text-green-600",
  closed: "text-gray-700",
  attention: "text-yellow-600",
} as const;

const Toast = ({
  message,
  type,
  onClose,
}: {
  message: string;
  type: "success" | "error";
  onClose: () => void;
}) => (
  <div
    className={`fixed top-6 right-6 z-50 px-6 py-3 rounded-2xl shadow-lg flex items-center gap-2 text-white border ${
      type === "success" ? "bg-green-600 border-green-500" : "bg-red-600 border-red-500"
    }`}
    role="alert"
  >
    {type === "success" ? (
      <CheckCircle2 className="w-5 h-5" />
    ) : (
      <XCircle className="w-5 h-5" />
    )}
    <span className="font-[Work Sans]">{message}</span>
    <button
      className="ml-4 text-white/80 hover:text-white rounded-full w-6 h-6 flex items-center justify-center hover:bg-white/20 transition-colors"
      onClick={onClose}
      aria-label="Close notification"
    >
      ×
    </button>
  </div>
);

const Page = () => {
  const params = useParams();
  const orderId = params.id as string;

  const [order, setOrder] = useState<Order | null>(null);
  // Paid is the only status that has had the money, and a refunded order has had
  // it taken back, so neither a cash order waiting for the cash nor a refunded
  // one may wear the word. Keyed on the status rather than on pending_payment, so
  // a status added later cannot start claiming it.
  // The fold's money state, where the order has a history. The column predicate this
  // replaces said "Paid and no refund status", and the lost-chargeback close clears the
  // refund status while leaving the status Paid - so it answered "paid" on an order the
  // bank had taken the money from. A row with no log keeps the column answer, because
  // there is nothing to fold.
  // The fold answers what this order's writers did, and a refund that moved with no event behind it
  // leaves it saying `unpaid` on a row whose own column records money that went back - so an order
  // the buyer paid, with part of it returned, read here as never paid. The columns answer the other
  // question, and they are read only where the fold is silent and the mark does not forbid it:
  // `refundUnattributedAt` means nobody knows whether that money moved, so it blocks the column.
  // The three money columns are stated rather than left to the spread, the same way the money
  // summary below states them: `paidForSeller` requires them, so a select that missed a column is a
  // compile error instead of a zero, and `?? null` is the value the reader read from an absent
  // field before. Spreading the row satisfied the call with optional keys and hid exactly that.
  const paid = order?.stateKnown && order.state
    ? paidForSeller({
        ...order.state,
        ...order,
        refundedMinor: order.refundedMinor ?? null,
        refundSettledMinor: order.refundSettledMinor ?? null,
        refundUnattributedAt: order.refundUnattributedAt ?? null,
      })
    : order?.status === "Paid" && !order?.refundStatus;
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState(false);
  // What the seller promises the buyer when the order ships. Empty means the
  // server promises seven days from that moment.
  const [estimatedDelivery, setEstimatedDelivery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    type: "success" | "error";
  } | null>(null);
  // Null until the case read answers: the line renders from this and never from
  // "the order loaded, so there is no case".
  const [caseRead, setCaseRead] = useState<CaseRead | null>(null);
  const [answeringCase, setAnsweringCase] = useState(false);
  const [closingUncollected, setClosingUncollected] = useState(false);
  const router = useRouter();

  const fetchOrder = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await axiosInstance.get(
        `/order/api/get-order-details/${orderId}`
      );
      setOrder(res.data.order);
    } catch {
      setError("Failed to fetch order details.");
      setOrder(null);
    } finally {
      setLoading(false);
    }
  };

  const handleStatusChange = async (
    e: React.ChangeEvent<HTMLSelectElement>
  ) => {
    const newStatus = e.target.value;
    setUpdating(true);
    setError(null);
    try {
      await axiosInstance.put(`/order/api/update-status/${order?.id}`, {
        deliveryStatus: newStatus,
        ...(newStatus === "Shipped" && estimatedDelivery
          ? { estimatedDeliveryAt: estimatedDelivery }
          : {}),
      });
      await fetchOrder();
      setToast({ message: "Status updated successfully!", type: "success" });
    } catch (err) {
      // A refusal from the route names the step the order is at and the one it can
      // move to, so it is shown. A 5xx or a request that never answered keeps the
      // plain sentence instead of telling a seller the server broke.
      setToast({ message: updateStatusMessage(err), type: "error" });
    } finally {
      setUpdating(false);
    }
  };

  /**
   * Close a delivered cash order whose cash never came.
   *
   * The reason travels with it because it is the only record of what happened to the cash: the
   * route refuses an empty one, and the button stays shut until there is something to send. The
   * order is re-read afterwards rather than patched in place, because the close writes an event
   * the page's state line is folded from, and a page that guessed the new state would be showing
   * its own arithmetic beside a server answer.
   */
  const closeUncollectedCod = async (reason: string) => {
    if (!order?.id) return;
    setClosingUncollected(true);
    try {
      await axiosInstance.post(`/order/api/seller/close-uncollected-cod/${order.id}`, { reason });
      await fetchOrder();
      setToast({ message: "The order is closed. Nothing was charged for it.", type: "success" });
    } catch (err: any) {
      // The route's refusal is a sentence about this order (a dispute, a case, a remittance that
      // arrived in another tab), so it is shown as it was written. A request that never answered
      // keeps a plain sentence rather than telling the seller the server said something it did not.
      setToast({
        message: refusalSentenceOf(err, "Could not close the order. Try again in a moment."),
        type: "error",
      });
    } finally {
      setClosingUncollected(false);
    }
  };

  const fetchCase = async (id: string) => {
    try {
      const res = await axiosInstance.get(`/order/api/cases/${id}`);
      const row = res.data?.case ?? null;
      setCaseRead(row ? { kind: "case", row } : { kind: "none" });
    } catch (err: any) {
      // 404 is the route's answer for an order with no case. Everything else is a
      // read that failed, and it says so rather than passing for silence.
      const code = err?.response?.data?.code;
      setCaseRead(
        err?.response?.status === 404
          ? { kind: "none" }
          : { kind: "unreadable", deadEnd: isDeadEnd(typeof code === "string" ? code.trim() : null) },
      );
    }
  };

  /**
   * The seller's answer to the request the case was opened from.
   *
   * This is the same route the help-requests page answers on, and the only one
   * that moves an awaiting_seller case back to a person. It is deliberately not
   * the reply: a message to the buyer is written in the conversation, writes a
   * message row and nothing on the case, and does not answer the request or stop
   * the deadline. The two are offered as two things on the line below.
   */
  const answerCase = async (choice: "accept" | "decline") => {
    if (caseRead?.kind !== "case") return;
    const helpRequestId = caseRead.row.helpRequestId;
    setAnsweringCase(true);
    try {
      await axiosInstance.post(`/order/api/seller/help-requests/${helpRequestId}/answer`, {
        answer: choice,
      });
      // The message, not the telling. recordHelpAnswer writes the answer as a line in
      // the pair's conversation inside the same transaction as the claim, so a 200 means
      // that line committed. The buyer's notification is sent after the commit and is
      // best effort on purpose - a publish that fails must never roll back an answer the
      // seller gave - so "the buyer has been told" would be a claim this page cannot make.
      setToast({
        message: "Your answer is in the conversation with the buyer.",
        type: "success",
      });
    } catch (err: any) {
      setToast({
        message: refusalSentenceOf(err, "Could not send your answer. Try again in a moment."),
        type: "error",
      });
    } finally {
      setAnsweringCase(false);
      // Either way the case's state is re-read rather than assumed: an answer that
      // landed from another tab leaves the row at open, and a refusal leaves it
      // where it was. The route stays the authority on what the case is now.
      await fetchCase(orderId);
    }
  };

  useEffect(() => {
    if (orderId) {
      fetchOrder();
      fetchCase(orderId);
    }
  }, [orderId]);

  if (loading) {
    return (
      <div className="flex justify-center items-center min-h-screen bg-[#F4F2EF] bg-[url('/wood-texture.jpg')] bg-cover bg-center bg-fixed">
        <div className="bg-white rounded-2xl p-8 shadow-lg">
          <Loader2 className="animate-spin w-8 h-8 text-orange-500 mx-auto" />
          <p className="text-gray-700 mt-4 font-[Work Sans]">Loading order details...</p>
        </div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex justify-center items-center min-h-screen bg-[#F4F2EF] bg-[url('/wood-texture.jpg')] bg-cover bg-center bg-fixed">
        <div className="bg-white rounded-2xl p-8 shadow-lg text-center">
          <XCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
          <p className="text-lg text-red-600 font-[Work Sans]">{error}</p>
        </div>
      </div>
    );
  }
  if (!order) {
    return (
      <div className="flex justify-center items-center min-h-screen bg-[#F4F2EF] bg-[url('/wood-texture.jpg')] bg-cover bg-center bg-fixed">
        <div className="bg-white rounded-2xl p-8 shadow-lg text-center">
          <XCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
          <p className="text-lg text-red-600 font-[Work Sans]">
            Order not found.
          </p>
        </div>
      </div>
    );
  }

  // The delivery answer rather than an index. A status outside the five steps
  // used to answer -1 here and the stepper drew five grey circles with nothing
  // marked, which is what a cancelled delivery looked like (row 892).
  //
  // Where the parcel is, the parcel's own column answers, and nothing else does. The order's
  // status used to answer it too - any order whose status said Cancelled drew the cancelled
  // delivery banner - and that was safe while a cancellation could not leave the parcel at
  // Delivered. #1545 writes a close that ends the order and leaves the delivery alone on
  // purpose (orders.ts: the cash never came, the parcel did), so the banner told the seller of
  // a delivered parcel that it would not be delivered. A delivered parcel is the one delivery
  // fact this page may not contradict, so it wins over the order's status here.
  const parcelArrived = order.deliveryStatus === "Delivered";
  const deliveryProgress: ReturnType<typeof deliveryProgressOf> =
    order.status === "Cancelled" && !parcelArrived
      ? { kind: "cancelled" }
      : deliveryProgressOf(order.deliveryStatus);
  // The select still steps one at a time, and -1 keeps it as it was: nothing
  // ahead of a delivery that is not walking the steps.
  const currentStatusIdx =
    deliveryProgress.kind === "step" ? deliveryProgress.index : -1;
  // A cancelled delivery has no control at all. #1194 gave the select the real
  // word and disabled it, which was true but left the seller holding a field they
  // could not use and nothing saying why: a disabled control reads as "you may
  // not" when the truth is that nobody can, because the route refuses every
  // change to a cancelled order and no route reopens one (row 1431, and reviving
  // one is row 1419's decision).
  // Whether this screen can move the order at all. The route refuses every change to an order
  // whose status OR delivery status says Cancelled ("This order was cancelled."), so both
  // answers take the control away (row 1439) - including the closed, delivered order above,
  // whose parcel column alone would have offered a select the route refuses on every use.
  // The log's ending as well as the column's. #2739 moved the ship and reverse-step routes onto the
  // fold's `wasCancelled`, and a row whose log recorded a cancel and whose column was rewritten
  // after it - `dispute_resolved` with resolution `delivered` writes exactly that - still drew this
  // control, which the route then refused on every use. The parcel POSITION below stays the
  // column's: the fold declines the parcel question on a row its log ended, so reading the position
  // from the fold would lose the step this screen exists to show.
  const orderCannotMove =
    order.status === "Cancelled" ||
    deliveryProgress.kind === "cancelled" ||
    order.state?.wasCancelled === true;
  // The two facts disagreeing on one screen: the order ended and the parcel had already moved. The
  // stepper still draws where the parcel got to, so the sentence says which of the two the reader
  // is looking at rather than leaving them to work it out from a red word over a live ladder.
  const endedWithParcelMoved =
    order.state?.wasCancelled === true && deliveryProgress.kind === "step";
  // Only an order that cannot move draws it, so an order in flight cannot pick up a sentence
  // about a cancellation that did not happen.
  const cancelledByLine = orderCannotMove
    ? sellerCancelledByLine(
        order?.cancelledBy ?? null,
        order?.cancelledRefunded ?? null,
        order?.cancelledCause ?? null,
      )
    : null;
  // A stored value outside the five steps. The route can still take such an order
  // to the first step - its own comment says it is "recovered, not stranded" - so
  // the control names the value it read and offers that one step, rather than
  // naming it and offering nothing.
  const unknownStatus =
    deliveryProgress.kind === "unrecognised" ? order.deliveryStatus : null;
  // What this order's money is allowed to say. The words and the numbers come
  // from one place (row 1222): the status position used to print the database
  // status, so a refunded order read "Paid" in amber with nothing but the colour
  // telling it apart from a paid one, and the total was printed as though the
  // seller had been paid all of it.
  // The five the money fold reads are stated rather than left to the payload: orderPaymentSummary
  // requires them, so a select that missed a column is a compile error instead of a zero. `?? null`
  // is the same value the fold read from an absent field before, so nothing here moves a figure.
  const payment = orderPaymentSummary(
    {
      ...order,
      total: order.total ?? null,
      refundStatus: order.refundStatus ?? null,
      refundedMinor: order.refundedMinor ?? null,
      refundSettledMinor: order.refundSettledMinor ?? null,
      refundUnattributedAt: order.refundUnattributedAt ?? null,
    },
    paid,
    order?.state ?? null,
  );
  // Once a second money figure sits under the gross, the gross is context: three
  // numbers all wearing the page's accent is three numbers nobody reads first.
  const grossIsContext =
    payment.refunded !== undefined || payment.owed !== undefined || payment.atRisk !== undefined;
  // The accent follows the figure that carries the fact: the net while there is
  // something left, and the amount that came back when the net is nothing - an
  // orange zero over a grey 500 made the reader hunt upward for the fact. A
  // negative net keeps the accent, because that is the anomaly to look at.
  const netCarriesAccent = typeof payment.net === "number" && payment.net !== 0;
  const refundCarriesAccent = typeof payment.refunded === "number" && !netCarriesAccent;

  return (
    <div className="min-h-screen bg-[#F4F2EF] bg-[url('/wood-texture.jpg')] bg-cover bg-center bg-fixed pb-10">
      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast(null)}
        />
      )}
      <div className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-orange-200 py-4 px-4 sm:px-8 flex items-center justify-between shadow-md">
        <button
          className="text-gray-800 flex items-center gap-2 font-semibold hover:text-orange-600 transition-colors focus:outline-none font-[Work Sans]"
          onClick={() => router.push("/dashboard/orders")}
          aria-label="Go back to dashboard"
        >
          <ArrowLeft className="text-orange-600" />
          <span className="hidden sm:inline">Back to Orders</span>
        </button>
        <span className="text-gray-800 font-bold text-lg font-[Poppins]">
          Order {shortOrderId(order)}
        </span>
        <span className="text-xs text-gray-600 font-[Work Sans]">
          {formatMoment(order.createdAt)}
        </span>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-8 mt-8">
        {/* Stepper */}
        <section className="mb-10">
          <div className="bg-white rounded-2xl shadow-lg p-6 border border-orange-100">
            {endedWithParcelMoved ? (
              <p
                data-testid="ended-parcel-position"
                className="mb-4 text-center text-sm text-gray-700 font-[Work Sans]"
              >
                This order ended, and the parcel had already moved. The position below is where the
                parcel got to.
              </p>
            ) : null}
            <div className="mb-6">
              <DeliveryProgress progress={deliveryProgress} audience="seller" />
            </div>
            <div className="flex flex-col sm:flex-row items-center gap-4">
              {orderCannotMove ? (
                // The banner above says where the parcel is; this says what the order is, and
                // only what this screen can speak for: whether a cancelled order can be revived
                // elsewhere is not this page's to claim. It is also not labelled "Update
                // Delivery Status" - a heading over an action the screen does not have is the
                // same lie as a disabled select reading "Ordered" (row 1431).
                <>
                  {/* Row 1431, and the order of these two lines is the row. Who cancelled comes
                      first: a seller reading "cancelled" could not tell their own cancellation
                      from a buyer's or the platform's, and a constraint printed before its reason
                      is a dead end followed by its explanation. Cause, then consequence: "The
                      buyer cancelled this order. Nothing on this screen can put it back." The
                      words come from the module that owns the actor vocabulary, the same one the
                      buyer's page reads. Null - a row whose log holds no cancellation-shaped
                      event - draws no line rather than naming nobody. */}
                  {cancelledByLine ? (
                    <span data-testid="status-cancelled-by" className="text-center text-sm text-gray-700 font-[Work Sans]">
                      {cancelledByLine}
                    </span>
                  ) : null}
                  {/* Both lines are centred as text, not only as boxes. At 390 the cause is the one
                      sentence in this block that wraps, and a wrapped span whose lines start at the
                      left edge under a centred single line reads as a mistake rather than as a
                      difference in what is being said. The difference belongs in the words. */}
                  <span data-testid="status-cancelled" className="text-center text-sm text-gray-700 font-[Work Sans]">
                    Nothing on this screen can put it back.
                  </span>
                </>
              ) : (
              <>
              <label
                htmlFor="status-select"
                className="text-sm font-semibold text-gray-700 font-[Work Sans]"
              >
                Update Delivery Status:
              </label>
              <select
                id="status-select"
                value={unknownStatus ?? order.deliveryStatus}
                onChange={handleStatusChange}
                disabled={updating}
                className={`border border-gray-300 bg-white text-gray-800 px-4 py-2 rounded-full focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500 transition duration-150 font-[Work Sans] ${
                  // The stored value is a free string, so the control has to make
                  // room for the word "Stored:" in front of it: at the step
                  // control's 180px it clipped to "Stored: Returne" (measured at
                  // 1280, row 1431).
                  unknownStatus !== null ? "min-w-[240px]" : "min-w-[180px]"
                }`}
              >
                {unknownStatus !== null && (
                  // The stored value alone: the sentence beside the control says
                  // it is not a step, and a longer option was clipped by the
                  // control's own width (measured in a browser, row 1431).
                  <option value={unknownStatus} disabled>
                    Stored: {unknownStatus}
                  </option>
                )}
                {DELIVERY_STEPS.map((status, idx) => (
                    <option
                      key={status}
                      value={status}
                      // Only the step that follows is offered: the route refuses a
                      // jump, so offering one would be a control that always fails.
                      disabled={
                        idx < currentStatusIdx || idx > currentStatusIdx + 1
                      }
                      title={
                        idx < currentStatusIdx
                          ? "Cannot revert to previous status"
                          : idx > currentStatusIdx + 1
                            ? "Delivery moves one step at a time"
                            : ""
                      }
                    >
                      {status}
                    </option>
                  ))}
              </select>
              </>
              )}
              {unknownStatus !== null && (
                <span data-testid="status-unknown" className="text-xs text-gray-600 font-[Work Sans]">
                  Its stored status is not a delivery step this page knows. Choosing Ordered puts
                  the order back on the ladder.
                </span>
              )}
              {deliveryProgress.kind === "step" &&
                DELIVERY_STEPS[deliveryProgress.index + 1] === "Shipped" && (
                  <div className="flex flex-col gap-1 text-sm text-gray-700 font-[Work Sans]">
                    <label className="flex items-center gap-2">
                      The date the buyer should expect the parcel
                      <input
                        type="date"
                        value={estimatedDelivery}
                        onChange={(e) => setEstimatedDelivery(e.target.value)}
                        disabled={updating}
                        min={civilDayIn(MARKETPLACE_TIME_ZONE)}
                        // The server refuses anything past fourteen days: this only saves the
                        // seller the round trip. Fourteen is the release cap, not the case
                        // window - a date the money will not wait on is refused where it is set.
                        max={civilDayIn(MARKETPLACE_TIME_ZONE, new Date(Date.now() + 14 * 24 * 60 * 60 * 1000))}
                        className="border border-gray-300 bg-white text-gray-800 px-3 py-2 rounded-full focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                      />
                    </label>
                    {/* The date is required, and it does more than set an expectation: it starts
                        the clock the seller's money is released on. A seller who is not told that
                        is spending a control they did not know they had - an earlier date pays
                        them sooner and makes the delivery irreversible once it fires, a later one
                        gives the buyer longer to raise a problem. The fact first, the consequences
                        second, because a line that opens with a warning has not yet said what the
                        field is for. */}
                    <span data-testid="ship-date-helper" className="text-xs text-gray-600">
                      This is the date the buyer is told to expect the parcel. It is also when
                      their money is released to you: an earlier date pays you sooner and cannot
                      be walked back once it fires, a later one gives the buyer longer to raise a
                      problem.
                    </span>
                  </div>
                )}
              {updating && (
                <Loader2 className="animate-spin w-4 h-4 text-orange-500 ml-2" />
              )}
            </div>
            {/* The date promised to the buyer. The page wrote it on Shipped and
                never read it back, so the one person who could not check the
                promise was the person who made it (row 513). */}
            {order.estimatedDeliveryAt ? (
              <p className="mt-4 text-sm text-gray-700 font-[Work Sans]">
                Promised delivery:{" "}
                <span className="font-semibold">
                  {formatDay(order.estimatedDeliveryAt)}
                </span>
                {/* The seller did not always choose this date: a row shipped
                    before the step required a declaration carries the platform's
                    old seven-day default, and an admin can override it. Saying so
                    is the difference between a promise the seller made and one
                    they are being held to.
                    Every arm is named. The bare line is the seller's own promise
                    and nothing else, because a null source is not a seller's
                    promise: the server normalises any unrecognised stored value
                    to null on the way out (deliverySourceOf), and a row written
                    before the column existed carries no source at all. Printing
                    the bare line for those would tell the seller they promised a
                    date that may have been the platform's or an admin's. */}
                {order.estimatedDeliverySource === "platform_default"
                  ? " (set by the platform when you shipped)"
                  : order.estimatedDeliverySource === "admin_override"
                    ? " (set by an admin)"
                    : order.estimatedDeliverySource === "seller"
                      ? null
                      : " (who set this date is not recorded on this order)"}
              </p>
            ) : null}
          </div>
        </section>

        {/* The door for a delivered cash order whose cash never came. It draws itself from the
            server's answer: the button and its required reason when the route would take it, the
            route's own sentence when it would not, and nothing at all for an order that is not
            this shape. */}
        {order.uncollectedCodClose && order.uncollectedCodClose.kind !== "not_this_shape" ? (
          <section className="mb-10">
            <UncollectedCodCloseCard
              answer={order.uncollectedCodClose}
              busy={closingUncollected}
              onClose={closeUncollectedCod}
            />
          </section>
        ) : null}

        {/* Order Summary Card */}
        <section className="mb-10">
          <div className="bg-white rounded-2xl shadow-lg p-6 flex flex-col sm:flex-row gap-8 border border-orange-100">
            <div className="flex-1 space-y-3">
              <div className="flex items-center gap-2">
                {/* The status can be a long sentence now ("Paid, partly refunded,
                    payment disputed"), so the label does not shrink with it: a
                    label that wraps to "Payment / Status:" reads as two fields. */}
                <span className="font-semibold text-gray-700 font-[Work Sans] shrink-0">
                  Payment Status:
                </span>
                {/* The words carry the money fact and the colour agrees with
                    them. Colour used to be the only thing that told a refunded
                    order from a paid one - the text printed the database status
                    for both, and a screen reader heard "Paid" either way. */}
                <span
                  className={`font-bold font-[Work Sans] ${STATUS_TONE_CLASS[payment.tone]}`}
                >
                  {payment.statusText}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {/* The label answers "was this order ever paid?", not "is it
                    still paid?". It used to follow the paid predicate, so a
                    fully refunded order - which was paid - called its total
                    "Order total", and an operator comparing two orders read the
                    same 500 under two names. "Order total" is now only for an
                    order that never took money: a pending cash order, or a
                    coupon order whose total is zero. */}
                <span className="font-semibold text-gray-700 font-[Work Sans]">
                  {payment.totalLabel}
                </span>
                {/* Three figures need a hierarchy or none of them is read: the
                    net is what the seller keeps, so it carries the page's
                    accent, and the gross goes neutral once a refund sits under
                    it. With no refund the gross keeps the accent it has always
                    had, so a paid order's card is unchanged. */}
                <span
                  className={`font-bold font-[Work Sans] ${
                    grossIsContext ? "text-gray-800" : "text-orange-600"
                  }`}
                >
                  {formatEgp(order.total)}
                </span>
              </div>
              {typeof order.shippingFeeMinor === "number" && order.shippingFeeMinor > 0 && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">Delivery:</span>
                  <span className="font-bold font-[Work Sans] text-gray-800">
                    {formatEgp(order.shippingFeeMinor / 100)}
                  </span>
                  {/* Named as collected, not as earned: the fee goes to the carrier, so a seller
                      reading this row must not add it to what the shop keeps. */}
                  <span className="text-xs text-gray-500 font-[Work Sans]">
                    (collected for delivery, not the shop&apos;s)
                  </span>
                </div>
              )}
              {/* The refund, in the payments page's own words, and only when
                  there is an amount to name: a requested refund, a chargeback
                  and a refund recorded without an amount are said below instead
                  of being printed as a figure. */}
              {typeof payment.refunded === "number" && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">
                    Refunded:
                  </span>
                  <span
                    className={`font-bold font-[Work Sans] ${
                      refundCarriesAccent ? "text-orange-600" : "text-gray-800"
                    }`}
                  >
                    {formatEgp(payment.refunded)}
                  </span>
                </div>
              )}
              {typeof payment.net === "number" && typeof payment.refunded === "number" && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">
                    Net after refund:
                  </span>
                  <span
                    className={`font-bold font-[Work Sans] ${
                      netCarriesAccent ? "text-orange-600" : "text-gray-800"
                    }`}
                  >
                    {formatEgp(payment.net)}
                  </span>
                </div>
              )}
              {typeof payment.owed === "number" && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">
                    Refunds still to send:
                  </span>
                  <span className="font-bold text-yellow-700 font-[Work Sans]">
                    {formatEgp(payment.owed)}
                  </span>
                </div>
              )}
              {typeof payment.atRisk === "number" && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">
                    At risk:
                  </span>
                  <span className="font-bold text-yellow-700 font-[Work Sans]">
                    {formatEgp(payment.atRisk)}
                  </span>
                </div>
              )}
              {payment.note && (
                <p className="text-sm text-gray-700 font-[Work Sans]">
                  {payment.note}
                </p>
              )}
              {/* The case, beside the money it will move. The money block is the
                  only thing this card used to say about a disputed order, so the
                  seller read what the bank had done and nothing about the case
                  waiting on them. */}
              {caseRead?.kind === "unreadable" && (
                <p
                  className="text-sm text-gray-700 font-[Work Sans]"
                  data-testid="seller-case-line"
                >
                  {`This page could not read whether there is a case on this order.${
                    // The prefix stops at the fact and lets the package sentence carry the rest:
                    // `RECORD_UNREADABLE_MESSAGE` already says the retry will not clear it and names
                    // support, so a clause here printed "retrying will not clear it" in two
                    // consecutive sentences - the restatement this tree has a guard for, printed by
                    // the fix for it. The case could not see it, because its two assertions are
                    // both satisfied by the constant alone.
                    caseRead.deadEnd ? ` ${RECORD_UNREADABLE_MESSAGE}` : ""
                  }`}
                </p>
              )}
              {caseRead?.kind === "case" && (() => {
                const onOrder = caseRead.row;
                const waiting = onOrder.status === "awaiting_seller";
                const decided = onOrder.status === "decided" || onOrder.status === "closed";
                const deadline = caseMoment(onOrder.adminRequestDueAt);
                const answeredAt = caseMoment(onOrder.sellerAnsweredAt);
                const decidedAt = caseMoment(onOrder.decidedAt);
                return (
                  <div
                    className="mt-4 border-t border-orange-100 pt-3 space-y-2"
                    data-testid="seller-case-line"
                  >
                    <p className="text-sm text-gray-800 font-[Work Sans]">
                      {decided
                        ? decidedAt
                          ? `A case on this order was decided on ${decidedAt}. Nothing is needed from you.`
                          : "A case on this order has been decided. Nothing is needed from you."
                        : waiting
                          ? "A case is open on this order and waiting on your answer. If you do not answer, an admin decides it."
                          : answeredAt
                            ? `You answered on ${answeredAt}. The case is with an admin for a decision.`
                            : "A case is open on this order and is with an admin for a decision. Nothing is needed from you right now."}
                    </p>
                    {/* The deadline on its own line. Run into the sentence above it
                        it wrapped with a single word left over at 1024, and a deadline
                        is the one thing on this page a seller has to read. */}
                    {waiting && deadline && (
                      <p className="text-sm text-gray-800 font-[Work Sans]">
                        Answer by {deadline}.
                      </p>
                    )}
                    {waiting && (
                      <div className="space-y-2">
                        {/* The answer and the reply are two things, and the line says
                            so: the answer is what moves the case, and a message to the
                            buyer is not an answer. Both are offered at once, so neither
                            reads as a step the other waits for. */}
                        <p className="text-xs text-gray-600 font-[Work Sans]">
                          Your answer is recorded in the conversation with the buyer and hands the case back to an admin.
                          Asking the buyer a question is a message, not your answer: it does
                          not answer the case or stop the deadline.
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => answerCase("accept")}
                            disabled={answeringCase}
                            data-testid="seller-case-answer-accept"
                            className="inline-flex items-center px-3 py-2 rounded-full text-sm font-semibold text-white bg-green-600 hover:bg-green-700 disabled:opacity-50 font-[Work Sans]"
                          >
                            I will help
                          </button>
                          <button
                            type="button"
                            onClick={() => answerCase("decline")}
                            disabled={answeringCase}
                            data-testid="seller-case-answer-decline"
                            className="inline-flex items-center px-3 py-2 rounded-full text-sm font-semibold text-gray-800 bg-gray-100 hover:bg-gray-200 disabled:opacity-50 font-[Work Sans]"
                          >
                            Cannot help
                          </button>
                          <Link
                            href="/dashboard/inbox"
                            data-testid="seller-case-message-buyer"
                            className="inline-flex items-center px-3 py-2 rounded-full text-sm font-semibold text-orange-700 bg-orange-50 hover:bg-orange-100 font-[Work Sans]"
                          >
                            Message the buyer
                          </Link>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              {order.discountAmount > 0 && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">Discount:</span>
                  <span className="text-green-600 font-semibold font-[Work Sans]">
                    -{formatEgp(order.discountAmount)} (
                    {order.couponCode?.discountType === "percentage"
                      ? `${order.couponCode.discountValue}%`
                      : `${order.couponCode?.discountValue} EGP`}{" "}
                    off)
                  </span>
                </div>
              )}
              {order.couponCode && (
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-gray-700 font-[Work Sans]">
                    Coupon Used:
                  </span>
                  <span className="text-orange-600 font-semibold font-[Work Sans]">
                    {order.couponCode.public_name}
                  </span>
                </div>
              )}
            </div>
            {order.shippingAddress && (
              <div className="flex-1">
                <h2 className="text-md font-semibold text-gray-800 mb-2 font-[Poppins]">
                  Shipping Address
                </h2>
                <div className="text-gray-700 text-sm space-y-1 font-[Work Sans]">
                  {order.shippingAddress.name && (
                    <div>
                      <span className="font-semibold">Name:</span>{" "}
                      {order.shippingAddress.name}
                    </div>
                  )}
                  {order.shippingAddress.phone && (
                    <div>
                      <span className="font-semibold">Phone:</span>{" "}
                      {order.shippingAddress.phone}
                    </div>
                  )}
                  <div>
                    <span className="font-semibold">Street:</span>{" "}
                    {order.shippingAddress.street}
                  </div>
                  <div>
                    <span className="font-semibold">City:</span>{" "}
                    {order.shippingAddress.city}
                  </div>
                  {order.shippingAddress.zip && (
                    <div>
                      <span className="font-semibold">Zip Code:</span>{" "}
                      {order.shippingAddress.zip}
                    </div>
                  )}
                  <div>
                    <span className="font-semibold">Country:</span>{" "}
                    {order.shippingAddress.country}
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        <div className="border-t border-orange-200 my-10" />
        <section>
          <h2 className="text-xl font-bold text-gray-800 mb-6 font-[Poppins]">Order Items</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
            {order.items.map((item) => (
              <div
                key={item.productId}
                className="bg-white rounded-2xl shadow-md p-5 flex gap-5 items-center hover:shadow-lg transition-shadow duration-200 border border-orange-100"
              >
                <img
                  src={item.product?.images?.[0]?.url || IMAGE_FALLBACK}
                  alt={item.product?.title || "Product image"}
                  className="w-20 h-20 object-cover rounded-xl border border-orange-200 bg-gray-50 flex-shrink-0"
                  onError={onImageError}
                />
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-gray-800 truncate font-[Work Sans]">
                    {item.product?.title || "Unnamed Product"}
                  </p>
                  <p className="text-sm text-gray-600 font-[Work Sans]">
                    Quantity:{" "}
                    <span className="text-gray-800 font-medium">
                      {item.quantity}
                    </span>
                  </p>
                  {item.selectedOptions &&
                    Object.keys(item.selectedOptions).length > 0 && (
                      <div className="text-xs text-gray-600 mt-1 flex flex-wrap gap-2 font-[Work Sans]">
                        {Object.entries(item.selectedOptions).map(
                          ([key, value]) =>
                            value && (
                              <span
                                key={key}
                                className="bg-orange-100 text-orange-800 px-2 py-1 rounded-full font-medium capitalize"
                              >
                                {key}: {value}
                              </span>
                            )
                        )}
                      </div>
                    )}
                </div>
                <div className="text-right">
                  <p className="text-lg font-bold text-orange-600 font-[Work Sans]">
                    {formatEgp(item.price)}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
};

export default Page;
