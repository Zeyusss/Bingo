'use client'
import {loadStripe,Appearance} from "@stripe/stripe-js";
import {Elements} from "@stripe/react-stripe-js"
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { XCircle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useRouter } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import CheckoutForm from "apps/user-ui/src/shared/components/checkout/checkoutForm";
import { formatEgp } from "@packages/utils/currency";
import OrderSummary from "apps/user-ui/src/shared/components/checkout/orderSummary";
import { hasRouteCode } from "@packages/utils/http/retry-policy";
import Link from "next/link";
import { CHECKOUT_UNCONFIRMED } from "apps/user-ui/src/utils/checkout-unconfirmed-copy";


// The publishable key decides whether a card form can exist at all, and it is
// read once here rather than at the point of mounting: loadStripe called with an
// empty string rejects with its own console error before any render guard could
// run, so a deployment that lost the key produced an error nobody could act on
// instead of the sentence below. Without a key the page keeps the
// card-unavailable state and cash on delivery, which is what a buyer sees when a
// seller has no payment account.
const stripePublishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLIC_KEY;
const stripePromise = stripePublishableKey ? loadStripe(stripePublishableKey) : null;

// The sentence for a checkout that no longer exists. The server sends it with
// the code, but the screen is guarded on the state being non-empty, so a refusal
// that carried the code and no message would otherwise leave the buyer on a page
// with no card form and no explanation. This is the same sentence the server
// uses, and it is the fallback for both places the code can arrive.
const CHECKOUT_GONE_FALLBACK =
    "This checkout is no longer open, so nothing has been charged. Please start again from your cart.";

// What a buyer is told when the page could not even load the checkout, or the
// payment could not be started, for a reason that is not a refusal: a 5xx, a
// dropped connection. Nothing was charged and nothing was refused, so the honest
// thing is to say so and offer the same request again. The server's own words in
// this case are the error middleware's "Internal Server Error", which is not a
// sentence for a buyer.
const TRANSIENT_CHECKOUT_FAILURE =
    "We could not reach the payment service just now. Nothing has been charged.";
const TRANSIENT_CARD_FAILURE =
    "We could not start the card payment just now, and nothing has been charged. Try again.";

