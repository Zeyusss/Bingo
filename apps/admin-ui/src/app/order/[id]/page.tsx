'use client'
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Loader2, CheckCircle2, XCircle } from "lucide-react";
import { orderTotalLabel } from "@packages/utils/order-total-label";
import axiosInstance from 'apps/admin-ui/src/utils/axiosInstance';
import { useAdminStepUp, withStepUp } from '../../../utils/adminStepUp';
import {
  OPERATOR_CANCEL_REFUND_STATE,
  OPERATOR_CANCEL_SETTLED,
  OPERATOR_CANCEL_UNREACHED,
} from "@packages/utils/operator-cancel-copy";
import { orderReferenceOf } from "@packages/utils/order-number";
import { useParams, useRouter } from 'next/navigation';
import { formatEgp } from "@/utils/format-currency";
import { ledgerNamesAPayer } from "@packages/utils/refund-copy";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";
import CaseRefundPanel from "./CaseRefundPanel";
import RefundRecordRefusals from "./RefundRecordRefusals";
import { orderCouponUsedLabel, orderDiscountLine, orderDiscountParts } from "../../../utils/order-discount-line";
import { adminRefundStateWord, caseRefundWord } from "../../../utils/order-refund-state";
import { DELIVERY_STEPS, deliveryProgressOf, isCancellableDeliveryStatusByOperator } from "@packages/utils/delivery-status";
import type { DerivedOrderState } from "@packages/utils/order-state";
import { netRevenueOf } from "@packages/utils/order-status";
import { refundUnattributedOf } from "@packages/utils/order-state";
import DeliveryProgressCard from "packages/ui/components/delivery-progress";
import { IMAGE_FALLBACK, onImageError } from "@packages/utils/image-fallback";
import { formatMoment } from "@packages/utils/date";
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";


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
  // Row 1355: when the code row was made, to tell a code created again after the order.
  createdAt?: string | null;
}

interface ShippingAddress {
  street: string;
  city: string;
  zip: string;
  country: string;
}

interface Order {
  id: string;
  deliveryStatus: string;
  status: string;
  /**
   * What state this order is in, derived from its own history, and whether that fold could be read
   * at all. `state` is null for an order with no rows in the log yet, which is a different fact
   * from a state this build does not recognise - `stateKnown` says which one the screen has.
   *
   * The status line reads `state.status`, not the column beside it. The column is what a writer
   * last stored; the fold is what the order's own log says, and the admin orders list and the admin
   * order detail are supposed to print the same word for the same order.
   */
  // The fold, from the same `get-order-details` payload this page already fetches. `status` is the
  // word the status row prints; `unattributedAt` is the mark, which has two homes and may live only
  // here - the page read the column alone, so a mark the log carried never reached this screen.
  // Both fields are declared because the payload carries both and a type narrower than the response
  // is how a fold field becomes invisible without anyone deciding it should.
  // Typed as the fold's own answer, not as a copy of it - the same declaration the seller's page
  // makes, and the reason is the one the paragraph above gives: a hand-written copy drifts the
  // moment the fold grows a field the copy does not know, and this page then compiles against a
  // shape nothing produces. The copy that was here is exactly how `wasCancelled` became invisible
  // to this page's compiler while the page read it, which the admin build caught and a `tsc` over
  // the wrong config did not.
  state?: DerivedOrderState | null;
  stateKnown?: boolean;
  /**
   * The word every other screen prints for this order: the buyer's list, the buyer's page, the
   * seller's dashboard badge and the admin dashboard's recent orders all read it from the same
   * reader. `state.status` is the fold's raw status and is not this word - the label carries the
   * refund and delivery vocabulary ("Partially refunded", "Refund by hand") that the raw status
   * does not, so a page printing the raw status says `Paid` where the dashboard says `Refunded`.
   */
  orderHeadline?: { label?: string | null; sentence?: string | null } | null;
  /**
   * Why the cancel control cannot be used, in the cancel route's own words, for the admin audience
   * only. It is `caseHoldsTheMoney`'s sentence - the same one the route refuses with - so this
   * screen prints the refusal rather than deciding the money rule again from a column.
   */
  cancelHeldByCase?: string | null;
  /**
   * The receipt reminder, for the admin only: a delivered cash order that nobody confirmed
   * is the row an operator looks at when a buyer says they were never asked. The pair
   * distinguishes "reminded, no answer" from "the send failed, so nobody was reached" -
   * which is the difference the day-7 auto-confirm now depends on.
   */
  deliveryConfirmReminderSentAt?: string | null;
  deliveryConfirmReminderAttemptedAt?: string | null;
  /**
   * The buyer's own receipt, and whether a delivery problem is open. Both are read for the admin
   * audience (`ORDER_ADMIN_RECEIPT_VIEW` and `ORDER_STAFF_CLOSE_COD_VIEW` in the order service) and
   * both decide whether the "record the buyer's confirmation" control is drawn. They were read
   * through `(order as any)` here, which is how the control kept rendering on an order that already
   * had a receipt: the cast made a missing field compile. Declared, so the gate below is the gate.
   */
  deliveryConfirmedAt?: string | null;
  deliveryDisputedAt?: string | null;
  total: number;
  discountAmount: number;
  couponCode?: CouponCode | null;
  // Row 1355: the code string the order itself holds; its row may be gone.
  couponCodeUsed?: string | null;
  createdAt: string;
  shippingAddress?: ShippingAddress;
  // The buyer, for the support role: the admin audience of the order details
  // carries name and email and nothing else. Row 283.
  user?: { name?: string | null; email?: string | null } | null;
  // The shop, for the support role: the admin audience of the order details carries its id
  // and name and nothing else, the same shape the queue's search returns. The page named
  // the buyer and not the shop, so it could not say whose order this is.
  shop?: { id?: string | null; name?: string | null } | null;
  // A refunded order has had the money taken back, so it is not paid either.
  refundStatus?: string | null;
  /** The server's second line for the refund word: a refusal the provider gave, while the row is
   * still unsettled. Null on every other row, and the page prints what it is sent rather than
   * reading the columns again - the same rule the word above it follows. */
  paymentCaveat?: string | null;
  /**
   * When a close asked the provider and it answered none, on a row whose own figure records a
   * refund. The row then says both things - the money went back by the order's record, and the
   * provider holds no refund for it - and this stamp is the only place the second half reaches a
   * person. Read for the admin audience only.
   */
  refundProviderSaidNoneAt?: string | null;
  /**
   * The refunds the payment provider answered and this order refused to record, from the order's
   * own log. No column says so - the refund is real at the provider and the row still does not
   * carry it - so the screen that answers "what happened to this order" reads them here. Admin
   * audience only: a buyer waiting on a refund is not the person who can write it down.
   */
  refundRecordRefusals?: {
    at?: string | null;
    amountMinor: number | null;
    refundOutcome: string | null;
    reason: string;
    detail?: string | null;
  }[];
  // Row 1442: set when a person recorded that this order's refund was paid by hand and never
  // recorded here. The sweep skips an order that carries it, and the control below disables.
  handPayoutUnrecordedDeclaredAt?: string | null;
  // The refund state of the case on this order, from the admin detail read. The case is
  // where a refund recorded through it lives: a decision writes no order status
  // (case-decision.ts:936), so this is the only field that can say a case reads refunded
  // over an order row that carries nothing. Null when there is no case, and null when the
  // case could not be read - the card says nothing about a case in either.
  refundCaseStatus?: string | null;
  // Whether the ledger records a person paying this case's refund. Absent when the order read's
  // lookup did not answer, which the card prints as a third word rather than as "no hand payout".
  handPayoutRecorded?: boolean;
  // What a refund committed, in minor units (row 1354). The state word says a refund
  // happened; this says how much of the order came back, so a half refund stops
  // reading like a full one beside the same gross total.
  refundedMinor?: number | null;
  // What actually went back, which is the figure netRevenueOf subtracts. Read for the
  // card's own verdict: the status alone said "Total Paid" over money the seller's figure
  // had already deducted.
  refundSettledMinor?: number | null;
  // Money moved and the row cannot say how much. netRevenueOf counts that order as no
  // revenue, so the card's verdict has to read it too or the two disagree about the money.
  refundUnattributedAt?: string | null;
  // When the bank decided a chargeback, not what it decided: the close clears the refund
  // status in the same transaction, so this timestamp is the only field that separates a
  // loss from a dispute still in flight. Admin detail only.
  chargebackLostAt?: string | null;
  /** The sentence a close wrote onto the row - where a closed chargeback loss keeps its figure. */
  refundNote?: string | null;
  items: OrderItem[];
}

