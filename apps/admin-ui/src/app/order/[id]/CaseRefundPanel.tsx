'use client'
import React, { useEffect, useState } from 'react';
import { CheckCircle2, Loader2 } from "lucide-react";
import axiosInstance from 'apps/admin-ui/src/utils/axiosInstance';
import { formatEgp } from "@/utils/format-currency";

/**
 * The screen a hand refund was missing.
 *
 * A cash-on-delivery refund is paid out by a person: the decision writes the
 * order and the case to `manual_pending`, and the money moves outside this
 * system. The route that records the payout has existed all along
 * (POST /order/cases/:id/settle-refund); nothing in the dashboard could reach
 * it, so a hand refund was only ever finished by calling the API by hand. The
 * refunds queue refuses these rows on purpose - settling one there would flip
 * the order and leave the case waiting with no ledger row - and sends a person
 * to the order, which had no case panel.
 *
 * This panel records that a payout happened. It moves no money itself: the
 * click says "I paid the buyer", and the case route writes the ledger row, the
 * case's state and the buyer's notice.
 */

type CaseRow = {
  id: string;
  refundStatus?: string | null;
  decisionAmountMinor?: number | null;
  refundOwedMinor?: number | null;
};

const stateWords = (status?: string | null): string => {
  if (status === "manual_pending") return "waiting to be paid by hand";
  if (status === "refunded") return "paid";
  return (status ?? "no refund").replace(/_/g, " ");
};

