'use client'
import React, { useEffect, useState, Suspense } from 'react';
import { CheckCircle, Loader2, XCircle, Clock } from "lucide-react";
import { useSearchParams, useRouter } from 'next/navigation';
import { useStore } from 'apps/user-ui/src/store';
import confetti from "canvas-confetti"
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';

// What the page shows. Stripe puts redirect_status on the return URL: only
// "succeeded" is a paid card payment. A failed or abandoned 3D Secure step comes
// back here too, and must not look like a success or empty the cart.
type View = 'checking' | 'success' | 'processing' | 'failed' | 'unconfirmed';

const viewFromParams = (isCod: boolean, redirectStatus: string | null): View => {
    if (isCod) return 'success';
    if (redirectStatus === 'succeeded') return 'success';
    if (redirectStatus === 'processing') return 'processing';
    if (redirectStatus === 'failed' || redirectStatus === 'requires_payment_method') return 'failed';
    // No redirect_status (the page opened directly): look at the orders.
    return 'checking';
};

// Orders that really are placed, as opposed to still waiting for payment.
const PLACED = new Set(['Paid', 'Pending', 'Processing', 'Shipped', 'Delivered', 'Completed']);

function PaymentSuccessContent() {
    const searchParams = useSearchParams();
    const sessionId = searchParams.get("sessionId");
    const isCod = searchParams.get("method") === "cod";
    const redirectStatus = searchParams.get("redirect_status");
    const router = useRouter();
    const [view, setView] = useState<View>(() => viewFromParams(isCod, redirectStatus));
    const [orderId, setOrderId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [whatsappUrl, setWhatsappUrl] = useState<string | null>(null);

    useEffect(() => {
        const fetchOrder = async () => {
            try {
                const response = await axiosInstance.get('/order/api/get-user-orders');
                const all = response.data.orders || [];
                // The order of this checkout session, not just the newest one.
                const mine = all.filter((order: any) => sessionId && order.sessionId === sessionId);
                if (mine.length > 0) {
                    setOrderId(mine[0].id);
                    try {
                        const link = await axiosInstance.get(`/order/api/whatsapp-link/${mine[0].id}`);
                        setWhatsappUrl(link.data.url || null);
                    } catch {
                        // no link, the page works without it
                    }
                }
                if (view === 'checking') {
                    setView(mine.some((order: any) => PLACED.has(order.status)) ? 'success' : 'unconfirmed');
                }
            } catch (error) {
                console.error('Error fetching the order:', error);
                if (view === 'checking') setView('unconfirmed');
            } finally {
                setLoading(false);
            }
        };

        // A failed payment has no order to look for.
        if (view === 'failed') {
            setLoading(false);
            return;
        }
        fetchOrder();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Only a real success empties the cart and throws confetti.
    useEffect(() => {
        if (view !== 'success') return;
        useStore.setState({ cart: [] });
        confetti({
            particleCount: 120,
            spread: 90,
            origin: { y: 0.6 },
        });
    }, [view]);

    const copy: Record<View, { icon: React.ReactNode; title: string; text: string }> = {
        checking: {
            icon: <Loader2 className='w-16 h-16 mx-auto animate-spin text-gray-400' />,
            title: 'Checking your payment',
            text: 'One moment while we look up your order.',
        },
        success: {
            icon: <CheckCircle className='w-16 h-16 mx-auto text-green-500' />,
            title: isCod ? 'Order Placed' : 'Payment Successful',
            text: isCod
                ? 'Thank you for your order. You will pay in cash when it is delivered.'
                : 'Thank you for your purchase. Your order has been placed successfully!',
        },
        processing: {
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500' />,
            title: 'Payment is processing',
            text: 'Your bank has not confirmed the payment yet. Your cart is kept. Check My Orders in a few minutes before paying again.',
        },
        failed: {
            icon: <XCircle className='w-16 h-16 mx-auto text-red-500' />,
            title: 'Payment did not go through',
            text: 'You have not been charged for this attempt, and your cart is kept. You can try again or choose another payment method.',
        },
        unconfirmed: {
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500' />,
            title: 'We could not confirm this payment',
            text: 'We did not find a placed order for this checkout. Your cart is kept. Check My Orders before paying again.',
        },
    };
    const shown = copy[view];
    const canTrack = view === 'success' && orderId;

    return (
    <div className='min-h-[80vh] flex items-center justify-center px-4'>
        <div className='bg-white shadow-md border border-gray-200 rounded-2xl max-w-md w-full p-6 text-center'>
        <div className='mb-4'>{shown.icon}</div>
        <h2 className='text-2xl font-semibold text-gray-800 mb-2'>{shown.title}</h2>
        <p className='text-sm text-gray-600 mb-6'>{shown.text}</p>
        {view === 'failed' && sessionId ? (
          <button
            onClick={() => router.push(`/checkout?sessionId=${sessionId}`)}
            className='w-full px-6 py-2.5 rounded-xl bg-blue-600 text-white hover:bg-blue-500 transition duration-300 shadow-md'
          >
            Try again
          </button>
        ) : (
          <button
            onClick={() => canTrack ? router.push(`/order/${orderId}`) : router.push('/profile?tab=Orders')}
            disabled={loading}
            className={`w-full px-6 py-2.5 rounded-xl transition duration-300 shadow-md hover:shadow-lg flex items-center justify-center gap-2 ${
              loading
                ? 'bg-gray-400 text-white cursor-not-allowed'
                : 'bg-blue-600 text-white hover:bg-blue-500'
            }`}
          >
            {loading && <Loader2 className='animate-spin w-4 h-4'/>}
            {loading ? 'Loading...' : canTrack ? 'Track Order' : 'View My Orders'}
          </button>
        )}
        {view === 'failed' && (
          <p className='mt-3 text-sm'>
            <button className='underline text-gray-600' onClick={() => router.push('/cart')}>Back to cart</button>
          </p>
        )}
        {view === 'success' && whatsappUrl && (
          <p className='mt-4 text-sm'>
            <a href={whatsappUrl} target='_blank' rel='noreferrer'>Send this order to the shop on WhatsApp</a>
          </p>
        )}
        <div className='mt-8 text-xs text-gray-400'>
        {isCod ? 'Order Session ID' : 'Payment Session ID'}: <span className='font-mono'>{sessionId}</span>
        </div>
        </div>
    </div>
  )
}

const PaymentSuccessPage = () => (
  <Suspense fallback={
    <div className='min-h-[80vh] flex items-center justify-center px-4'>
      <div className='bg-white shadow-md border border-gray-200 rounded-2xl max-w-md w-full p-6 text-center'>
        <Loader2 className='animate-spin w-8 h-8 mx-auto text-gray-400' />
      </div>
    </div>
  }>
    <PaymentSuccessContent />
  </Suspense>
);

export default PaymentSuccessPage;
