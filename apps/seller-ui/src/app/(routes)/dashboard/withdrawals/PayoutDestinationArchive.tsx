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
import { useState } from "react";
import axiosInstance from "../../../../utils/axiosInstance";
import { reauthWasDeclined } from "../../../../utils/reauth-prompt";
import { refusalSentenceOf } from "../../../../utils/refusal";

export type PayoutDestinationArchiveProps = {
  /** The row being archived. `label` is what the seller reads, built by the page. */
  destinationId: string;
  label: string;
  /**
   * The rail alone, without the mask. The button that commits carries this rather than `label`:
   * at 390 the full label wrapped it to two lines and broke the "Keep it" beside it into two
   * stacked words, and two rails still differ by their names.
   *
   * The question above that button carries the rail AND the label, so every word on the control
   * that commits appears verbatim in the question the seller answered. The button stays short
   * because its width is real; the question is prose and wraps.
   */
  railName: string;
  /**
   * What is left to receive money after this row is archived, as the page reads it from the list
   * the server returned.
   *
   * Three answers, not a boolean, because two different sentences are true here and they send the
   * seller to two different fixes: nothing else at all, or nothing else that can receive money
   * *yet* - a row that is saved but not payable, where the fix is to finish setting that one up
   * rather than to add another. A count this component kept would be one write out of date the
   * moment the route answered, so it is passed in.
   */
  leftBehind: ArchiveLeftBehind;
  /** Called after the route confirms the row is archived. The page re-reads its queries. */
  onArchived: () => void;
};

/** What the archive leaves the seller able to be paid on, read off the destinations the server sent. */
export type ArchiveLeftBehind = "none" | "unpayable" | null;

export const PayoutDestinationArchive = ({ destinationId, label, railName, leftBehind, onArchived }: PayoutDestinationArchiveProps) => {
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
        setError(refusalSentenceOf(caught, "This destination could not be archived."));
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

  // The rail is named in the question as well as the row's identity, so that every word on the
  // control that commits appears above it - but not twice. A row nobody named already carries the
  // rail as its identity, and "Vodafone Cash · Vodafone Cash · •••• 4750" is not a sentence.
  const questionName = label.startsWith(railName) ? label : `${railName} · ${label}`;

  return (
    <div className="mt-2 rounded-xl border border-gray-200 bg-gray-50 p-3">
      <p className="text-sm text-gray-700">
        Archive {questionName}? This can't be undone, and no new withdrawal can use it. Any request
        already made to it stays on your requests list, where you can see where it stands.
      </p>
      {/* The last destination is the one case where archiving leaves the seller with nowhere for
          their money to go. It is its own line rather than a fourth sentence in the paragraph
          above: it is a different fact (not what archiving does to this row, but what is left
          afterwards), and a reader skimming the confirmation should not have to find it inside
          the sentence about unfinished requests.

          Two forms, because two different things are true. On the second, the picker in front of
          the seller still lists another destination - it cannot receive money yet - so a sentence
          saying they have none is false about their own account, and "add one" sends them to the
          wrong screen. Its remedy clause names no remedy on purpose, and this is where that
          sentence's reader is: with the panel open the seller is looking at the rail they can be
          paid on, not at the blocked one. The remedy for the blocked rail appears when that rail
          is selected, as the amber line under the field - under it, not above the picker, and not
          at all while the panel is open on another row. What says a second rail exists at this
          moment is the count on the field's own label ("1 of 2 cannot be paid yet"), which reads
          the same predicate this prop does, so the confirmation and that line cannot disagree
          about whether a rail can be paid.

          Which also means the two shapes are indistinguishable here. With the picker on the
          payable rail, neither the blocked row's identity nor its reason is on screen, so a rail
          inside its cooling window and a rail with no account yet render the same confirmation,
          to the pixel. That is a fact about this screen rather than about the copy - the seller
          learns which of the two it is when they go to that row - so the sentence must not imply
          they can tell from here. */}
      {leftBehind === "none" ? (
        <p className="mt-1 text-sm text-gray-700">
          You have no other payout destination, so after this none can receive your money until you
          add one.
        </p>
      ) : leftBehind === "unpayable" ? (
        <p className="mt-1 text-sm text-gray-700">
          You have no other payout destination that can receive money yet, so after this none can
          until that one is ready to use.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex items-center gap-3">
        {/* The control that commits an irreversible act names the rail it commits, and every word
            it carries appears verbatim in the question above it - the question names the rail and
            the row's own identity, the button names the rail. Two of these panels can be open at
            once, and "Archive it" read identically on both while each one archived a different
            rail, so the panel disambiguated in its heading and then stopped disambiguating at the
            one control that does the work. It carries the rail and not the full label: the mask is
            what made the row wrap at 390, and the question is where that has room. */}
        <button
          type="button"
          onClick={archive}
          disabled={busy}
          className="rounded-lg bg-gray-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? "Archiving…" : `Archive ${railName}`}
        </button>
        {/* Not dismissible while the request is in flight. The route writes archivedAt and there is
            no unarchive anywhere in the tree, so a seller who pressed "Keep it" after the write
            had left would be told they kept a destination that is already gone - the one state on
            this page where the panel's own control can lie about what happened. */}
        <button
          type="button"
          onClick={() => setConfirming(false)}
          disabled={busy}
          className="text-sm text-gray-600 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Keep it
        </button>
      </div>
    </div>
  );
};

export default PayoutDestinationArchive;
