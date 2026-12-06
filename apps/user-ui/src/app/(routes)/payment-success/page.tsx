'use client'
import React, { useEffect, useState, Suspense } from 'react';
import { CheckCircle, Loader2, XCircle, Clock } from "lucide-react";
import { useSearchParams, useRouter } from 'next/navigation';
import { useStore } from 'apps/user-ui/src/store';
import confetti from "canvas-confetti"
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';
import { View, viewFromParams, decideView } from './view';

// How many times an unsettled payment is looked up again before the page stops
// polling and leaves the buyer a button. 12 x 5s = about a minute.
const MAX_CHECKS = 12;
const POLL_MS = 5000;

function PaymentSuccessContent() {
    const searchParams = useSearchParams();
    const sessionId = searchParams.get("sessionId");
    const isCod = searchParams.get("method") === "cod";
    const redirectStatus = searchParams.get("redirect_status");
    const router = useRouter();
    const [view, setView] = useState<View>(() => viewFromParams(redirectStatus));
    // Bumped by the poll and by the "Check again" button; every change looks the
    // order up again.
    const [checks, setChecks] = useState(0);
    const [orderId, setOrderId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [whatsappUrl, setWhatsappUrl] = useState<string | null>(null);

    useEffect(() => {
        // A failed payment has no order to look for.
        if (view === 'failed') {
            setLoading(false);
            return;
        }
        let cancelled = false;
        setLoading(true);
        const look = async () => {
            try {
                const response = await axiosInstance.get('/order/api/get-user-orders');
                if (cancelled) return;
                const all = response.data.orders || [];
                // The order of this checkout session, not just the newest one.
                const mine = all.filter((order: any) => sessionId && order.sessionId === sessionId);
                if (mine.length > 0) {
                    setOrderId(mine[0].id);
                    try {
                        const link = await axiosInstance.get(`/order/api/whatsapp-link/${mine[0].id}`);
                        if (!cancelled) setWhatsappUrl(link.data.url || null);
                    } catch {
                        // no link, the page works without it
                    }
                }
                if (cancelled) return;
                const decided = decideView(mine, isCod);
                // Out of looks: stop saying "processing" and hand it to the buyer.
                setView(decided === 'processing' && checks >= MAX_CHECKS ? 'unconfirmed' : decided);
            } catch (error) {
                console.error('Error fetching the order:', error);
                if (!cancelled) {
                    setView((prev) => (prev === 'checking' || prev === 'processing' ? 'unconfirmed' : prev));
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void look();
        return () => {
            cancelled = true;
        };
    }, [checks]);

    // Keep looking while the payment is still being confirmed.
    useEffect(() => {
        if (view !== 'processing' || checks >= MAX_CHECKS) return;
        const timer = setTimeout(() => setChecks((count) => count + 1), POLL_MS);
        return () => clearTimeout(timer);
    }, [view, checks]);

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
            title: 'We are checking your payment',
            text: 'We have not confirmed a placed order yet. Your payment may already have been taken. Your cart is kept. Do not pay again while we check. You can check My Orders or contact support.',
        },
        failed: {
            icon: <XCircle className='w-16 h-16 mx-auto text-red-500' />,
            title: 'Payment did not go through',
            text: 'You have not been charged for this attempt, and your cart is kept. You can try again or choose another payment method.',
        },
        unconfirmed: {
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500' />,
            title: 'We could not confirm this payment',
            text: 'We could not confirm a placed order for this checkout. This does not mean the payment failed. Your payment may already have been taken. Your cart is kept. Check My Orders and contact support with your checkout reference before paying again.',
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
        {(view === 'processing' || view === 'unconfirmed') && sessionId && (
          <button
            onClick={() => { setView('checking'); setChecks((count) => count + 1); }}
            disabled={loading}
            className='w-full mt-3 px-6 py-2.5 rounded-xl border border-gray-300 text-gray-700 hover:bg-gray-50 transition duration-300'
          >
            Check again
          </button>
        )}
        {(view === 'processing' || view === 'unconfirmed') && (
          <div className='mt-4 text-sm text-gray-600'>
            <a href='/contact' className='underline'>Contact support</a>
            {sessionId && (
              <p className='mt-2 break-all'>Checkout reference: <span className='font-mono'>{sessionId}</span></p>
            )}
          </div>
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
