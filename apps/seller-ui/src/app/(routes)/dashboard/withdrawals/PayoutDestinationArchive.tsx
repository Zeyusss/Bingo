"use client";
// Archiving a destination, from the row that names it.
//
// The route has existed all along - DELETE /seller/payout-destinations/:id behind the same
// sellerCsrf and requireRecentReauth as the create - and no screen called it. What it does is
// archive, not delete: the row stays because it is the record of where a withdrawal's money
// went, and the list the seller reads filters archived rows out.
//
// It is a two-step control rather than a bare button, because the seller is about to remove
// the account their money goes to and the route can refuse for a reason worth reading: a
// withdrawal that has not finished on this destination freezes it (destinationEditRefusal).
// The confirmation says what archiving does and does not do, so the refusal is not the first
// time the seller hears about unfinished withdrawals.
import React, { useState } from "react";
import axiosInstance from "../../../../utils/axiosInstance";
import { reauthWasDeclined } from "../../../../utils/reauth-prompt";

export type PayoutDestinationArchiveProps = {
  /** The row being archived. `label` is what the seller reads, built by the page. */
  destinationId: string;
  label: string;
  /** Called after the route confirms the row is archived. The page re-reads its queries. */
  onArchived: () => void;
};

export const PayoutDestinationArchive = ({ destinationId, label, onArchived }: PayoutDestinationArchiveProps) => {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const archive = async () => {
    setBusy(true);
    setError(null);
    try {
      await axiosInstance.delete(`/order/api/seller/payout-destinations/${destinationId}`);
      // Not the 200 body: the caller re-reads the list, the same rule the create form follows.
      onArchived();
      setConfirming(false);
    } catch (caught: any) {
      // A declined password prompt already told the seller nothing was sent.
      if (!reauthWasDeclined(caught)) {
        setError(caught?.response?.data?.message ?? "This destination could not be archived.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
        className="mt-2 text-sm text-gray-600 underline"
      >
        Archive this destination
      </button>
    );
  }

  return (
    <div className="mt-2 rounded-xl border border-gray-200 bg-gray-50 p-3">
      <p className="text-sm text-gray-700">
        Archive {label}? Money already requested keeps going to it, and no new withdrawal can use
        it.
      </p>
      {error ? (
        <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex items-center gap-3">
        <button
          type="button"
          onClick={archive}
          disabled={busy}
          className="rounded-lg bg-gray-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? "Archiving…" : "Archive it"}
        </button>
        <button type="button" onClick={() => setConfirming(false)} className="text-sm text-gray-600">
          Keep it
        </button>
      </div>
    </div>
  );
};

export default PayoutDestinationArchive;
