'use client'
import {loadStripe,Appearance} from "@stripe/stripe-js";
import {Elements} from "@stripe/react-stripe-js"
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { XCircle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useRouter } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import CheckoutForm from "apps/user-ui/src/shared/components/checkout/checkoutForm";


const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLIC_KEY!);

function CheckoutContent() {
    const [clientSecret,setClientSecret] = useState("");
    const [cartItems,setCartItems] = useState<any[]>([]);
    const [coupon,setCoupon] = useState();
    const [loading,setLoading] = useState(true);
    const [error,setError] = useState<string | null>(null);
    const [cardUnavailable,setCardUnavailable] = useState(false);
    const [placingOrder,setPlacingOrder] = useState(false);
    // A failed cash-on-delivery placement (a price change, a stock change) is
    // shown on the page, not instead of it, so the buyer can try again or pay
    // by card.
    const [codError,setCodError] = useState<string | null>(null);
    const [totalAmount,setTotalAmount] = useState<number | null>(null);
    const searchParams = useSearchParams();
    const router = useRouter();

    const sessionId = searchParams.get("sessionId");

    useEffect(()=>{
        const fetchSessionAndClientSecret = async()=>{
            if(!sessionId){
                setError("Invalid session. Please try again.");
                setLoading(false);
                return;
            }

            try {
                const verifyRes = await axiosInstance.get(`/order/api/verify-payment-session?sessionId=${sessionId}`);

                const {totalAmount, sellers,cart,coupon} = verifyRes.data.session;

                if(!sellers || sellers.length === 0 || totalAmount === undefined || totalAmount === null){
                    throw new Error("Invalid payment session data.")
                }
                setCartItems(cart);
                setCoupon(coupon);
                setTotalAmount(totalAmount);
                // Card payment can fail (e.g. the seller has no payment account yet).
                // That should not block cash on delivery.
                try {
                    const sellerStripeAccountId = sellers[0].stripeAccountId;
                    const intentRes = await axiosInstance.post("/order/api/create-payment-intent",
                        {
                            amount : totalAmount,
                            sellerStripeAccountId,
                            sessionId
                        }
                    )
                    setClientSecret(intentRes.data.clientSecret);
                } catch (intentError) {
                    console.error(intentError)
                    setCardUnavailable(true);
                }
            } catch (error) {
                console.error(error)
                setError("Something went wrong while preparing your payment.")
            } finally{
                setLoading(false);
            }
        };
        fetchSessionAndClientSecret()
    },[sessionId])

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
{error} <br  className="hidden sm:block"/> Please go back and try checking out again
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
      router.push(`/payment-success?sessionId=${sessionId}&method=cod`);
    } catch (err: any) {
      setCodError(err?.response?.data?.message || "Could not place the order. Please try again.");
    } finally {
      setPlacingOrder(false);
    }
  };

  return (
    <div>
      {clientSecret && (
        <Elements
          stripe={stripePromise}
          options={{clientSecret,appearance}}
        >
          <CheckoutForm
            clientSecret = {clientSecret}
            cartItems = {cartItems}
            coupon = {coupon}
            sessionId= {sessionId}
            totalAmount= {totalAmount}
          />
        </Elements>
      )}
      {cardUnavailable && (
        <p>Card payment is not available for this order right now.</p>
      )}
      <div>
        {codError && (
          <p role="alert" className="mb-3 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-700">
            {codError}{" "}
            <button type="button" className="underline" onClick={() => router.push("/cart")}>
              Back to cart
            </button>
          </p>
        )}
        <button type="button" onClick={placeCashOnDeliveryOrder} disabled={placingOrder}>
          {placingOrder ? "Placing order..." : "Pay cash on delivery"}
        </button>
      </div>
    </div>
  )
}

export default function Page() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center items-center min-h-[70vh]">
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-500 border-t-transparent"></div>
        </div>
      }
    >
      <CheckoutContent />
    </Suspense>
  );
}