export default function CaseRefundPanel({ orderId, orderRef }: { orderId: string; orderRef: string }) {
  const [row, setRow] = useState<CaseRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [reference, setReference] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [posting, setPosting] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const [taken, setTaken] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The server's sentence when a chargeback stands between this payout and the
  // money. It has to arrive before the click: the panel instructs a person to send
  // real money, and a refusal at the record step is one step too late.
  const [blocked, setBlocked] = useState<string | null>(null);
  // What the route actually did. It has three ok outcomes: a hand payout recorded,
  // and two closures where nothing was paid because the money had already gone
  // back. One sentence for all three told an admin the payout was recorded when it
  // was not - and told them the buyer had been told, which nothing does.
  const [settledNote, setSettledNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await axiosInstance.get(`/order/api/cases/${orderId}`);
        if (live) {
          setRow(res?.data?.case ?? null);
          setBlocked(res?.data?.handPayoutBlocked ?? null);
        }
      } catch {
        // No case on this order, or it cannot be read: nothing to record here,
        // and an empty panel is better than a control that would come back 404.
        if (live) setRow(null);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [orderId]);

  if (loading || !row) return null;

  const owedMinor = Number(row.refundOwedMinor ?? row.decisionAmountMinor ?? 0);
  const amount = formatEgp(owedMinor / 100);
  const waiting = row.refundStatus === "manual_pending" && !recorded && !taken && !blocked;

  const settle = async () => {
    setPosting(true);
    setFailure(null);
    try {
      const res = await axiosInstance.post(`/order/api/cases/${row.id}/settle-refund`, {
        reference: reference.trim() ? reference.trim() : null,
      });
      const closed = res?.data?.closedWithoutPayout;
      setSettledNote(
        closed === "chargeback"
          ? "Recorded. The bank returned this payment to the buyer through a chargeback, so the case was closed as settled and nothing was paid by hand. This screen does not notify the buyer."
          : closed === "hand_payout_recorded"
          ? "Recorded. A hand payout was already recorded on this order, so the case was closed as settled and nothing was paid a second time. This screen does not notify the buyer."
          : closed === "provider_refund"
            ? "Recorded. The payment provider had already paid this refund, so the case was closed as settled and nothing was paid by hand. This screen does not notify the buyer."
            : "Recorded. The ledger row and the case are written. This screen does not notify the buyer."
      );
      setRecorded(true);
      setConfirming(false);
    } catch (err: any) {
      const status = err?.response?.status;
      const message = err?.response?.data?.message;
      const reason = err?.response?.data?.details?.reason;
      // One 409 means someone else got there first: two admins can have this page
      // open, and the case route decides who is first. The others are the route's
      // own refusals, and each has its own sentence. Reading every 409 as "someone
      // else settled this" told the admin a false thing and hid the reason - a
      // chargeback that already took the payment back read as a race, so the panel
      // invited nobody to look at the money.
      if (status === 409 && reason === "already_settled") {
        setTaken(true);
        setConfirming(false);
      } else {
        setFailure(message || 'The payout was not recorded. Nothing more was written; try again.');
      }
    } finally {
      setPosting(false);
    }
  };

  return (
    <section className="mb-10" aria-labelledby="case-refund-heading">
      <div className="bg-gray-800/80 rounded-xl shadow-lg p-6 border border-amber-700/40">
        <h2 id="case-refund-heading" className="text-lg font-bold text-gray-100 mb-1">
          {blocked && !recorded && !taken ? "Refund, not payable by hand" : "Refund by hand"}
        </h2>
        {blocked ? (
          <p className="text-sm text-amber-300 mb-4" role="status">
            {blocked}
          </p>
        ) : waiting ? (
          <p className="text-sm text-gray-400 mb-4">
            This order's refund was decided by hand and has not been paid out yet. The money moves outside
            this dashboard: pay the buyer, then record it here.
          </p>
        ) : recorded ? null : (
          <p className="text-sm text-gray-400 mb-4">This case's refund is already recorded as paid.</p>
        )}

        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
          <div>
            {/* An instruction to pay, only while there is something to pay: a
                paid case that still says "amount to pay the buyer" over a
                figure is telling a person to pay money twice. */}
            <dt className="text-xs uppercase tracking-wide text-gray-400">
              {waiting ? "Amount to pay the buyer" : "Refund amount"}
            </dt>
            <dd className="text-2xl font-bold text-amber-300">{amount}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Order</dt>
            <dd className="font-semibold text-gray-200">{orderRef}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-gray-400">Case state</dt>
            <dd className="font-semibold text-gray-200">
              {blocked && !recorded && !taken
                ? "not payable by hand"
                : stateWords(recorded || taken ? "refunded" : row.refundStatus)}
            </dd>
          </div>
        </dl>

        {waiting && (
          <>
            <label htmlFor="settle-reference" className="block text-sm font-semibold text-gray-300 mb-1">
              Transfer or receipt reference (optional)
            </label>
            <input
              id="settle-reference"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="Anything you will want in the ledger row"
              className="block w-full sm:w-96 border border-gray-700 bg-gray-900 text-gray-200 px-3 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 mb-4"
            />
            {confirming ? (
              <div className="rounded-lg border border-amber-600/50 bg-amber-950/30 p-4">
                <p className="text-sm text-amber-200 mb-3">
                  This records that you paid {amount} to the buyer by hand. It does not send any money, and it
                  cannot be undone from this screen.
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={settle}
                    disabled={posting}
                    className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500 disabled:opacity-60 flex items-center gap-2"
                  >
                    {posting && <Loader2 className="animate-spin w-4 h-4" />}
                    Yes, record the payout
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={posting}
                    className="px-4 py-2 rounded-md border border-gray-600 text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              // On its own row: beside a wide optional field it read as that
              // field's submit button.
              <div>
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  className="px-4 py-2 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-500"
                >
                  I paid this by hand
                </button>
              </div>
            )}
          </>
        )}

        {recorded && (
          <p className="flex items-center gap-2 text-sm text-green-400">
            <CheckCircle2 className="w-4 h-4" /> {settledNote}
          </p>
        )}
        {taken && (
          <p className="text-sm text-gray-300" role="status">
            Someone else settled this case while this page was open. Nothing was changed here.
          </p>
        )}
        {failure && <p className="text-sm text-red-400 mt-3" role="alert">{failure}</p>}
      </div>
    </section>
  );
}
