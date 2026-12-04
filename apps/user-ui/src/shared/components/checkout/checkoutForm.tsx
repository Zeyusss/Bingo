import { PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { CheckCircle, Loader2, XCircle } from 'lucide-react';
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
  const [status,setStatus] = useState<"success" | "failed"|null>(null);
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
        setStatus("success");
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

      {status === "success" && (
        <div className='flex items-center gap-2 p-3 border border-green-300 bg-green-50 text-green-700 rounded-md text-sm shadow-sm justify-center'>
        <CheckCircle className='w-5 h-5'/>
        Payment Successful!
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
