import { PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { Clock, Loader2, XCircle } from 'lucide-react';
import React, { useState } from 'react'

// The card half of checkout only. The order summary and the other payment
// options live on the page: a card that cannot be offered must not take the
// rest of the checkout down with it.
const CheckoutForm = ({
  sessionId,
}:{
    clientSecret:string;
  sessionId:string|null;
}) => {
  const stripe = useStripe();
  const elements = useElements();

  const [loading,setLoading] = useState(false);
  const [status,setStatus] = useState<"unconfirmed" | "failed"|null>(null);
  const [errorMsg,setErrorMsg] = useState<string|null>(null);
   

  const handleSubmit = async (e:React.FormEvent)=>{
    e.preventDefault();
    setLoading(true);
    setErrorMsg(null);

    if(!stripe || !elements){
      setLoading(false);
      return;
    }
          const result = await stripe.confirmPayment({
        elements,
        confirmParams : {
          return_url : `${window.location.origin}/payment-success?sessionId=${sessionId}`,
        },
      })
      if(result.error){
        setStatus("failed");
        setErrorMsg(result.error.message || "Something went wrong.");
      } else{
        // Under redirect: 'always' - which is what this call takes, since it passes no
        // redirect - a confirmed payment sends the browser to return_url and this
        // promise never resolves. Its type is `never | { error }`, so the only way it
        // resolves is an error, and a resolution with no error is a state the types do
        // not describe. The honest answer to that is not to assume a sale: say the
        // payment could not be confirmed and point at the page that knows.
        setStatus("unconfirmed");
      }
      setLoading(false);

  }

  return (
    <form className='space-y-4' onSubmit={handleSubmit}>
      <PaymentElement/>

      <button
      type='submit'
      disabled={!stripe || loading}
      className={`w-full flex items-center justify-center gap-2 transition duration-200 py-2 rounded-lg font-semibold text-white
    ${loading || !stripe
      ? 'bg-blue-400 cursor-not-allowed'
      : 'bg-blue-600 hover:bg-blue-700'}
  `}
      >
      {loading && <Loader2 className='animate-spin w-5 h-5'/>}
      {loading ? "Processing..." : "Pay Now"}
      </button>

      {errorMsg && (
        <div className="flex items-center gap-2 p-3 border border-red-300 bg-red-50 text-red-700 rounded-md text-sm shadow-sm justify-center">
        <XCircle className='w-5 h-5'/>
        {errorMsg}
        </div>
      )}

      {status === "unconfirmed" && (
        <div className='flex items-center gap-2 p-3 border border-amber-300 bg-amber-50 text-amber-800 rounded-md text-sm shadow-sm justify-center'>
        <Clock className='w-5 h-5'/>
        <span>
          We could not confirm this payment.{" "}
          {/* The page that answers this question: it polls this session's orders and
              says unconfirmed itself, rather than an orders list that may hold no row
              for the session at all. sessionId is typed nullable, but a card attempt
              cannot exist without one - clientSecret is minted from it - so when it is
              absent the panel warns without a link instead of building one from
              "undefined". */}
          {sessionId ? (
            <a
              href={`/payment-success?sessionId=${encodeURIComponent(sessionId)}`}
              className='underline'
            >
              Check this payment
            </a>
          ) : (
            "Check your orders"
          )}{" "}
          before paying again.
        </span>
        </div>
      )}


      {status === "failed" && (
        <div className='flex items-center gap-2 p-3 border border-red-300 bg-red-50 text-red-700 rounded-md text-sm shadow-sm justify-center'>
        <XCircle className='w-5 h-5'/>
        Payment failed. Please try again.
        </div>
      )}
    </form>
  )
}

export default CheckoutForm