const Toast = ({ message, type, onClose }: { message: string; type: 'success' | 'error'; onClose: () => void }) => (
  <div className={`fixed top-6 right-6 z-50 px-6 py-3 rounded-lg shadow-lg flex items-center gap-2 text-white ${type === 'success' ? 'bg-green-600' : 'bg-red-600'}`}
    role="alert">
    {type === 'success' ? <CheckCircle2 className="w-5 h-5" /> : <XCircle className="w-5 h-5" />}
    <span>{message}</span>
    <button className="ml-4 text-white/80 hover:text-white" onClick={onClose} aria-label="Close notification">×</button>
  </div>
);

// What the Refunded row prints (row 1275's sibling, the two amounts).
//
// The order carries two refund figures and they answer different questions.
// `refundedMinor` is the cap a decision committed to, and it also carries reservations:
// a cash decision writes its amount there before anything is paid (cases.ts:1421), so it
// can sit well above the money that went back. `refundSettledMinor` is money that actually
// moved, and it only ever rises. Printing the cap alone under the word "Refunded" says more
// came back than did, and it disagrees with every screen that prices the row from the
// settled figure (the seller card, netRevenueOf, the refund queue).
//
// So when the two differ, the row names both and says which is which. When they agree there
// is one figure and it needs no qualifier. When only the settled figure is on record the row
// says so, as it did before, because a bare figure there would read as the commitment.
//
// The third shape is the one that matters most: a commitment with nothing settled. That is
// the cash decision's shape - it writes its amount into `refundedMinor` before anything is
// paid (cases.ts:1421) - and printing it bare under the word Refunded says 200.00 came back
// when nothing did. It says "nothing settled" rather than "0.00 settled", because a zero
// reads as a payment that was attempted and returned nothing, and the truth is that no
// payment was made.
function refundedRowText(
  order: Order,
  // The pair the case panel's own read reports, when it has one. A decision writes the order's
  // refund figures and the page's read of the order is taken once, at load: the panel re-reads and
  // the header did not, so after a partial decision this row still said "None recorded on the
  // order" above a panel saying the refund was issued. The figures come from one read now, the
  // panel's, so the two halves of the screen cannot disagree.
  fresh?: { committedMinor: number; settledMinor: number } | null,
): string {
  const committed = fresh
    ? Math.max(0, Math.round(fresh.committedMinor))
    : typeof order.refundedMinor === "number" && order.refundedMinor > 0
      ? order.refundedMinor
      : 0;
  const settled = fresh
    ? Math.max(0, Math.round(fresh.settledMinor))
    : typeof order.refundSettledMinor === "number" && order.refundSettledMinor > 0
      ? order.refundSettledMinor
      : 0;

  if (committed > 0 && settled > 0) {
    if (committed === settled) return formatEgp(committed / 100);
    return `${formatEgp(committed / 100)} committed, ${formatEgp(settled / 100)} settled`;
  }
  if (committed > 0) return `${formatEgp(committed / 100)} committed, nothing settled`;
  if (settled > 0) return `${formatEgp(settled / 100)} (settled)`;
  return "None recorded on the order";
}

/**
 * What a delivery step does that choosing the step before it again does not undo. The picker asks
 * before it moves the order, and a question that only says "are you sure" leaves the person
 * answering it with nothing they did not already know. The two steps that carry a consequence
 * outside the order's own column are named; every other step says what the log records.
 *
 * The Delivered sentence is the route's behaviour, not a summary of it: `updateDeliveryStatus`
 * writes `deliveredAt` on that step and syncs the seller's ledger, and `reverseDeliveryStep`
 * refuses once the earning is available (orders.ts:5891) or a refund is on the order (:5879).
 * Those are the two refusals that apply to an order in a normal state - the route also refuses a
 * cancelled order, a status off the ladder, the first step and an order naming no shop, and none
 * of those is a delivery step an operator is choosing between here. The pair is chosen, not
 * exhaustive.
 *
 * The buyer's window is the one clause this panel first got wrong. It is NOT ended by delivery:
 * `caseWindowClosesAt` (case-rules.ts:387) closes it at the LATER of the estimate plus thirty
 * days and `deliveredAt` plus the product's return window, so an on-time delivery does not move
 * the deadline at all and a late one pushes it out. The sentence says what the code does.
 */
function stepConsequenceOf(step: string): string {
  if (step === "Delivered") {
    return (
      "It records the delivery time, starts the seller's release clock, and moves the buyer's " +
      "case deadline to the later of the two clocks - so a late delivery pushes that deadline " +
      "out rather than shutting it. Undoing it is refused once the seller's money has been " +
      "released, or while a refund is on the order."
    );
  }
  if (step === "Shipped") {
    return (
      "It records the date the buyer is told to expect the parcel, and a not-received case " +
      "counts from that date."
    );
  }
  return "The order moves one step on, and its log records who moved it and when.";
}

