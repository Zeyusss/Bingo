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
          "That code did not work. Check the app and try again.",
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
          <p className="text-gray-700 text-sm">
            This moves money, so it needs a code from your authenticator app. One code is good
            for fifteen minutes of decisions.
          </p>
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
