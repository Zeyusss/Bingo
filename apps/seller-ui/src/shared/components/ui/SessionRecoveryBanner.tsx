"use client";

import React from "react";
import { AlertTriangle } from "lucide-react";
import { subscribeToSessionRecovery } from "../../../utils/session-recovery";

/**
 * Says the session refresh is being refused, for as long as it is.
 *
 * The seller's dashboard keeps answering 401 to every request until the document
 * reloads, so this stays up until the interceptor clears it with a refresh that
 * worked, or the seller takes the reload it offers. It used to be a four-second
 * toast, which is the wrong shape for a state: the sentence expired while the
 * problem went on, and the dashboard looked merely empty (row 308).
 *
 * A banner rather than a blocking dialog: the pages still render, and a seller may
 * be mid-way through something they want to copy out before reloading.
 */
export const SessionRecoveryBanner: React.FC = () => {
  const [message, setMessage] = React.useState<string | null>(null);

  React.useEffect(() => subscribeToSessionRecovery(setMessage), []);

  if (!message) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-4 flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        <span>{message}</span>
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="shrink-0 self-start rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-700 sm:self-auto"
      >
        Reload now
      </button>
    </div>
  );
};

export default SessionRecoveryBanner;