function CheckoutContent({ cashEnabled }: { cashEnabled: boolean }) {
    const [clientSecret,setClientSecret] = useState("");
    const [cartItems,setCartItems] = useState<any[]>([]);
    const [coupon,setCoupon] = useState();
    const [loading,setLoading] = useState(true);
    const [error,setError] = useState<string | null>(null);
    const [cardUnavailable,setCardUnavailable] = useState(false);
    // What the server said when card payment could not start. It used to be
    // thrown away and replaced with one generic line, so a specific instruction -
    // "This checkout has closed. Please start again from your cart." - reached
    // the buyer as "Card payment is not available for this order right now".
    const [cardUnavailableReason,setCardUnavailableReason] = useState<string | null>(null);
    // The server closed the checkout: the cash-on-delivery button cannot work
    // either, so it is not offered. On any other refusal the session is alive
    // and cash is still a real option.
    const [checkoutClosed,setCheckoutClosed] = useState(false);
    // The server could not hold the checkout open. Nothing was charged, the
    // session is still alive, and the same page can ask again - so this refusal
    // gets a retry instead of the dead end the other card refusals are.
    const [cardNotHeld,setCardNotHeld] = useState(false);
    // Bumped by that retry: the effect below re-runs the intent call for the
    // same session.
    const [cardAttempt,setCardAttempt] = useState(0);
    // The session is gone: it expired, or it was evicted between requests. There
    // is nothing left to pay for and nothing was charged, so this gets its own
    // screen with a way back to the cart. It must never reach the "Payment
    // Failed" branch below - that says a payment was attempted and failed, which
    // is false here, and it is the one thing a buyer would remember.
    const [checkoutGone,setCheckoutGone] = useState<string | null>(null);
    // The checkout itself could not be loaded: a 5xx or a dropped connection on
    // the verify call. Nothing was charged and nothing was refused, so this gets
    // its own screen with a retry that re-runs the same request - "Payment
    // Failed" would claim a payment was attempted and failed.
    const [verifyFailed,setVerifyFailed] = useState(false);
    // No session id in the URL. The page cannot tell which checkout this was, so it must not say
    // the payment failed or that nothing was charged: it may have gone through, and the order row
    // is what says whether it did.
    const [unconfirmed,setUnconfirmed] = useState(false);
    // Whether the failure on screen came with a route code. A coded refusal carries the sentence
    // that says what to do, so the page's own "go back and try checking out again" tail is advice
    // to retry under a sentence that has just refused it.
    const [errorCoded,setErrorCoded] = useState(false);
    const [placingOrder,setPlacingOrder] = useState(false);
    // A failed cash-on-delivery placement (a price change, a stock change) is
    // shown on the page, not instead of it, so the buyer can try again or pay
    // by card.
    const [codError,setCodError] = useState<string | null>(null);
    const [totalAmount,setTotalAmount] = useState<number | null>(null);
    // Delivery, in piasters, as the session recorded it. Printed as its own line so the total the
    // buyer authorises is a total they can add up.
    const [shippingMinor,setShippingMinor] = useState<number | null>(null);
    const searchParams = useSearchParams();
    const router = useRouter();

    const sessionId = searchParams.get("sessionId");

    useEffect(()=>{
        const fetchSessionAndClientSecret = async()=>{
            if(!sessionId){
                setUnconfirmed(true);
                setLoading(false);
                return;
            }

            try {
                const verifyRes = await axiosInstance.post(`/order/api/verify-payment-session?sessionId=${sessionId}`);

                const verified = verifyRes?.data?.session;
                const {totalAmount, shippingTotalMinor, sellers,cart,coupon} = verified ?? {};

                // A stored session the page cannot render is, to the buyer, the
                // same thing as one that is gone: there is nothing to pay for and
                // nothing was charged. It used to throw, and the throw reached the
                // catch below with no response data, so it landed on "Payment
                // Failed" - a statement about a payment that was never attempted
                // and a payment provider that was never called.
                if(!verified || !sellers || sellers.length === 0 || totalAmount === undefined || totalAmount === null){
                    setCheckoutGone(CHECKOUT_GONE_FALLBACK);
                    return;
                }
                setCartItems(cart);
                setCoupon(coupon);
                setTotalAmount(totalAmount);
                setShippingMinor(typeof shippingTotalMinor === 'number' ? shippingTotalMinor : null);
                // Card payment can fail (e.g. the seller has no payment account yet).
                // That should not block cash on delivery.
                try {
                    // No publishable key means no card form, so there is nothing an
                    // intent could be paid by. Minting one anyway would put a charge
                    // request on the provider for every buyer who opens a keyless
                    // checkout, and none of them could complete it. The page already
                    // shows the card-unavailable sentence in this state.
                    if (!stripePublishableKey) return;
                    const sellerStripeAccountId = sellers[0].stripeAccountId;
                    const intentRes = await axiosInstance.post("/order/api/create-payment-intent",
                        {
                            amount : totalAmount,
                            sellerStripeAccountId,
                            sessionId
                        }
                    )
                    setClientSecret(intentRes.data.clientSecret);
                } catch (intentError: any) {
                    console.error(intentError)
                    const refusal = intentError?.response?.data;
                    // The session is gone: nothing was charged, and a retry would
                    // only ask the same dead session again.
                    if (refusal?.code === "checkout_session_gone") {
                        setCheckoutGone(refusal?.message || CHECKOUT_GONE_FALLBACK);
                        return;
                    }
                    // Already paid, or still settling: the order is where they
                    // can see it, and a payment form there would be a second
                    // charge or a dead end.
                    // checkout_closed_with_order is the same instruction for a
                    // checkout that expired with an order nobody paid for: the
                    // order page shows where it actually stands.
                    const openOrder =
                        refusal?.details?.orderId &&
                        (refusal?.code === "payment_already_succeeded" ||
                            refusal?.code === "payment_processing" ||
                            refusal?.code === "checkout_closed_with_order");
                    if (openOrder) {
                        router.push(`/order/${refusal.details.orderId}`);
                        return;
                    }
                    // A 5xx is not automatically a blip. The error middleware fills an
                    // uncoded one with "Internal Server Error", which the amber note used to
                    // print to the buyer verbatim - so that case gets our own sentence and the
                    // retry that comes with it. But a route that decided something answers with
                    // a code and its own sentence, and that sentence is the one the buyer needs:
                    // RECORD_UNREADABLE says retrying will not clear it and to contact support,
                    // and replacing it with "try again in a moment" invites exactly the retry the
                    // code exists to stop. `hasRouteCode` is the retry policy's own answer to
                    // this question - a coded failure is a decision, so asking again cannot
                    // change it - and reading it a second way here is how the two drift apart.
                    // A 4xx is a refusal, code or no code, and keeps its own message or the
                    // page's generic sentence.
                    if (!refusal || ((intentError?.response?.status ?? 0) >= 500 && !hasRouteCode(intentError))) {
                        setCardUnavailableReason(TRANSIENT_CARD_FAILURE);
                        setCardNotHeld(true);
                        setCardUnavailable(true);
                        return;
                    }
                    setCardUnavailableReason(refusal?.message ?? null);
                    setCheckoutClosed(refusal?.code === "checkout_closed");
                    // `cardNotHeld` is what renders the "Try again" control inside the same
                    // paragraph as the reason, and it is only ever true for the code whose whole
                    // meaning is "ask again". A coded refusal gets no retry control, because the
                    // sentence beside it may be telling the buyer that retrying cannot clear it -
                    // advice and control disagreeing in one paragraph is how a buyer learns the
                    // page does not mean what it says.
                    // A hold that could not be extended is worth retrying: the
                    // server refused before any money moved, and the same
                    // session can be asked again.
                    setCardNotHeld(refusal?.code === "checkout_not_held");
                    setCardUnavailable(true);
                }
            } catch (error: any) {
                console.error(error)
                const refusal = error?.response?.data;
                // The session this page was opened for is gone. That is the
                // server telling us there is nothing to pay for, not a payment
                // that failed, and the buyer is sent back to their cart.
                if (refusal?.code === "checkout_session_gone") {
                    setCheckoutGone(refusal?.message || CHECKOUT_GONE_FALLBACK);
                    return;
                }
                // The server could not hold the checkout open. It keeps the
                // session alive on purpose so the same page can ask again, so
                // this is a retry and not a failed payment: "Payment Failed"
                // here would be a lie about money that was never taken.
                if (refusal?.code === "checkout_not_held") {
                    setCardUnavailableReason(refusal?.message ?? null);
                    setCardNotHeld(true);
                    setCardUnavailable(true);
                    return;
                }
                // The session expired and left an order nobody paid for. The
                // order page shows where it stands, so this is the same route
                // the intent call takes - the buyer who reloads the page lands
                // here, not there.
                if (
                    refusal?.code === "checkout_closed_with_order" &&
                    refusal?.details?.orderId
                ) {
                    router.push(`/order/${refusal.details.orderId}`);
                    return;
                }
                // A paid order whose session key is gone lands here, not on the
                // intent call: the succeeded handler deletes the session. It is
                // the same instruction as the intent branch above - open the
                // order - and the server sends details on both paid codes.
                if (
                    (refusal?.code === "payment_already_succeeded" ||
                        refusal?.code === "payment_processing") &&
                    refusal?.details?.orderId
                ) {
                    router.push(`/order/${refusal.details.orderId}`);
                    return;
                }
                // A 5xx with no code, or a request that never landed, is not a refusal: the
                // error middleware answers with "Internal Server Error" and no code. Nothing was
                // charged and the same request can be asked again, so it gets a retry instead of
                // a screen that says the payment failed. A coded 5xx is a decision - the same
                // distinction the retry policy makes with `hasRouteCode` - so it keeps the
                // server's sentence rather than the page's, which is the whole point of the code.
                if (!refusal || ((error?.response?.status ?? 0) >= 500 && !hasRouteCode(error))) {
                    setVerifyFailed(true);
                    return;
                }
                setErrorCoded(hasRouteCode(error));
                setError(refusal?.message || "Something went wrong while preparing your payment.")
            } finally{
                setLoading(false);
            }
        };
        fetchSessionAndClientSecret()
    },[sessionId,cardAttempt])

    // Re-run the same request for the same session. The session is alive; only
    // the hold could not be slid forward, so asking again is the whole fix.
    const retryCardPayment = () => {
        setVerifyFailed(false);
        setCardUnavailable(false);
        setCardUnavailableReason(null);
        setCardNotHeld(false);
        setLoading(true);
        setCardAttempt((attempt) => attempt + 1);
    };

    const appearance : Appearance = {
        theme:"stripe",
    }
    if(loading){
        return(
            <div className="flex justify-center items-center min-h-[70vh]">
                <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-500 border-t-transparent">
                </div>
            </div>
        )
    }

    if(unconfirmed){
        return (
            <div className="flex justify-center items-center min-h-[60vh] px-4">
                <div className="w-full max-w-md text-center">
                <div className="flex justify-center mb-4">
                <XCircle className="text-amber-500 w-10 h-10"/>
                </div>
<h2 className="text-xl font-semibold text-gray-800 mb-2">
We cannot confirm this payment from here
</h2>
<p className="text-sm text-gray-600 mb-6">
{CHECKOUT_UNCONFIRMED}
</p>
<Link
href="/profile?tab=My%20Orders"
className="inline-flex items-center gap-2 bg-blue-600 text-white px-6 py-2.5 rounded-xl shadow-md hover:bg-blue-500 hover:shadow-lg transition duration-300 ease-in-out"
>
Check your orders
</Link>
<Link href="/contact" className="mt-4 block w-full text-sm font-medium text-blue-600 underline">
Contact support
</Link>
                </div>
            </div>
        )
    }

    if(checkoutGone){
        return (
            <div className="flex justify-center items-center min-h-[60vh] px-4">
                <div className="w-full text-center">
                <div className="flex justify-center mb-4">
                <XCircle className="text-amber-500 w-10 h-10"/>
                </div>
<h2 className="text-xl font-semibold text-gray-800 mb-2">
This checkout has closed
</h2>
<p className="text-sm text-gray-600 mb-6">
{checkoutGone}
</p>
<button
onClick={()=>router.push("/cart")}
className="inline-flex items-center gap-2 bg-blue-600 text-white px-6 py-2.5 rounded-xl shadow-md hover:bg-blue-500 hover:shadow-lg transition duration-300 ease-in-out"
>
Back to Cart
</button>
                </div>
            </div>
        )
    }

    if(verifyFailed){
        return (
            <div className="flex justify-center items-center min-h-[60vh] px-4">
                <div className="w-full max-w-md text-center">
                <div className="flex justify-center mb-4">
                <XCircle className="text-amber-500 w-10 h-10"/>
                </div>
<h2 className="text-xl font-semibold text-gray-800 mb-2">
We could not load this checkout
</h2>
<p className="text-sm text-gray-600 mb-6">
{TRANSIENT_CHECKOUT_FAILURE} This is usually temporary, and trying again is safe.
</p>
<button
type="button"
onClick={retryCardPayment}
className="inline-flex items-center gap-2 bg-blue-600 text-white px-6 py-2.5 rounded-xl shadow-md hover:bg-blue-500 hover:shadow-lg transition duration-300 ease-in-out"
>
Try again
</button>
<button
type="button"
onClick={()=>router.push("/cart")}
className="mt-4 block w-full text-sm font-medium text-blue-600 underline"
>
Back to Cart
</button>
                </div>
            </div>
        )
    }

    if(error){
        return (
            <div className="flex justify-center items-center min-h-[60vh] px-4">
                <div className="w-full text-center">
                <div className="flex justify-center mb-4">
                <XCircle className="text-red-500 w-10 h-10"/>
                </div>
<h2 className="text-xl font-semibold text-red-600 mb-2">
Payment Failed
</h2>
<p className="text-sm text-gray-600 mb-6">
{error}
{!errorCoded && (
  <>
    <br  className="hidden sm:block"/> Please go back and try checking out again
  </>
)}
</p>
<button
onClick={()=>router.push("/cart")}
className="inline-flex items-center gap-2 bg-blue-600 text-white px-6 py-2.5 rounded-xl shadow-md hover:bg-blue-500 hover:shadow-lg transition duration-300 ease-in-out"
>
Back to Cart
</button>
                </div>
            </div>
        )
    }
  const placeCashOnDeliveryOrder = async () => {
    setPlacingOrder(true);
    setCodError(null);
    try {
      await axiosInstance.post("/order/api/confirm-cod-order", { sessionId });
      router.push(`/payment-success?sessionId=${sessionId}`);
    } catch (err: any) {
      const refusal = err?.response?.data;
      // The session went away between the verify call and this click. Nothing was
      // charged and there is nothing left to pay, so this is the same closed
      // checkout the other two call sites already show - not an inline error
      // under a button that can no longer work.
      if (refusal?.code === "checkout_session_gone") {
        setCheckoutGone(refusal?.message || CHECKOUT_GONE_FALLBACK);
        return;
      }
      // The same order-exists answer as the other two sites: route to the order
      // rather than put an inline error under a button for a checkout that is
      // over.
      if (refusal?.code === "checkout_closed_with_order" && refusal?.details?.orderId) {
        router.push(`/order/${refusal.details.orderId}`);
        return;
      }
      setCodError(refusal?.message || "Could not place the order. Please try again.");
    } finally {
      setPlacingOrder(false);
    }
  };

  // The summary, the total and the cash on delivery option are outside the card
  // branch on purpose. They used to live inside it, so a seller who cannot take
  // card payment (no Stripe Connect account, or Stripe unreachable) left the
  // buyer on a page with two lines of text and no way to see what they were
  // buying. Card is now one option among the ones the page offers.
  return (
    <div className="flex justify-center items-start min-h-[80vh] px-4 my-10">
      <div className="bg-white w-full max-w-lg p-8 rounded-md shadow space-y-6">
        <h2 className="text-3xl font-bold text-center mb-2">
          Secure Payment Checkout
        </h2>

        <OrderSummary cartItems={cartItems} coupon={coupon} totalAmount={totalAmount} shippingMinor={shippingMinor} />

        {clientSecret && stripePromise ? (
          <Elements
            stripe={stripePromise}
            options={{clientSecret,appearance}}
          >
            <CheckoutForm
              clientSecret = {clientSecret}
              sessionId= {sessionId}
            />
          </Elements>
        ) : (
          (cardUnavailable || !stripePromise) && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
              {/* Row 3403: the tail is the sentence printed when the server gave no reason, and it
                  promised cash without asking whether this deploy takes cash. On a deploy with both
                  halves off that promise is false, so the tail follows the same switch the cash
                  button below follows. */}
              {cardUnavailableReason ?? (cashEnabled
                ? "Card payment is not available for this order right now. Cash on delivery is still available."
                : "Card payment is not available for this order right now.")}{" "}
              {cardNotHeld && stripePromise && (
                <button type="button" className="underline font-semibold" onClick={retryCardPayment}>
                  Try again
                </button>
              )}
            </p>
          )
        )}

        {!checkoutClosed && cashEnabled && (
        <div className="space-y-3 border-t border-gray-200 pt-4">
          <p className="text-sm font-semibold text-gray-700">
            {clientSecret ? "Or cash on delivery" : "Cash on delivery"}
          </p>
          {codError && (
            <p role="alert" className="mb-3 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-700">
              {codError}{" "}
              <button type="button" className="underline" onClick={() => router.push("/cart")}>
                Back to cart
              </button>
            </p>
          )}
          <button
            type="button"
            onClick={placeCashOnDeliveryOrder}
            disabled={placingOrder}
            className={`w-full flex items-center justify-center gap-2 transition duration-200 py-2 rounded-lg font-semibold border ${
              placingOrder
                ? "border-gray-200 bg-gray-100 text-gray-400 cursor-not-allowed"
                : "border-gray-300 bg-gray-100 text-gray-700 hover:bg-gray-200"
            }`}
          >
            {placingOrder
              ? "Placing order..."
              : // The figure the courier will ask for, which is the total on the summary above -
                // goods and delivery. A button that says only "pay cash on delivery" leaves the
                // buyer to guess, and the guess is the cart subtotal.
                typeof totalAmount === "number"
                ? `Pay ${formatEgp(totalAmount)} cash on delivery`
                : "Pay cash on delivery"}
          </button>
        </div>
        )}
      </div>
    </div>
  )
}

export default function Page({ cashEnabled }: { cashEnabled: boolean }) {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center items-center min-h-[70vh]">
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-500 border-t-transparent"></div>
        </div>
      }
    >
      <CheckoutContent cashEnabled={cashEnabled} />
    </Suspense>
  );
}