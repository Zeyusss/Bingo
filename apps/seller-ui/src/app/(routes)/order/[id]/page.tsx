"use client";
import React, { useEffect, useState } from "react";
import { ArrowLeft, Loader2, CheckCircle2, XCircle } from "lucide-react";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { useParams, useRouter } from "next/navigation";
import { formatEgp } from "@packages/utils/currency";
import { updateStatusMessage } from "apps/seller-ui/src/shared/utils/update-status-message";
import { shortOrderId } from "apps/seller-ui/src/shared/utils/short-order-id";
import { orderPaymentSummary } from "apps/seller-ui/src/shared/utils/order-payment-summary";
import { DELIVERY_STEPS, deliveryProgressOf } from "@packages/utils/delivery-status";
import type { DerivedOrderState } from "@packages/utils/order-state";
import DeliveryProgress from "packages/ui/components/delivery-progress";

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
  total: number;
  discountAmount: number;
  couponCode?: CouponCode;
  createdAt: string;
  shippingAddress?: ShippingAddress;
  // A refunded order has had the money taken back, so it is not paid either.
  refundStatus?: string | null;
  // The refund figures, in minor units, read by `orderPaymentSummary` through
  // `netRevenueOf`. The seller's order detail carries them and the other two
  // audiences do not: the buyer's page has its own refund copy and the admin
  // reads the queue.
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundOwedMinor?: number | null;
  refundUnattributedAt?: string | null;
  // The date promised to the buyer when this order shipped. The server fills it
  // from the seller's input, or seven days from the moment of shipping when the
  // seller left it empty.
  estimatedDeliveryAt?: string | null;
  // Who set that date: "seller", "admin_override" or "platform_default".
  estimatedDeliverySource?: string | null;
  items: OrderItem[];
}

const fallbackImg = "/placeholder.png";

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
  const paid = order?.stateKnown && order.state
    ? order.state.moneyState === "paid"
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

  useEffect(() => {
    if (orderId) fetchOrder();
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
  // The route refuses an order whose status OR delivery status says Cancelled
  // ("This order was cancelled."), so the page reads both, the way the admin
  // page does. Reading only the delivery status left a live select on an order
  // the route would refuse every time (row 1439).
  const deliveryProgress: ReturnType<typeof deliveryProgressOf> =
    order.status === "Cancelled"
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
  const deliveryCancelled = deliveryProgress.kind === "cancelled";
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
  const payment = orderPaymentSummary(order, paid, order?.state ?? null);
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
          Order #{shortOrderId(order.id)}
        </span>
        <span className="text-xs text-gray-600 font-[Work Sans]">
          {new Date(order.createdAt).toLocaleString()}
        </span>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-8 mt-8">
        {/* Stepper */}
        <section className="mb-10">
          <div className="bg-white rounded-2xl shadow-lg p-6 border border-orange-100">
            <div className="mb-6">
              <DeliveryProgress progress={deliveryProgress} audience="seller" />
            </div>
            <div className="flex flex-col sm:flex-row items-center gap-4">
              {deliveryCancelled ? (
                // The banner above already says the delivery was cancelled, so this
                // says the one thing it does not, and only what this screen can
                // speak for: whether a cancelled delivery can be revived elsewhere
                // is not this page's to claim. It is also not labelled "Update
                // Delivery Status" - a heading over an action the screen does not
                // have is the same lie as a disabled select reading "Ordered"
                // (row 1431).
                <span data-testid="status-cancelled" className="text-sm text-gray-700 font-[Work Sans]">
                  Nothing on this screen can put it back.
                </span>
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
                  <label className="flex items-center gap-2 text-sm text-gray-700 font-[Work Sans]">
                    Estimated delivery (optional)
                    <input
                      type="date"
                      value={estimatedDelivery}
                      onChange={(e) => setEstimatedDelivery(e.target.value)}
                      disabled={updating}
                      min={new Date().toISOString().slice(0, 10)}
                      // The server refuses anything past 60 days as well: this only
                      // saves the seller the round trip.
                      max={new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}
                      className="border border-gray-300 bg-white text-gray-800 px-3 py-2 rounded-full focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                    />
                  </label>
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
                  {new Date(order.estimatedDeliveryAt).toLocaleDateString("en-GB", {
                    // A promise is a calendar date, so it is read in UTC: a
                    // seller west of UTC used to see the day before for the
                    // same promise.
                    timeZone: "UTC",
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                  })}
                </span>
                {/* The seller did not always choose this date: when they leave
                    the field empty the platform promises seven days, and an
                    admin can override it. Saying so is the difference between a
                    promise the seller made and one they are being held to.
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
                  src={item.product?.images?.[0]?.url || fallbackImg}
                  alt={item.product?.title || "Product image"}
                  className="w-20 h-20 object-cover rounded-xl border border-orange-200 bg-gray-50 flex-shrink-0"
                  onError={(e) => {
                    (e.target as HTMLImageElement).src = fallbackImg;
                  }}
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
