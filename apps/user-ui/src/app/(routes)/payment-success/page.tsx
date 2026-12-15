'use client'
import React, { useEffect, useState, Suspense } from 'react';
import { CheckCircle, Loader2, Clock } from "lucide-react";
import { useSearchParams, useRouter } from 'next/navigation';
import { useStore } from 'apps/user-ui/src/store';
import confetti from "canvas-confetti"
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';
import { View, decideView, placedOrder, successCopy } from './view';
import { MAX_LOOKS, nextLookDelayMs, viewAfterFailedLook } from './poll';

// The settle look is a background read the buyer did not start, and the page's own
// window is its retry owner: it counts refusals and honours the wait the server
// named. The look asks the shared instance for no toast, because the outcome is the
// page's to say. Nothing retries a 429 behind it (packages/utils/http/retry-policy.ts
// says why), so one look is one counted request against the buyer's own allowance -
// which is the number the window counts.
const SETTLE_LOOK_CONFIG = { quiet: true };

// The looks an unsettled payment is worth, and how far apart: about a minute in
// total, which is what the settle needs, in seven looks rather than thirteen. Each
// one is a buyer read against the account's own sixty-a-minute allowance, so the
// schedule is in poll.ts where it can be read and tested.

function PaymentSuccessContent() {
    const searchParams = useSearchParams();
    const sessionId = searchParams.get("sessionId");
    const router = useRouter();
    // Nothing on this page reads the URL for a verdict any more - not
    // redirect_status, not method: the order the server returns decides, in
    // decideView, and the row's own paymentMethod says whether it is a cash order.
    const [view, setView] = useState<View>('checking');
    // The order row this screen is about - the one that qualified - so the success
    // sentence is chosen from it rather than from whichever sibling happens to be cash.
    const [qualified, setQualified] = useState<{ id?: string; status?: string | null; paymentMethod?: string | null } | null>(null);
    // Bumped by the poll and by the "Check again" button; every change looks the
    // order up again.
    const [checks, setChecks] = useState(0);
    // The look whose answer has landed. The scheduler waits for this to catch up with
    // `checks`, so a look is never spent while the previous one is still in flight -
    // state that lags by one commit, which is exactly what an in-flight guard needs:
    // the `checks` bump and the request it starts land in the same commit, so a guard
    // read from that commit cannot tell whether the request is already out.
    const [settled, setSettled] = useState<number | null>(null);
    const [orderId, setOrderId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [whatsappUrl, setWhatsappUrl] = useState<string | null>(null);
    // The server's own wait, when it refused a look rather than answering it, and
    // how many refusals in a row the window has taken.
    const [retryAfter, setRetryAfter] = useState<number | null>(null);
    const [refusals, setRefusals] = useState(0);

    // A second checkout in the same tab reuses this component, so the session is
    // part of what the lookup keys on: without it the previous session's view and
    // order id stayed on screen, and the second payment inherited the first one's
    // success.
    useEffect(() => {
        setView('checking');
        setQualified(null);
        setOrderId(null);
        setWhatsappUrl(null);
        setChecks(0);
        setSettled(null);
        setRetryAfter(null);
        setRefusals(0);
    }, [sessionId]);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        const look = async () => {
            try {
                const response = await axiosInstance.get('/order/api/get-user-orders', SETTLE_LOOK_CONFIG);
                if (cancelled) return;
                setRetryAfter(null);
                setRefusals(0);
                // A response that does not carry a list of orders is not an answer
                // about this checkout, whatever its status line said. Treating a
                // missing list as an empty one counted a no-answer as an answer, and
                // at the last look that printed "We could not confirm this payment" -
                // the verdict on the money this page exists to stop printing.
                const all = response.data?.orders;
                if (!Array.isArray(all)) {
                    throw new Error('the order look came back without a list of orders');
                }
                // The order of this checkout session, not just the newest one.
                const mine = all.filter((order: any) => sessionId && order.sessionId === sessionId);
                if (mine.length > 0) {
                    const qualifier = placedOrder(mine);
                    // One id for every control on this screen: Track Order and the
                    // message to the shop both act on the order that made it a
                    // success. Reading `mine[0]` here prefilled a message about a
                    // cancelled sibling's order to that sibling's shop.
                    const subject = qualifier ?? mine[0];
                    setQualified(qualifier);
                    setOrderId(subject.id);
                    try {
                        const link = await axiosInstance.get(`/order/api/whatsapp-link/${subject.id}`);
                        if (!cancelled) setWhatsappUrl(link.data.url || null);
                    } catch {
                        // no link, the page works without it
                    }
                }
                if (cancelled) return;
                const decided = decideView(mine);
                // Out of looks: stop saying "processing" and hand it to the buyer.
                setView(decided === 'processing' && checks + 1 >= MAX_LOOKS ? 'unconfirmed' : decided);
            } catch (error: any) {
                console.error('Error fetching the order:', error);
                if (!cancelled) {
                    // A refusal is not an answer about the order: a 429 keeps the page
                    // saying it is still checking, and the wait it asks for is honoured.
                    const header = error?.response?.headers?.['retry-after'];
                    const body = error?.response?.data?.retryAfter;
                    const wait = Number(header ?? body);
                    setRetryAfter(Number.isFinite(wait) && wait > 0 ? wait : null);
                    if (error?.response?.status === 429) setRefusals((count) => count + 1);
                    // A failed look says nothing about the payment, whatever it was:
                    // a refusal, a 500 and a dropped connection are the same thing to
                    // a buyer waiting to hear about their money.
                    setView((prev) => viewAfterFailedLook(prev, { windowSpent: checks + 1 >= MAX_LOOKS }));
                }
            } finally {
                if (!cancelled) {
                    setLoading(false);
                    setSettled(checks);
                }
            }
        };
        void look();
        return () => {
            cancelled = true;
        };
    }, [checks, sessionId]);

    // Keep looking while the payment is still being confirmed, spaced out, and for
    // no longer than the window is worth.
    useEffect(() => {
        // Nothing here may spend a look, or call the window over, while a look is still
        // in flight. A timer started from the request's start fires while the answer is
        // still coming, and the `checks` bump that starts the next look cancels that
        // answer - so on the last look the page said the check did not come back before
        // it had a chance to. Waiting for `settled` to reach `checks` is what makes the
        // loop await the look, then decide, then schedule.
        if (view !== 'processing' || settled !== checks) return;
        const delay = nextLookDelayMs(checks + 1, retryAfter, refusals);
        if (delay === null) {
            // The window is spent and the latest look has no usable answer: the page
            // knows only that it could not check, and says that rather than anything
            // about the money.
            setView('unknown');
            return;
        }
        const timer = setTimeout(() => setChecks((count) => count + 1), delay);
        return () => clearTimeout(timer);
    }, [view, checks, settled, retryAfter, refusals]);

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
            // Chosen from the row that qualified, and a cash order that already reads
            // Paid promises no future payment: that buyer has paid at the door.
            ...successCopy(qualified),
        },
        processing: {
            // The backoff means the page can sit here for twelve seconds and then
            // twenty; a still icon reads as hung. The copy says it is checking, and
            // the icon has to agree with it.
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500 animate-pulse' />,
            title: 'We are checking your payment',
            text: 'We have not confirmed a placed order yet. Your payment may already have been taken. Your cart is kept. Do not pay again while we check. You can check My Orders or contact support.',
        },
        unconfirmed: {
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500' />,
            title: 'We could not confirm this payment',
            text: 'We could not confirm a placed order for this checkout. This does not mean the payment failed. Your payment may already have been taken. Your cart is kept. Check My Orders and contact support with your checkout reference before paying again.',
        },
        // The latest look has no usable answer and the window is spent, so nothing
        // here knows anything about the payment - and the sentence must not pretend
        // it does. It says the latest look, not the window: an earlier read that
        // succeeded and found nothing placed is a different sentence, and this one
        // would be false of that page.
        unknown: {
            icon: <Clock className='w-16 h-16 mx-auto text-amber-500' />,
            title: 'We could not check just now',
            text: 'The last check did not come back, so we do not know yet whether it went through. This does not mean the payment failed. Your cart is kept. Use Check again in a moment, or check My Orders and contact support with your checkout reference before paying again.',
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
        <button
          // The tab key is one of the profile page's own labels, because that page sets its active
          // tab from `?tab=` and branches its content area on the exact labels with no fallback
          // (`apps/user-ui/src/app/(routes)/profile/page.tsx:160`, :691-800). `?tab=Orders` matched
          // none of them, so a buyer who had just paid landed on a page with a blank content area.
          // `UserProfileDropdown.tsx:59` is the caller that had it right; this is that key, not a
          // third spelling of it.
          onClick={() => canTrack ? router.push(`/order/${orderId}`) : router.push('/profile?tab=My Orders')}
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
        {(view === 'processing' || view === 'unconfirmed' || view === 'unknown') && sessionId && (
          <button
            onClick={() => { setView('checking'); setChecks((count) => count + 1); }}
            disabled={loading}
            className='w-full mt-3 px-6 py-2.5 rounded-xl border border-gray-300 text-gray-700 hover:bg-gray-50 transition duration-300'
          >
            Check again
          </button>
        )}
        {(view === 'processing' || view === 'unconfirmed' || view === 'unknown') && (
          <div className='mt-4 text-sm text-gray-600'>
            <a href='/contact' className='underline'>Contact support</a>
            {sessionId && (
              <p className='mt-2 break-all'>Checkout reference: <span className='font-mono'>{sessionId}</span></p>
            )}
          </div>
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
