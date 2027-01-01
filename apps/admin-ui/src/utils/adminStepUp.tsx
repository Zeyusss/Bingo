"use client";
// The code a money action asks for, in the admin app.
//
// The server refuses a withdrawal decision, a hand-payout record or a case decision unless a
// code from the authenticator was entered in the last fifteen minutes
// (packages/middleware/requireRecentAdminMfa.ts). That refusal is a 403 with
// `code: "REAUTH_REQUIRED"`, and this is what turns it into a prompt instead of an error:
// the action asks for a code, posts it to /api/admin-mfa/step-up, and then runs the same
// request again - once. A second refusal is reported, because it means the server and this
// dialog disagree about something the operator cannot fix by typing.
//
// Deliberately not a re-prompt per action: the window is the session's, so an operator
// working a queue enters one code and then decides several rows.
import React, { createContext, useCallback, useContext, useRef, useState } from "react";
import { Modal } from "packages/ui";
import axiosInstance from "./axiosInstance";

export const STEP_UP_REQUIRED = "REAUTH_REQUIRED";

/**
 * The line the operator reads before typing a code.
 *
 * It has to be true over every route the guard covers, and it must agree with the sentence the
 * server sends when it refuses (`stepUpRefusal` in packages/libs/auth/admin-mfa.ts) - a screen
 * that says one thing and a refusal that says another is how an operator learns to distrust both.
 *
 * THE LIST HAS GROWN TWICE UNDER A SENTENCE THAT ENUMERATED IT. #2262 covered seven routes and the
 * dialog said "This moves money", false on a case reopen where nothing is paid out. The first
 * correction named "a refund or a case", false on the withdrawal decision, which is a payout.
 * #2290 then added eleven more mounts - the reconciliation and remittance writes, the delivery
 * status and dispute routes, the order cancellation, the destination verification, the two routes
 * that mint an admin - and every one of them made an enumerated sentence wrong again.
 *
 * So this sentence names the three kinds of thing a guarded action changes and no longer tries to
 * carry the list. The census below is what the list is for, and it is re-derived by grepping
 * `requireRecentAdminMfa` across each app's src/routes:
 *
 *   order-service/order.routes.ts
 *     POST /cases/:id/decision                     decides a refund          - money
 *     POST /cases/:id/reopen                       reopens a decided case    - an order
 *     POST /cases/:id/settle-refund                records a refund settled  - money
 *     POST /cases/:id/clear-unattributed           records an accounting fact - money
 *     POST /cases/:id/clear-refund-owed            records an accounting fact - money
 *     POST /admin/seller-withdrawals/:id/decide    approves or refuses a payout - money
 *     POST /admin-settle-refund/:orderId           records a manual settlement - money
 *     POST /admin-declare-hand-payout/:orderId     records a hand payout the system never saw - money
 *     POST /admin-clear-reconciliation/:orderId    clears a reconciliation row - money
 *     POST /admin-confirm-receipt/:orderId         records the buyer's receipt - money
 *     POST /admin-cash-remitted/:orderId           records a cash remittance  - money
 *     POST /admin-close-lost-chargeback/:orderId   closes a lost chargeback   - money
 *     POST /admin-close-uncollected-cod            closes an uncollected COD  - money
 *     POST /admin-reconciliation-work-items/:id/decide  completes or cancels an order - an order
 *     PUT  /admin-update-status/:orderId           changes a delivery status  - an order
 *     POST /resolve-delivery-dispute/:orderId      resolves a delivery dispute - an order
 *     POST /admin-cancel-order/:orderId            cancels an order           - an order
 *     POST (withdrawal destination verification)   verifies a payout destination - money
 *   admin-service/admin.routes.ts
 *     POST /add-new-admin                          mints an admin             - an admin account
 *     POST /sellers/:sellerId/promote-to-admin     mints an admin             - an admin account
 *     PATCH /platform-fee-rate                     changes the commission     - money
 *     PATCH /withdrawal-minimum                    lowers or raises the floor - money
 *     PATCH /withdrawals-open                      opens or closes every payout - money
 *
 * The last three were missing from this list when it was written, and each of them carries the guard:
 * the list is re-derived by grepping `requireRecentAdminMfa`, and it had not been re-derived since the
 * two settings cards landed. Adding a route here is a one-line reminder for the next person; leaving
 * one out is how a reader concludes a guarded route is not guarded.
 *
 * The test for a new sentence is the longest list, not the route it was written for.
 */
