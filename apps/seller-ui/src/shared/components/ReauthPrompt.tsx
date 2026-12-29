"use client";
// The prompt itself. It is mounted once, in the app's providers, and it renders nothing
// until a money route refuses a write for want of a recent password (see
// apps/seller-ui/src/utils/reauth-prompt.ts for why the ask comes from the axios layer
// rather than from the three screens that can hit it).
//
// Two rules it holds to, both of them about not lying to the seller: it says what the
// confirmation unlocks and for how long, because "confirm your password" with no stated
// consequence is a prompt people click through; and it keeps the password for exactly as
// long as the request that checks it, clearing the field on a failure as well as on
// success, so a wrong password is retyped rather than sitting in state.
import React, { useEffect, useState } from "react";
import { LAYER } from "@packages/utils/layers";
import axios from "axios";
import { Lock } from "lucide-react";
import { withCsrfRetry } from "@packages/libs/auth/csrf-client";
import {
  ReauthPromptState,
  settleReauth,
  subscribeReauthPrompt,
} from "../../utils/reauth-prompt";

/** The route that checks the password and records the marker the guard reads. */
export const REAUTH_ENDPOINT = "/api/re-auth-seller";

/**
 * What confirming does, in the seller's terms.
 *
 * Fifteen minutes is RECENT_AUTH_TTL_SECONDS (packages/libs/auth/recent-reauth.ts), and
 * "this browser" is the session the marker is keyed by - a confirmation in one tab does not
 * unlock another device.
 *
 * It names the marker's coverage in two groups rather than the action the seller was stopped
 * on, because one marker covers six doors and the seller is entitled to see all of them: the
 * four that move where the money goes (adding or changing a payout destination, requesting a
 * withdrawal, cancelling one) and the two order steps that move it (marking an order
 * delivered, closing one as never collected). This sentence used to list only the first group
 * and close with "Nothing else changes", which was false over the delivery step and the COD
 * write-off - a seller confirming to mark a parcel delivered was told, in the same dialog,
 * that nothing but a payout destination had changed.
 *
 * The specific action stays the route's sentence, rendered above this one
 * (requireRecentReauthSaying): this paragraph is the coverage, and its last clause says which of
 * the listed actions the seller was actually stopped on, so the delivery door reads an ask and a
 * list rather than the same sentence twice.
 */
export const REAUTH_UNLOCK_SENTENCE =
  "This is checked against your account once, and it counts for 15 minutes for this session only. While it lasts it covers two kinds of action: where this shop's money is sent (adding, changing or removing a payout destination, requesting a withdrawal, cancelling one), and the order steps that release or write off that money (marking an order delivered, closing one as never collected).";

/**
 * The clause that points at the route's own sentence.
 *
 * Rendered only when that sentence is there to point at. It is not part of the paragraph above
 * because the paragraph is also the answer to a refusal that arrived with no sentence, and on
 * that path "the line above names the one you were asked for" would name nothing.
 */
export const REAUTH_UNLOCK_CLAUSE = "The line above names the one you were asked for.";

/**
 * The sentence the seller reads when the check did not pass.
 *
 * The server's own message wins when there is one, because it is the sentence that names
 * what happened (wrong password, no password on the account, too many attempts). The
 * fallbacks are for a refusal that arrived without a body, and they are per status so the
 * seller is not told "try again" about something retrying will not fix.
 */
export const reauthFailureSentence = (error: any): string => {
  const message = error?.response?.data?.message;
  if (typeof message === "string" && message.trim()) return message.trim();
  switch (error?.response?.status) {
    case 401:
      return "That password is not correct.";
    case 409:
      return "This account has no password to confirm.";
    case 429:
      return "Too many attempts. Wait a minute and try again.";
    case 503:
      return "We could not check your password. Try again in a moment.";
    default:
      return "We could not confirm your password. Try again.";
  }
};

const ReauthPrompt = () => {
  const [state, setState] = useState<ReauthPromptState>({ open: false, reason: null });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => subscribeReauthPrompt(setState), []);

  // A fresh ask starts blank, whatever the previous one left behind.
  useEffect(() => {
    if (!state.open) return;
    setPassword("");
    setError(null);
    setBusy(false);
  }, [state.open]);

  if (!state.open) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const attempt = password;
    if (!attempt) {
      setError("Enter your password to confirm.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Plain axios, not the app instance: this call is the answer to the refusal, and
      // sending it through the interceptor that opens this prompt is how a loop starts.
      await withCsrfRetry(
        (headers) =>
          axios.post(
            `${process.env.NEXT_PUBLIC_SERVER_URL}${REAUTH_ENDPOINT}`,
            { password: attempt },
            { withCredentials: true, headers },
          ),
        "seller",
      );
      setPassword("");
      settleReauth(true);
    } catch (failure: any) {
      setPassword("");
      setError(reauthFailureSentence(failure));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    setPassword("");
    settleReauth(false);
  };

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-black/50 p-4" style={{ zIndex: LAYER.prompt }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reauth-title"
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
      >
        <div className="flex items-start gap-3">
          <span className="mt-0.5 rounded-full bg-blue-50 p-2 text-blue-600">
            <Lock size={18} />
          </span>
          <div>
            <h2 id="reauth-title" className="text-lg font-semibold text-gray-900">
              Confirm your password
            </h2>
            <p className="mt-1 text-sm text-gray-600">
              {state.reason ?? "Confirm your password to continue."}
            </p>
          </div>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-gray-500">
          {state.reason ? `${REAUTH_UNLOCK_SENTENCE} ${REAUTH_UNLOCK_CLAUSE}` : REAUTH_UNLOCK_SENTENCE}
        </p>

        <form onSubmit={submit} className="mt-4">
          <label htmlFor="reauth-password" className="text-sm font-medium text-gray-700">
            Your current password
          </label>
          <input
            id="reauth-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
            className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
          />
          {error && (
            <p role="alert" className="mt-2 text-sm text-red-600">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              onClick={cancel}
              disabled={busy}
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {busy ? "Confirming..." : "Confirm"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default ReauthPrompt;
