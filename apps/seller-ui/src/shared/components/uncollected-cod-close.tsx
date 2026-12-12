"use client";
// The seller's door out of a delivered cash order whose cash never came.
//
// The route landed before this card, and a route with no button is a door on paper: the seller
// knew the cash never arrived and had nowhere to say so. The card draws one of two things from
// the answer the order service sends - the button with the reason it requires, or the sentence
// that says why the door is shut - and draws nothing at all for an order that is not this shape.
//
// The answer is the server's, not this component's: `uncollectedCodClose` is computed from the
// same rule the route enforces, so the button cannot appear on a row the route would refuse, and
// the sentence beside a shut door is the route's own words.
import React, { useState } from "react";
import { Loader2 } from "lucide-react";

export type UncollectedCodCloseAnswer =
  | { kind: "available" }
  | { kind: "blocked"; message: string }
  | { kind: "not_this_shape" };

export default function UncollectedCodCloseCard({
  answer,
  busy = false,
  onClose,
}: {
  answer: UncollectedCodCloseAnswer;
  busy?: boolean;
  onClose: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  if (answer.kind === "not_this_shape") return null;

  return (
    <div
      className="bg-white rounded-2xl shadow-lg p-6 border border-orange-100"
      data-testid="uncollected-cod-close"
    >
      <h2 className="text-lg font-bold text-gray-800 font-[Poppins] mb-2">
        {/* Two headings, because the shut door's commonest row is a remitted order: its cash was
            collected, so "cash that was never collected" over the sentence that says the cash was
            recorded would contradict it in two lines. The heading states the outcome; the
            sentence below it says why. */}
        {answer.kind === "blocked"
          ? "This order cannot be closed here"
          : "Cash that was never collected"}
      </h2>
      {answer.kind === "blocked" ? (
        // The reason the door is shut, in the route's words. No control: the seller can read why
        // and stop, which is the difference between a refusal and a button that always fails.
        <p
          data-testid="uncollected-cod-refusal"
          className="text-sm text-gray-700 font-[Work Sans]"
        >
          {answer.message}
        </p>
      ) : (
        <>
          <p className="text-sm text-gray-700 font-[Work Sans] mb-4">
            The parcel arrived and the courier never handed over the cash. Closing the order ends
            it: the parcel still shows as delivered, nothing is refunded, and the buyer is told
            nothing was charged.
          </p>
          <label
            htmlFor="uncollected-cod-reason"
            className="block text-sm font-semibold text-gray-700 font-[Work Sans] mb-2"
          >
            Why are you closing it?
          </label>
          <textarea
            id="uncollected-cod-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={busy}
            rows={3}
            maxLength={500}
            placeholder="The courier brought the cash back and it was never handed over."
            className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-orange-500 font-[Work Sans]"
          />
          <div className="flex flex-wrap items-center gap-3 mt-3">
            <button
              type="button"
              // The reason is the only record of what happened to the cash, so the button stays
              // shut until there is one: a control that sends an empty reason would be refused by
              // the route anyway, and this saves the round trip rather than changing the rule.
              disabled={reason.trim().length === 0 || busy}
              onClick={() => onClose(reason.trim())}
              className="bg-orange-500 hover:bg-orange-600 disabled:opacity-50 disabled:hover:bg-orange-500 text-white text-sm font-semibold px-4 py-2 rounded-full transition-colors font-[Work Sans]"
            >
              Close this order
            </button>
            {busy ? <Loader2 className="animate-spin w-4 h-4 text-orange-500" /> : null}
            <span className="text-xs text-gray-600 font-[Work Sans]">
              The reason is kept on the order.
            </span>
          </div>
        </>
      )}
    </div>
  );
}