const Page = () => {
  // A delivery step starts a seller's money on its way into the wallet, so the server refuses it
  // without a code entered in the last fifteen minutes. Same prompt as the money screens.
  const stepUp = useAdminStepUp();
  const params = useParams();
  const orderId = params.id as string;

  const [order, setOrder] = useState<Order | null>(null);
  // The refund figures the case panel's own read reports, once it has read. The header prints these
  // when they are here and the page-load read's columns when they are not: a decision writes the
  // order's refund and refreshes only the panel, so a header fixed at load argued with the panel
  // below it for as long as the operator stayed on the page.
  const [panelFigures, setPanelFigures] = useState<{ committedMinor: number; settledMinor: number } | null>(null);
  // Stable, because the panel reports from an effect keyed on it.
  const onOrderRefundFigures = useCallback((figures: { committedMinor: number; settledMinor: number }) => {
    setPanelFigures(figures);
  }, []);
  // Whether this order's money has come back, from the order's own record rather than
  // from one column. It used to be `!refundStatus` alone, which put "Total Paid" over a
  // card that had just dropped its refund rows: an order refunded through a case carries
  // a committed figure and no refund status (case-decision.ts:936 - a decision writes no
  // order status at all), so the header read as a plain paid order with nothing refunded
  // on the surface where an admin decides what to do next. One predicate now feeds the
  // rows and the label, so the card cannot say two things about the same money.
  // The mark has two homes and this card read only one of them. `refundUnattributedOf` is the one
  // place the rule between the column and the fold is written - column wins, the fold may add, the
  // fold may never take one away - and this page's payload carries both: the same
  // `get-order-details` route returns `state.unattributedAt`, which the page's type was dropping.
  // Read once here so the verdict, the row and the price cannot answer differently about it.
  const refundUnattributed = refundUnattributedOf({
    refundUnattributedAt: order?.refundUnattributedAt ?? null,
    state: order?.state ?? null,
  });
  const refundOnRecord =
    Boolean(order?.refundStatus) ||
    Boolean(order?.chargebackLostAt) ||
    Number(order?.refundedMinor ?? 0) > 0 ||
    // Money that moved is evidence too: the card prices its verdict from this figure
    // (netRevenueOf), so a row where it is the only thing on record must not price a figure
    // the card refuses to acknowledge with a row.
    Number(order?.refundSettledMinor ?? 0) > 0 ||
    refundUnattributed;
  // Which half of the record is missing, for the Refund row when it is drawn with no state
  // word to print. The order records money without recording a word for it: a committed or
  // settled figure, or the stamp that says money moved and the row cannot say how much. Then
  // the word that is missing is the state word, and the row says so rather than saying the
  // whole record is absent. With no money on the order either, the row can only be here on a
  // status with no word in it (a blank one), and there the whole record is what is missing.
  const moneyOnRecord =
    Number(order?.refundedMinor ?? 0) > 0 ||
    Number(order?.refundSettledMinor ?? 0) > 0 ||
    refundUnattributed;
  // When there is no state word but a figure is on the order, the state line reads the figure rather
  // than denying it. "state not recorded" sat directly above "100.00 EGP" after a hand clear - a word
  // saying nothing was recorded over a number saying a hundred was. The two words below are the row's
  // own, the ones it already prints beside the figure ("committed, nothing settled", "(settled)"), so
  // this adds no vocabulary and cannot drift from the number underneath it.
  //
  // The stamp with no figure keeps the old sentence: money moved, the row cannot say how much, and
  // neither "committed" nor "settled" is a fact it holds.
  // The chain mirrors `refundedRowText`'s own order, shape for shape, so the word above the figure
  // cannot describe a different shape than the figure shows: both figures (fully or partly
  // settled), then settled alone, then committed alone, then the stamp with no figure. Testing one
  // condition and falling through to the next is how this line first called a part-settled refund
  // settled - the settled arm caught a row whose committed figure was twice it.
  const committedMinor = Number(order?.refundedMinor ?? 0);
  const settledMinor = Number(order?.refundSettledMinor ?? 0);
  const refundWordFallback = moneyOnRecord
    ? committedMinor > 0 && settledMinor > 0
      ? committedMinor === settledMinor
        ? "Refund settled"
        : "Refund settled in part"
      : settledMinor > 0
        ? "Refund settled"
        : committedMinor > 0
          ? "Refund committed"
          : "state not recorded"
    : "not recorded on the order";
  const couponUsed = order ? orderCouponUsedLabel(order.couponCode, order.couponCodeUsed, order.createdAt) : null;
  // Row 1360: the refund state the payload already carries, in the buyer's own words.
  // Nothing moves an order off Paid when it is refunded, so the status line alone left
  // an admin unable to tell a refunded order from a paid one from a charged-back one.
  const refundWord = order ? adminRefundStateWord(order.refundStatus, order.chargebackLostAt) : null;
  // The case's word, when the order's row has none. It names where the evidence is and
  // says no more than that: the case reads refunded, which is the case's state, not a
  // figure and not a claim that money moved. A case decided with nothing settled still
  // reads this way, and the Refunded row below is what says whether a figure is on record.
  // caseRefundWord answers null for a case state outside the refund vocabulary, which keeps
  // a decision that refunded nothing ("none", the literal case-decision.ts writes on every
  // decision) from drawing a row or taking the "Total Paid" label off the card.
  const refundCaseWord =
    !refundWord && order ? caseRefundWord(order.refundCaseStatus, order.handPayoutRecorded) : null;
  // Row 2654. A hand settle writes the order's own refund status as well as the case, so after a real
  // payout the order reads "refunded" and `refundWord` won the row - "Refund issued" on the card, over
  // a panel saying "Refund paid by hand" three inches below. No order refund state names a payer
  // except `manual_settled`, and that is the one the order's column cannot prove, because three
  // writers set it and two pay nobody. So the ledger's payer word outranks the order's word, and it is
  // the only thing that does: every other state keeps the order's own word, which is the more precise
  // fact about the order.
  //
  // The bank's loss stays ahead of both. `adminRefundStateWord` answers "Chargeback lost" from
  // `chargebackLostAt` before it reads any status, and a row can carry a loss and a settle debit at
  // once - so the loss is what the reader sees first, because it is the record of money gone and no
  // claim about who sent a refund outranks it.
  const refundPayerWord =
    order && !order.chargebackLostAt && ledgerNamesAPayer(order.handPayoutRecorded)
      ? caseRefundWord(order.refundCaseStatus, true)
      : null;
  // Paid is the only status that has had the money, and a refunded order has had it taken
  // back, so neither a cash order waiting for the cash nor a refunded one may wear the
  // word. Same rule as the seller and buyer pages. The case is part of the label for the
  // same reason it is part of the row: a card that says "Total Paid" over a row reading
  // "refund issued (case on this order)" is arguing with itself, and "Order total" makes
  // no claim about where the money ended up - the honest label while the case is the only
  // thing that has spoken.
  // The card's verdict comes from the same function the seller's figure does, rather than
  // from a local reading of the status: netRevenueOf (packages/utils/order-status.ts:214)
  // subtracts when the status says refunded or when the settled marker is set, so an order
  // whose money moved without a status used to print "Total Paid" here while the seller's
  // revenue already had it deducted. Two screens, one question, one answer.
  // Every field the fold reads is stated, because netRevenueOf requires them: a select that misses
  // one is a compile error there rather than a quiet zero here. This object is an API payload rather
  // than a select, so `?? null` is the honest way to say "the route did not send it" - it is the same
  // value the fold already read from an absent field, and unlike `?? 0` it prices nothing at zero.
  const moneyCameBack = order
    ? netRevenueOf({
        total: order.total ?? null,
        refundedMinor: order.refundedMinor ?? null,
        refundStatus: order.refundStatus ?? null,
        refundSettledMinor: order.refundSettledMinor ?? null,
        // The field the hand-built object used to omit. The same page reads it separately into the
        // verdict below, so passing it here is what makes one function answer instead of two reads
        // agreeing by luck.
        // The stamp, from whichever home carries it: the price only asks whether money moved, and
        // passing the column alone is what let a fold-only mark price the row as revenue.
        refundUnattributedAt: refundUnattributed
          ? order.refundUnattributedAt ?? order.state?.unattributedAt ?? null
          : null,
      }) < Number(order.total ?? 0)
    : false;
  const paid = order?.status === 'Paid' && !moneyCameBack && !refundOnRecord && !refundCaseWord;
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState(false);
  // The step the operator picked but has not committed. The picker used to send the change from
  // its own onChange, so one notch of the wheel - on a control whose only offered option is the
  // next step - moved a real order: on Delivered that writes the delivery time and starts the
  // seller's release clock. It does not shut the buyer's window: `caseWindowClosesAt` closes that
  // at the later of the estimate plus thirty days and the delivery plus the return window, so a
  // late delivery pushes it out. The step is held here until a person says yes.
  const [pendingStep, setPendingStep] = useState<string | null>(null);
  // The declaration below is a money record, so it waits on a code like every other one on
  // this page, and the button stays disabled while it is in flight.
  const [declaring, setDeclaring] = useState(false);
  // Undoing one delivery step. The reason is the operator's, so it starts empty and the button
  // stays disabled until they write one: a default here would be a reason nobody gave, recorded
  // on the order and read later as the account of why a parcel was walked back.
  const [reverseReason, setReverseReason] = useState("");
  const [reversing, setReversing] = useState(false);
  // Recording the buyer's receipt after a call. The buyer's own tap is the anchor the seller's
  // release clock runs from, and the seller cannot write it; an operator who spoke to the buyer is
  // the second witness the platform otherwise lacks. The reason is required by the route, because
  // "an admin said so" with no sentence behind it is a record nobody can review.
  const [receiptReason, setReceiptReason] = useState("");
  const [recordingReceipt, setRecordingReceipt] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [cancelNotice, setCancelNotice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const router = useRouter();
  const statusSelect = useRef<HTMLSelectElement>(null);


  const fetchOrder = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await axiosInstance.get(`/order/api/get-order-details/${orderId}`);
      setOrder(res.data.order);
    } catch {
      setError("Failed to fetch order details.");
      setOrder(null);
    } finally {
      setLoading(false);
    }
  };


  // Row 1442: the unattended refund sweep pays a cancelled order whose refund a person
  // already paid by hand, because nothing on the order says the hand payout happened. This is
  // the only way to say it, and it is here rather than on the refunds queue because the
  // operator learns it here, on the cancelled order they are looking at.
  const handleDeclareHandPayout = async () => {
    setDeclaring(true);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(`/order/api/admin-declare-hand-payout/${order?.id}`, {})
      );
      await fetchOrder();
      setToast({ message: "Recorded: the sweep will not pay this order again.", type: "success" });
    } catch (err: any) {
      // The route's own sentence, not a generic one: it refuses an order that has nothing
      // pending, and an operator needs to read why rather than guess.
      setToast({ message: err?.response?.data?.message || "Failed to record the declaration.", type: "error" });
    } finally {
      setDeclaring(false);
    }
  };

  // A change of the picker is a question, not the move. Nothing is sent here: the step waits in
  // `pendingStep` until the panel beside the control is answered.
  const handleStatusChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const chosen = e.target.value;
    setPendingStep(chosen === (order?.deliveryStatus ?? '') ? null : chosen);
  };

  const handleStatusChangeConfirmed = async () => {
    const newStatus = pendingStep;
    if (!newStatus) return;
    setUpdating(true);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.put(`/order/api/admin-update-status/${order?.id}`, { deliveryStatus: newStatus })
      );
      setPendingStep(null);
      await fetchOrder();
      setToast({ message: 'Status updated successfully!', type: 'success' });
    } catch (err: any) {
      // The route explains itself ("This order was cancelled...", "Cannot revert
      // to a previous status"): show that, not a generic line that hides why.
      const message = err?.response?.data?.message || 'Failed to update status.';
      setToast({ message, type: 'error' });
      // Nothing changed, so the select must not keep showing the status that was
      // refused. The page-level error is left alone on purpose: it replaces the
      // whole order view, and a refused status is not a reason to lose it.
      setPendingStep(null);
      if (statusSelect.current) statusSelect.current.value = order?.deliveryStatus ?? '';
    } finally {
      setUpdating(false);
    }
  };

  const handleStatusChangeAbandoned = () => {
    setPendingStep(null);
    if (statusSelect.current) statusSelect.current.value = order?.deliveryStatus ?? '';
  };

  const handleRecordReceipt = async () => {
    const reason = receiptReason.trim();
    if (!reason) {
      setToast({
        message: "Say how the buyer confirmed receipt - for example, called the buyer, confirmed receipt.",
        type: "error",
      });
      return;
    }
    setRecordingReceipt(true);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(`/order/api/admin-confirm-receipt/${order?.id}`, { reason })
      );
      setReceiptReason("");
      await fetchOrder();
      setToast({ message: "Receipt recorded. The buyer will see it on their order.", type: "success" });
    } catch (err: any) {
      const message = err?.response?.data?.message || "Failed to record the receipt.";
      setToast({ message, type: "error" });
    } finally {
      setRecordingReceipt(false);
    }
  };

  // One step back, with a reason. The route refuses when money is attached to the delivery, and
  // its sentence names which - a refund on the order, or a seller's money already released - so
  // the refusal is shown as the route wrote it. A generic "could not reverse" would hide the one
  // thing the operator has to act on.
  const handleReverseStep = async () => {
    const reason = reverseReason.trim();
    if (!reason) {
      setToast({
        message: "Say why this step is being undone. The reason is recorded on the order.",
        type: "error",
      });
      return;
    }
    setReversing(true);
    try {
      await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(`/order/api/admin-reverse-status/${order?.id}`, { reason })
      );
      setReverseReason("");
      await fetchOrder();
      setToast({ message: "Delivery step reversed.", type: "success" });
    } catch (err: any) {
      const message = err?.response?.data?.message || "Failed to reverse the step.";
      setToast({ message, type: "error" });
    } finally {
      setReversing(false);
    }
  };

  // Cancelling on the operator's behalf. The route is the only door that stops a parcel for a
  // fraud, a duplicate or a wrong item, and until now no admin screen called it - a person who
  // needed it had nothing to press. The reason is required by the route and kept on the order,
  // which is why it is collected here rather than in a confirmation that only asks "are you sure".
  const handleCancelOrder = async () => {
    const reason = cancelReason.trim();
    // No local length guard: the button is the only caller and it is disabled under five
    // characters, and the route refuses a short reason with its own sentence - which the catch
    // below renders in the page. A guard here would be unreachable code that reads as if it were
    // doing work.
    setCancelling(true);
    setCancelNotice("");
    try {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.post(`/order/api/admin-cancel-order/${order?.id}`, { reason })
      );
      setCancelReason("");
      await fetchOrder();
      // In the page, not only in a toast: a toast has gone by the time the operator looks back at
      // the row, and this is the one action on the page that ends an order.
      //
      // The money half comes from the route's own answer, not from a sentence composed here. The
      // one notice this replaced said every cancel puts the refund "in the refunds queue for a
      // person to settle", and that is false in the ordinary case: a Paid order's refund is sent
      // to the provider during the cancel, and the queue is only the manual arms. `refund` is the
      // route's account of what it did, and the words for each state live in the copy module.
      setCancelNotice(
        OPERATOR_CANCEL_SETTLED({
          reference: orderReferenceOf(order ?? { id: "", orderNumber: null }),
          refund: OPERATOR_CANCEL_REFUND_STATE(res?.data?.refund),
        })
      );
      setToast({ message: "Order cancelled.", type: "success" });
    } catch (err: any) {
      // The route's own sentence: it refuses a shipped parcel, a case holding the money and a row
      // that moved, and each of those is something the operator has to act on.
      // The route's own sentence when it answered; the module's operator arm when the request
      // never reached it. Both come from somewhere that owns the words - this page composes
      // neither.
      const message = err?.response?.data?.message || OPERATOR_CANCEL_UNREACHED;
      setCancelNotice(message);
      setToast({ message, type: "error" });
    } finally {
      setCancelling(false);
    }
  };

  useEffect(() => {
    if (orderId) fetchOrder();

  }, [orderId]);

  if (loading) {
    return (
      <div className='flex justify-center items-center min-h-screen bg-gradient-to-br from-gray-900 to-gray-800'>
        <Loader2 className='animate-spin w-8 h-8 text-blue-500' />
      </div>
    );
  }
  if (error) {
    return <div className='flex justify-center items-center min-h-screen bg-gradient-to-br from-gray-900 to-gray-800'><p className='text-center text-lg text-red-500 py-10'>{error}</p></div>;
  }
  if (!order) {
    return <div className='flex justify-center items-center min-h-screen bg-gradient-to-br from-gray-900 to-gray-800'><p className='text-center text-lg text-red-500 py-10'>Order not found.</p></div>;
  }


  // Where the delivery is, read from the one list the API and both screens share.
  // This page kept its own five names, and that second opinion is how it came to
  // show "Ordered" for a delivery that was cancelled (row 1431).
  //
  // The order's own word folds in first, the way the seller's page does it. Cancellation no longer
  // writes `deliveryStatus` (order-cancel.ts), so an order cancelled before packing keeps the
  // parcel's last real step - and this page drew step 1 of five in orange on an order whose own text
  // twelve lines above said nothing could put it back, while the seller read the red cancelled
  // banner for the same order. The card has had that arm all along; this page was feeding it the
  // column alone.
  //
  // The `parcelArrived` exception is not optional. #1545 writes a close that ends the order and
  // leaves the delivery alone on purpose - the cash never came, the parcel did - so without it a
  // delivered parcel would print "The order will not be delivered" over a delivery that happened.
  const parcelArrived = order.deliveryStatus === "Delivered";
  const deliveryProgress: ReturnType<typeof deliveryProgressOf> =
    order.status === "Cancelled" && !parcelArrived
      ? { kind: "cancelled" }
      : deliveryProgressOf(order.deliveryStatus);
  const currentStatusIdx =
    deliveryProgress.kind === "step" ? deliveryProgress.index : -1;
  // A cancelled order cannot move: the route refuses it whichever field carries
  // the word. Nothing here offers a way back - reviving a cancelled delivery is
  // an operator decision that does not exist yet (row 1419).
  // The word this page prints for the order's status, and the only place it comes from: the fold
  // when it could be read, and "Unknown" when it could not. Not `order.status` as a fallback - the
  // column is what the disagreement is about, so printing it here would hide the rows this reads
  // differently from the list.
  // The headline's label, which is the one word the other screens print. `state.status` was the
  // first cut's read and it is not this word: it carries no refund or delivery vocabulary, so a
  // refunded order read `Paid` here while the dashboard badge read `Refunded`. The unavailable
  // pair's label is a sentence, not a word, and a chip-width line prints `Unknown` for it - the
  // same rule the dashboard badge follows.
  const headlineLabel = order.orderHeadline?.label ? String(order.orderHeadline.label) : null;
  const foldedStatus =
    headlineLabel && headlineLabel !== ORDER_HEADLINE_UNAVAILABLE.label ? headlineLabel : "Unknown";
  // The fold's ending beside the column's, the same read the seller's page makes: #2739 moved the
  // routes onto `wasCancelled`, so a row whose log ended it and whose column was rewritten after
  // (dispute_resolved with resolution delivered) greyed "Reverse one step" from one source while
  // "Update Delivery Status" stayed live from the other, on one page and one fact. The parcel
  // POSITION stays the column's - the fold declines that question on a row its log ended.
  const isCancelled =
    order.status === "Cancelled" ||
    deliveryProgress.kind === "cancelled" ||
    order.state?.wasCancelled === true;
  // The ending and the parcel's position disagreeing: the stepper draws where the parcel got to,
  // and the sentence says which fact the reader is looking at.
  const endedWithParcelMoved =
    order.state?.wasCancelled === true && deliveryProgress.kind === "step";
  // A stored value outside the vocabulary. The route can still take such an
  // order to the first step - its own comment says it is "recovered, not
  // stranded" - so the control names the value it read and offers that one step.
  const unknownStatus =
    deliveryProgress.kind === "unrecognised" ? order.deliveryStatus : null;
  // A step can be undone when there is one behind it. The ladder is the shared one the select
  // draws, so the control cannot offer a reversal of a step the route does not know, and a
  // cancelled order has no control at all - the same rule the select follows.
  const currentStepIndex = (DELIVERY_STEPS as readonly string[]).indexOf(
    String(order.deliveryStatus ?? "Ordered")
  );
  const canReverseStep = !isCancelled && currentStepIndex > 0;

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-950 to-gray-900 pb-10">
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
      <div className="sticky top-0 z-30 bg-gradient-to-r from-gray-950/95 to-gray-900/95 backdrop-blur-md border-b border-gray-800 py-4 px-4 sm:px-8 flex items-center justify-between shadow-md">
        <button
          className='text-white flex items-center gap-2 font-semibold hover:underline focus:outline-none'
          onClick={() => router.push("/dashboard/orders")}
          aria-label="Go back to dashboard"
        >
          <ArrowLeft />
          <span className="hidden sm:inline">Back to Orders</span>
        </button>
        {/* The number the buyer reads out, from the one helper the buyer's and the
            seller's screens use. Falls back to the old fragment for a row written before
            the numbers existed. */}
        <span className="text-gray-200 font-bold text-lg">Order {orderReferenceOf(order)}</span>
        <span className="text-xs text-gray-400">{formatMoment(order.createdAt)}</span>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-8 mt-8">
        {/* Stepper */}
        <section className="mb-10">
          <div className="bg-gray-800/80 rounded-xl shadow-lg p-6">
            {/* Every kind of delivery gets the same card the seller's page draws,
                from one component, so the two screens cannot describe the same fact
                differently (row 1431). The step case used to keep this page's own
                drawing, and it had drifted from the shared one: blue where the shared
                stepper is orange, smaller circles, a thinner connector - three of the
                five colours on the row wrong, and nothing drew the two side by side to
                notice (row 216, row 1443). */}
            {endedWithParcelMoved ? (
              <p className="mb-4 text-sm text-gray-300" data-testid="ended-parcel-position">
                This order ended, and the parcel had already moved. The position below is where the
                parcel got to.
              </p>
            ) : null}
            <div className="mb-6">
              <DeliveryProgressCard progress={deliveryProgress} audience="admin" />
            </div>
            {(order.deliveryConfirmReminderSentAt || order.deliveryConfirmReminderAttemptedAt) && (
              // One line, and only when there is something to say. The sent stamp is the
              // reminder that reached the buyer; the attempt without it is a send that failed,
              // which is the row that now waits instead of auto-confirming at day seven - so an
              // operator reading it knows the buyer was never asked and the order needs a person.
              <p className="mb-6 text-sm text-gray-300" data-testid="receipt-reminder-state">
                {order.deliveryConfirmReminderSentAt
                  ? `Receipt reminder sent ${formatMoment(order.deliveryConfirmReminderSentAt)}.`
                  : `Receipt reminder attempted ${formatMoment(order.deliveryConfirmReminderAttemptedAt!)} and the send failed, so the buyer was not reached. The order does not auto-confirm until a reminder reaches them, so it waits for a person.`}
              </p>
            )}
            <div className="flex flex-col sm:flex-row items-center gap-4">
              {isCancelled ? (
                // No control at all: a disabled select says "you may not", and the
                // truth is that nobody can, because the route refuses every change
                // to a cancelled order and no route reopens one. It carries no
                // "Update Delivery Status" heading either, for the same reason
                // (row 1431).
                <div className='flex flex-col gap-3'>
                  <span data-testid="status-cancelled" className='text-sm text-gray-300'>
                    Nothing on this screen can put it back.
                  </span>
                  {/* The one fact an operator can add to a cancelled order, and the only
                      place they can add it (row 1442). It records that the refund was paid
                      by hand and never recorded here, which is what keeps the unattended
                      sweep from paying the buyer a second time. */}
                  <button
                    type="button"
                    data-testid="declare-hand-payout"
                    onClick={handleDeclareHandPayout}
                    disabled={declaring || Boolean(order.handPayoutUnrecordedDeclaredAt)}
                    className='self-start text-sm font-semibold text-white bg-orange-600 hover:bg-orange-700 disabled:bg-gray-700 disabled:text-gray-400 px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-orange-400'
                  >
                    {declaring
                      ? "Recording..."
                      : order.handPayoutUnrecordedDeclaredAt
                        ? "Hand payout already declared"
                        : "Declare the refund was paid by hand"}
                  </button>
                  <span className='text-xs text-gray-400'>
                    Use this when the buyer was refunded outside this system. It stops the
                    automatic sweep from paying them again; it does not pay anyone.
                  </span>
                </div>
              ) : (
              <>
              <label htmlFor="status-select" className='text-sm font-semibold text-gray-300'>
                Update Delivery Status:
              </label>
              <select
                id="status-select"
                ref={statusSelect}
                value={pendingStep ?? unknownStatus ?? order.deliveryStatus}
                onChange={handleStatusChange}
                disabled={updating}
                className={`border border-gray-700 bg-gray-900 text-gray-200 px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 transition duration-150 ${
                  // Room for "Stored:" in front of a free-string value; at 180px it
                  // clipped to "Stored: Returne" at 1280 (row 1431).
                  unknownStatus !== null ? "min-w-[240px]" : "min-w-[180px]"
                }`}
              >
                {unknownStatus !== null && (
                  // "Stored:" and not the bare value: a select reads as the current
                  // choice, so a bare "Returned" in a picker of steps reads as a
                  // step name. The prefix cannot be read that way and the sentence
                  // beside the control says the rest (row 1431).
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
                    disabled={idx < currentStatusIdx || idx > currentStatusIdx + 1}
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
                <span data-testid="status-unknown" className='text-xs text-gray-400'>
                  Its stored status is not a delivery step this page knows. Choosing Ordered puts
                  the order back on the ladder.
                </span>
              )}
              {updating && <Loader2 className='animate-spin w-4 h-4 text-blue-500 ml-2' />}
            </div>
            {/* The question the picker used to skip. It names what the chosen step does that
                choosing the step before it again does not undo, so the answer is given with the
                cost in front of it rather than after the order has already moved. */}
            {pendingStep !== null && (
              <div
                data-testid="delivery-step-confirm"
                className="mt-3 flex flex-col gap-3 rounded-md border border-amber-700/60 bg-amber-950/30 p-4"
              >
                <p className="text-sm text-gray-200">
                  <span className="font-semibold">Move this order to {pendingStep}?</span>{' '}
                  {stepConsequenceOf(pendingStep)}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="delivery-step-confirm-yes"
                    onClick={handleStatusChangeConfirmed}
                    disabled={updating}
                    className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold px-4 py-2 rounded-md transition duration-150"
                  >
                    {updating ? 'Moving...' : `Move it to ${pendingStep}`}
                  </button>
                  <button
                    type="button"
                    data-testid="delivery-step-confirm-no"
                    onClick={handleStatusChangeAbandoned}
                    disabled={updating}
                    className="bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-gray-100 text-sm font-semibold px-4 py-2 rounded-md transition duration-150"
                  >
                    Leave it at {order.deliveryStatus}
                  </button>
                </div>
              </div>
            )}
            {/* Undoing a step, on the card that moves it. The forward control offers one step
                ahead and disables everything behind it, which is right - and it left a mis-click
                with no correction at all: the parcel never arrived, the order says it did, and
                the seller's release clock is counting from a delivery that did not happen. The
                route behind this is admin-only and asks for a code; the reason is required
                because the order's log records who undid it and why. */}
            {/* The buyer's receipt, recorded on their behalf. The buyer's own confirmation is what
                the shop's release clock runs from now, and the seller cannot write it - so an
                operator who telephoned the buyer is the second witness this platform otherwise
                lacks. Shown only where the route would accept it: delivered, nothing recorded yet,
                and no delivery problem open. The reason is the accountability: it is written on the
                order's log with the admin's name and the value it replaced, and the buyer sees the
                record on their own page. */}
            {order.deliveryStatus === "Delivered" && !order.deliveryConfirmedAt && !order.deliveryDisputedAt && (
              <div className="mt-4 flex flex-col sm:flex-row sm:items-center gap-3" data-testid="record-receipt">
                <label htmlFor="receipt-reason" className='text-sm font-semibold text-gray-300'>
                  Buyer confirmed receipt:
                </label>
                <input
                  id="receipt-reason"
                  value={receiptReason}
                  onChange={(e) => setReceiptReason(e.target.value)}
                  placeholder="How did they confirm - e.g. called the buyer, confirmed receipt"
                  maxLength={500}
                  disabled={recordingReceipt}
                  className="flex-1 min-w-0 border border-gray-700 bg-gray-900 text-gray-200 px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 transition duration-150"
                />
                <button
                  type="button"
                  onClick={handleRecordReceipt}
                  disabled={recordingReceipt || receiptReason.trim() === ""}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-gray-100 text-sm font-semibold px-4 py-2 rounded-md transition duration-150"
                >
                  {recordingReceipt ? "Recording..." : "Record the buyer's confirmation"}
                </button>
              </div>
            )}
            {canReverseStep && (
              <div className="mt-4 flex flex-col sm:flex-row sm:items-center gap-3" data-testid="reverse-step">
                <label htmlFor="reverse-reason" className='text-sm font-semibold text-gray-300'>
                  Undo one step:
                </label>
                <input
                  id="reverse-reason"
                  value={reverseReason}
                  onChange={(e) => setReverseReason(e.target.value)}
                  placeholder="Why is this step being undone?"
                  maxLength={500}
                  disabled={reversing}
                  className="flex-1 min-w-0 border border-gray-700 bg-gray-900 text-gray-200 px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 transition duration-150"
                />
                <button
                  type="button"
                  onClick={handleReverseStep}
                  disabled={reversing || reverseReason.trim() === ""}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-gray-100 text-sm font-semibold px-4 py-2 rounded-md transition duration-150"
                >
                  {reversing ? "Reversing..." : "Reverse one step"}
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Cancelling the order, on the page the operator reaches it from. The route behind this
            existed with no screen calling it, so a fraud, a duplicate or a wrong item had no door
            a person using the admin could open.
            The control is present but disabled where this page can see the route refusing, and it
            says why: an operator who cannot see the reason opens a case instead, and a grey button
            with no sentence is the same as a missing one. The boundary is the shared rule the route
            reads (`isCancellableDeliveryStatusByOperator`), not a second copy of "Packed and not
            beyond"; the case sentence is the route's own, carried on the payload.
            It is not every refusal the route holds: an order already being refunded, or under a
            dispute, is refused by `refundStateRefusesCancel` and this page does not carry that
            state, so the control stays enabled there and the route's own sentence lands in the
            notice. Said plainly rather than implied, because "disabled when the route would refuse"
            was wider than what the page can know. */}
        <section className="mb-10">
          <div className="bg-gray-800/80 rounded-xl shadow-lg p-6" data-testid="cancel-order">
            <h2 className='text-lg font-semibold text-gray-100 mb-2'>Cancel this order</h2>
            <p className='text-sm text-gray-400 max-w-3xl mb-4'>
              The order ends, the units go back to the seller&apos;s stock and any coupon on it is
              released. If money is owed back, the refund is sent back through the payment provider;
              where it cannot be sent, a person settles it from the refunds queue.
            </p>
            {(() => {
              const shipped = !isCancellableDeliveryStatusByOperator(order.deliveryStatus);
              const heldByCase = String(order.cancelHeldByCase ?? "").trim();
              const alreadyCancelled = order.status === "Cancelled";
              const blocked = alreadyCancelled
                ? "This order is already cancelled."
                : heldByCase || (shipped ? `It is already ${String(order.deliveryStatus).toLowerCase()}, and the door for a parcel with a carrier is a return, which is not built yet.` : "");
              // The control is present in every state and visibly off when it cannot be used. A
              // blocked card that shows only a sentence reads as a page that failed to load the
              // control: the operator was told there is a cancel and cannot find one.
              return (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                    <label htmlFor="cancel-reason" className='text-sm font-semibold text-gray-300'>
                      Why:
                    </label>
                    <input
                      id="cancel-reason"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      placeholder="Why cancel it?"
                      maxLength={500}
                      disabled={cancelling || Boolean(blocked)}
                      className="flex-1 min-w-0 border border-gray-700 bg-gray-900 text-gray-200 px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 transition duration-150 disabled:opacity-50"
                    />
                    <button
                      type="button"
                      onClick={handleCancelOrder}
                      disabled={cancelling || Boolean(blocked) || cancelReason.trim().length < 5}
                      className="bg-red-700 hover:bg-red-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-semibold px-4 py-2 rounded-md transition duration-150"
                    >
                      {cancelling ? "Cancelling..." : "Cancel the order"}
                    </button>
                  </div>
                  {blocked && (
                    <p className='mt-3 text-sm text-yellow-300' data-testid="cancel-blocked">
                      {blocked}
                    </p>
                  )}
                </>
              );
            })()}
            {cancelNotice && (
              <p className='mt-3 text-sm text-gray-200' data-testid="cancel-notice">{cancelNotice}</p>
            )}
          </div>
        </section>

        {/* Order Summary Card */}
        <section className="mb-10">
          <div className="bg-gradient-to-br from-gray-900 to-gray-800 rounded-xl shadow-lg p-6 flex flex-col sm:flex-row gap-8">
            <div className="flex-1 space-y-3">
              {/* items-start, not items-center: a buyer or shop name can wrap to three lines,
                  and a centred label then sits beside the middle one, so the words that say
                  whose order this is become the hardest to find on the card. The same shape
                  the discount row below already uses for the same reason. */}
              {order.user && (
                <div className="flex items-start gap-2">
                  <span className='font-semibold text-gray-300'>Buyer:</span>
                  <span className='text-gray-100'>
                    {order.user.name || "Unnamed buyer"}
                    {order.user.email ? ` (${order.user.email})` : ""}
                  </span>
                </div>
              )}
              {/* The shop, beside the buyer. The page named the buyer and not the shop, so
                  an admin arriving from a queue row could see who paid and not who owes the
                  order - and the case panel's own sentence debits "the shop's balance"
                  without a name anywhere on the screen. */}
              {order.shop?.name && (
                <div className="flex items-start gap-2">
                  <span className='font-semibold text-gray-300'>Shop:</span>
                  <span className='text-gray-100'>{order.shop.name}</span>
                </div>
              )}
              <div className="flex items-start gap-2">
                {/* The label follows the field it reads, and that field is the fold. It used to be
                    `order.status`, the column a writer last stored - so this page could print Paid
                    on an order the admin orders list printed as Cancelled, two files apart, from
                    the same database. The fold is derived from the order's own log and is what the
                    list and the buyer's page already print.
                    When the fold cannot be read the row says Unknown rather than falling back to
                    the column: a fallback would print the stored value on exactly the rows that
                    are already wrong, and hide the disagreement instead of showing it. */}
                <span className='font-semibold text-gray-300'>Order status:</span>
                {/* Green is the page's verdict on the money, so it follows the
                    same predicate as the label below: a refunded order still
                    reads Paid in the database and must not wear green. */}
                <span className={`font-bold ${paid ? 'text-green-500' : 'text-yellow-400'}`}>{foldedStatus}</span>
              </div>
              <div className="flex items-start gap-2">
                {/* The line holds the order's total, so that is what it is called
                    until the money has arrived. "Total Paid" over a pending cash
                    order told support the money was in when it was not. */}
                <span className='font-semibold text-gray-300'>{orderTotalLabel(order ?? {}, order?.status === 'Paid' && !moneyCameBack)}</span>
                <span className='font-bold text-blue-400'>{formatEgp(order.total)}</span>
              </div>
              {(refundOnRecord || refundCaseWord || refundPayerWord) && (
                // The word, not the money: the amounts are their own row. Yellow is the
                // colour this card already uses for the status that is not the good case
                // (a refunded order's "Paid"), and green here would say the shop kept it.
                //
                // The row is drawn on the order's evidence, not on one column: an order
                // can carry the committed figure and a bank's loss with no refund status,
                // and hiding the row for that shape is what made the card read as untouched.
                // When the state itself is the missing part, the row says so - an admin who
                // cannot see a refund must not be told there is none.
                <div className="flex items-start gap-2">
                  <span className='font-semibold text-gray-300'>Refund:</span>
                  <span className='font-bold text-yellow-400'>
                    {refundPayerWord ?? refundWord ?? refundCaseWord ?? refundWordFallback}
                  </span>
                </div>
              )}
              {order?.paymentCaveat ? (
                // The word above says nobody has paid this back yet; this says why, and it is the
                // server's sentence rather than one composed here. Drawn only when the row still
                // carries it, which the server decides from the stamp and the status together - a
                // refused row that was settled since carries nothing.
                <div className='mt-1 text-[11px] leading-snug text-amber-400'>
                  {order.paymentCaveat}
                </div>
              ) : null}
              {order?.refundProviderSaidNoneAt ? (
                // Both facts on one row, and neither is the other's negation: the order's own
                // figure records a refund that went back, and the provider said it holds none. The
                // close used to settle that disagreement by erasing the refund, which credited the
                // seller for money the buyer had back (row 4,439); now the row keeps the refund and
                // says who disagreed and when. A person reading "refunded" here needs this line
                // before treating the money as still owed.
                <div className='mt-1 text-[11px] leading-snug text-amber-400' data-testid="provider-said-none">
                  The payment provider reported no refund on this payment on{" "}
                  {formatMoment(order.refundProviderSaidNoneAt)}, while this order's own record says
                  money went back. The refund above stands; check the provider before treating it as
                  not sent.
                </div>
              ) : null}
              {order?.refundNote ? (
                // The sentence the close itself wrote onto the row, and the only place a closed
                // chargeback loss keeps its figure: the row leaves the work queue on the stamp, so a
                // person meets this by opening the order, and the number has to be there when they
                // do. Rendered as the server wrote it - the note is a historical fact about that
                // close, and composing it here would be a second reading of figures that have moved.
                <div
                  data-testid='order-refund-note'
                  className='mt-1 text-[11px] leading-snug text-gray-400'
                >
                  {order.refundNote}
                </div>
              ) : null}
              <RefundRecordRefusals refusals={order?.refundRecordRefusals} />
              {order && (
                // The money, as its own row rather than inside the word above (row 1354):
                // the figure is the order's, the word is the state, and a reader looking
                // for one should not have to read the other. Drawn for every order, because
                // a row that disappears is indistinguishable from an order where nothing
                // came back; "None recorded on the order" is the answer for both, and it is the true one.
                <div className="flex items-start gap-2">
                  <span className='font-semibold text-gray-300'>Refunded:</span>
                  <span className='font-bold text-yellow-400'>
                    {refundedRowText(order, panelFigures)}
                  </span>
                </div>
              )}
              {order.discountAmount > 0 && (
                // items-start, not items-center: a caveat can wrap to two or three lines, and a
                // centred label then sits beside the middle line, with the value's first line
                // above it and its last below. That is the raggedness the reviewer measured.
                //
                // A live code keeps the exact markup it had before this cut - one green span
                // holding the whole line - so nothing about a signed row can move. Only a
                // caveat splits into two spans: the amount stays green, and the note that says
                // the terms are not shown takes the muted colour this page already uses for
                // secondary text.
                <div className="flex items-start gap-2">
                  <span className='font-semibold text-gray-300'>Discount:</span>
                  {(() => {
                    const d = orderDiscountParts(order.discountAmount, order.couponCode, order.couponCodeUsed, order.createdAt);
                    if (!d.caveat) {
                      return (
                        <span className='text-green-400 font-semibold'>
                          {orderDiscountLine(order.discountAmount, order.couponCode, order.couponCodeUsed, order.createdAt)}
                        </span>
                      );
                    }
                    return (
                      <span>
                        <span className='text-green-400 font-semibold'>{d.amount}</span>{" "}
                        <span className='text-gray-400'>({d.note})</span>
                      </span>
                    );
                  })()}
                </div>
              )}
              {couponUsed && (
                <div className="flex items-center gap-2">
                  <span className='font-semibold text-gray-300'>Coupon Used:</span>
                  <span className='text-blue-400 font-semibold'>{couponUsed}</span>
                </div>
              )}
            </div>
            {order.shippingAddress && (
              <div className="flex-1">
                <h2 className='text-md font-semibold text-gray-200 mb-2'>Shipping Address</h2>
                <div className="text-gray-300 text-sm space-y-1">
                  <div><span className='font-semibold'>Street:</span> {order.shippingAddress.street}</div>
                  <div><span className='font-semibold'>City:</span> {order.shippingAddress.city}</div>
                  <div><span className='font-semibold'>Zip Code:</span> {order.shippingAddress.zip}</div>
                  <div><span className='font-semibold'>Country:</span> {order.shippingAddress.country}</div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* The case on this order, whatever the order's own refund state says.

            This used to mount only when the order read "manual_pending", which is the
            state a case's own decision writes. So the panel appeared for the hand payout
            and for nothing else, and two kinds of case fell outside it - both of which
            send a person here:

            - a case the payment provider already refunded, where the order reads
              "refunded" and only the case route can close it. That is exactly the row
              the refunds queue links here with "Open the case";
            - a case still open or waiting on the seller, which is what the escalation
              notice links to and what the new cases list opens.

            On both, the old condition rendered a page with no case on it, so the link
            went somewhere that could not do the thing it was sent to do.

            Nothing is assumed by widening it: the panel reads the case itself and draws
            nothing when the order has none, so an order without a case is unchanged
            apart from that one read. What the old condition really protected was the
            panel's own sentences, which described a decided case - an amount already
            agreed, a refund already recorded - and would have been false on an undecided
            one. Those sentences now branch on the case's state instead, which is the
            fact they were standing in for. */}
        {/* Keyed by the order it is showing. The panel holds per-order state - the row, the
            read's own state, the loading flag - and without a key one instance survives
            navigation between order pages: a 429 on order A stayed on screen for order B, and
            order A's case, with its decision controls, was drawn under order B's reference
            while B loaded. A click in that window acts on the previous order's case. A key
            makes that state per-order by construction rather than by remembering to reset
            each field the next time one is added. */}
        <CaseRefundPanel
          key={order.id}
          orderId={order.id}
          orderRef={`Order ${orderReferenceOf(order)}`}
          orderStatus={order.status}
          // The two numbers the refund form prints: what the order took, and what a
          // refund has already committed. Both are on this page's own read of the
          // order, so the form needs no second request and no new field.
          orderTotalMinor={orderTotalMinorOf(order.total)}
          orderRefundedMinor={Number(order.refundedMinor ?? 0)}
          // The two columns that say the bank has this payment: an open dispute, and a decided loss.
          // The panel shuts the refund door on both rather than offering a control the server refuses.
          paymentRefundStatus={order.refundStatus ?? null}
          paymentChargebackLostAt={order.chargebackLostAt ?? null}
          // The server's sentence for a refused refund, the same one the top of this page
          // prints. The panel offers the payout, so the warning belongs beside the control as
          // well as above the fold: the person who sends the money should not have to scroll
          // back past the order to be told the provider may already have sent it.
          paymentCaveat={order?.paymentCaveat ?? null}
          onOrderRefundFigures={onOrderRefundFigures}
          // The lines a refund gives back. A decision names them by id, and the admin's
          // read carries each line's id for that reason alone; the row's own figures are
          // what the line is, how many, and what it cost - never what is left on it,
          // which only the route knows.
          orderLines={(order.items ?? []).map((item: any) => ({
            id: item.id,
            productId: item.productId,
            title: item.product?.title,
            quantity: item.quantity,
            price: item.price,
          }))}
        />

        <div className="border-t border-gray-800 my-10" />
        <section>
          <h2 className='text-xl font-bold text-gray-200 mb-6'>Order Items</h2>
          <div className='grid grid-cols-1 sm:grid-cols-2 gap-6'>
            {order.items.map((item) => (
              <div
                key={item.productId}
                className='bg-gray-900 rounded-xl shadow-md p-5 flex gap-5 items-center hover:shadow-lg transition-shadow duration-200'
              >
                <img
                  src={item.product?.images?.[0]?.url || IMAGE_FALLBACK}
                  alt={item.product?.title || "Product image"}
                  className='w-20 h-20 object-cover rounded-lg border border-gray-800 bg-gray-700 flex-shrink-0'
                  onError={onImageError}
                />
                <div className='flex-1 min-w-0'>
                  <p className='font-semibold text-gray-100 truncate'>{item.product?.title || "Unnamed Product"}</p>
                  <p className='text-sm text-gray-400'>Quantity: <span className="text-gray-200 font-medium">{item.quantity}</span></p>
                  {item.selectedOptions && Object.keys(item.selectedOptions).length > 0 && (
                    <div className='text-xs text-gray-400 mt-1 flex flex-wrap gap-2'>
                      {Object.entries(item.selectedOptions).map(([key, value]) =>
                        value && (
                          <span key={key} className='bg-gray-800 px-2 py-1 rounded font-medium capitalize'>
                            {key}: {value}
                          </span>
                        )
                      )}
                    </div>
                  )}
                </div>
                <div className='text-right'>
                  {/* The unit price, labelled. `item.price` is the price of one, and the order
                      total is `sumLineAmounts` of `quantity * sale_price`, rounded once and taken
                      after the shop discount - so a bare figure here read as the line's money and
                      left an admin adding card figures to a sum that does not match the total
                      below them (row 1356). "Each" is true on every order, discounted or not, and
                      it stops the reader summing at all; a line amount would replace one mismatch
                      with a smaller one on any discounted order. */}
                  <p className='text-lg font-bold text-blue-400'>
                    {formatEgp(item.price)} <span className='text-xs font-medium text-gray-400'>each</span>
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