export const STEP_UP_PROMPT_SENTENCE =
  "This needs a code from your authenticator app: it changes money, an order or an admin account. One code is good for fifteen minutes of decisions.";

/**
 * The refusal shown when the server answers without a sentence of its own.
 *
 * "Check the app" named one of the two things this dialog accepts: a recovery code works here
 * too (the route normalises it as one first - apps/auth-service/src/controllers/auth/admin-mfa.ts),
 * and telling a person who has lost the phone to check the app is the one instruction they
 * cannot follow.
 */
export const STEP_UP_CODE_REFUSED_FALLBACK =
  "That code did not work. Check it and try again.";

/** Is this the refusal that means "enter a code"? A 503 (the marker could not be read) is
 * not: asking for a code would not fix it, and the sentence on the wire says to retry. */
export const isStepUpRefusal = (error: any): boolean => {
  const response = error?.response;
  return response?.status === 403 && response?.data?.code === STEP_UP_REQUIRED;
};

type StepUpContextValue = { ensure: () => Promise<boolean> };

const StepUpContext = createContext<StepUpContextValue>({ ensure: async () => false });

/** Runs a money action, asking for a code once if the server says one is needed. */
export const withStepUp = async <T,>(
  ensure: () => Promise<boolean>,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (!isStepUpRefusal(error)) throw error;
    const confirmed = await ensure();
    if (!confirmed) throw error;
    return await run();
  }
};

export const useAdminStepUp = (): StepUpContextValue => useContext(StepUpContext);

// The dialog is mounted once, in the dashboard layout, but some money calls are made from
// module-level helpers that are not components (the case panel's caseWrite). This is the
// same prompt reached without a hook; it answers false when no provider is mounted, which
// means "do not retry" rather than "ask the operator".
let registeredEnsure: (() => Promise<boolean>) | null = null;
export const stepUpPrompt = (): Promise<boolean> =>
  registeredEnsure ? registeredEnsure() : Promise.resolve(false);

export const AdminStepUpProvider = ({ children }: { children: React.ReactNode }) => {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolver = useRef<((value: boolean) => void) | null>(null);

  const settle = (value: boolean) => {
    setOpen(false);
    setCode("");
    setError(null);
    setBusy(false);
    const resolve = resolver.current;
    resolver.current = null;
    resolve?.(value);
  };

  const ensure = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        resolver.current = resolve;
        setCode("");
        setError(null);
        setOpen(true);
      }),
    [],
  );

  React.useEffect(() => {
    registeredEnsure = ensure;
    return () => {
      if (registeredEnsure === ensure) registeredEnsure = null;
    };
  }, [ensure]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await axiosInstance.post("/api/admin-mfa/step-up", { code });
      settle(true);
    } catch (failure: any) {
      setError(
        failure?.response?.data?.message ||
          STEP_UP_CODE_REFUSED_FALLBACK,
      );
      setBusy(false);
    }
  };

  return (
    <StepUpContext.Provider value={{ ensure }}>
      {children}
      <Modal
        isOpen={open}
        onClose={() => settle(false)}
        title="Confirm with your authenticator"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-gray-700 text-sm">{STEP_UP_PROMPT_SENTENCE}</p>
          <input
            className="w-full rounded border border-gray-400 p-2 text-center text-lg tracking-[0.3em]"
            placeholder="123456"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
            autoFocus
          />
          <p className="text-xs text-gray-500">
            Lost the phone? A recovery code works here too.
          </p>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="px-4 py-2 rounded bg-gray-200 hover:bg-gray-300"
              onClick={() => settle(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="px-4 py-2 rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60"
              onClick={submit}
              disabled={busy || code.trim().length === 0}
            >
              {busy ? "Checking…" : "Confirm"}
            </button>
          </div>
        </div>
      </Modal>
    </StepUpContext.Provider>
  );
};
