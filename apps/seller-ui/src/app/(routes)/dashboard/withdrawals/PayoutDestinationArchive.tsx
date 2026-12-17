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
  /**
   * The rail alone, without the mask. The button that commits carries this rather than `label`:
   * at 390 the full label wrapped it to two lines and broke the "Keep it" beside it into two
   * stacked words, and two rails still differ by their names.
   */
  railName: string;
  /** Called after the route confirms the row is archived. The page re-reads its queries. */
  onArchived: () => void;
};

export const PayoutDestinationArchive = ({ destinationId, label, railName, onArchived }: PayoutDestinationArchiveProps) => {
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
      // A declined prompt is an answer, not a failure: the seller dismissed it, nothing was
      // archived, and the panel is left open with the button it had. Silence here read as a dead
      // button - a seller who dismissed the prompt had no way to tell their own decline from a
      // control that does nothing - so the panel says which of the two happened, and what to do
      // about it. It does not describe the mechanics: the prompt exists because a request was
      // refused, and what the seller needs is what happened to their archive, not how the retry
      // was suppressed.
      if (reauthWasDeclined(caught)) {
        setError(
          "Nothing was archived: the password prompt was dismissed. Archive it again when you can enter the password.",
        );
      } else {
        setError(caught?.response?.data?.message ?? "This destination could not be archived.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (!confirming) {
    return (
      // The trigger names the rail it archives. Two of these controls can be on the page at
      // once - one in the retired block, one beside the picker for the destination the seller
      // is paid on - and a bare "Archive this destination" read identically on both while
      // archiving different rails, with no way back: there is no unarchive route. The label is
      // the same string the confirmation names, so the two halves of one action agree.
      //
      // The padding is not decoration. The control measured 165 by 20 CSS px with no padding at
      // 14px, on the one irreversible action on the page, so it now clears 24 with room to
      // click without moving the sentence around it.
      <button
        type="button"
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
        className="mt-2 inline-flex min-h-6 items-center rounded px-1 py-1 text-sm text-gray-600 underline"
      >
        Archive {label}
      </button>
    );
  }

  return (
    <div className="mt-2 rounded-xl border border-gray-200 bg-gray-50 p-3">
      <p className="text-sm text-gray-700">
        Archive {label}? This can't be undone, and no new withdrawal can use it. Any request
        already made to it stays on your requests list, where you can see where it stands.
      </p>
      {error ? (
        <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex items-center gap-3">
        {/* The control that commits an irreversible act names the rail it commits, the same
            string the heading above it and the trigger that opened it carry. Two of these panels
            can be open at once, and "Archive it" read identically on both while each one archived
            a different rail - so the panel disambiguated in its heading and then stopped
            disambiguating at the one control that does the work. It carries the rail and not the
            full label: the mask is what made the row wrap at 390. */}
        <button
          type="button"
          onClick={archive}
          disabled={busy}
          className="rounded-lg bg-gray-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? "Archiving…" : `Archive ${railName}`}
        </button>
        <button type="button" onClick={() => setConfirming(false)} className="text-sm text-gray-600">
          Keep it
        </button>
      </div>
    </div>
  );
};

export default PayoutDestinationArchive;
