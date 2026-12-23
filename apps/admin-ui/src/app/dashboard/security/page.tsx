"use client";
// The admin account's second factor, from inside the session (docs/security/admin-2fa.md).
//
// What this page can do: replace the authenticator (the phone was replaced, not lost with
// the codes) and issue a fresh set of recovery codes. What it deliberately cannot do is turn
// the factor off: there is no button and no route for it. An operator who has lost both the
// app and the codes is handled on the server by scripts/reset-admin-2fa.mjs, which clears
// that one account's factor and leaves an audit row naming the account and the operator.
//
// Every write here asks for the password and a current code, whatever the session's age.
// These are the two things that decide how the account proves itself, and a borrowed session
// should not be enough to change them.
import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";


/** Four-character groups: a person copying a base32 key off a screen miscounts without
 * them, and an authenticator app ignores the spaces. */
const groupSecret = (secret: string): string => (secret.match(/.{1,4}/g) ?? []).join(" ");

/** Two groups of five, the shape the server issues and a person reads out. */
const formatRecoveryCodes = (codes: string[]): string[] =>
  codes.map((code) => {
    const clean = code.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    return clean.length === 10 ? `${clean.slice(0, 5)}-${clean.slice(5)}` : code;
  });

type Status = {
  enrolled: boolean;
  enrolledAt: string | null;
  recoveryCodesLeft: number;
  stepUpUntil: string | null;
};

const Card = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
    <h2 className="mb-3 text-lg font-semibold text-gray-900">{title}</h2>
    {children}
  </section>
);

const errorText = (error: any, fallback: string) =>
  error?.response?.data?.message || fallback;

export default function SecurityPage() {
  const queryClient = useQueryClient();
  const status = useQuery<Status>({
    queryKey: ["admin-mfa-status"],
    // No retry on this read (row 3873). The page's first arm is `isLoading`, and the query layer's
    // retries keep `isLoading` true just as the request manager's do: a second attempt two seconds
    // out means two seconds of "Reading the account…" after the account has failed to answer. The
    // failure arm below is the honest report, and it is what the admin acts on.
    retry: 0,
    // Quiet: the card prints the failure where the admin is looking, and the toast could not
    // say which of this page's reads had failed. No repeats, for the same reason the page prints
    // the failure itself: the request manager's three repeats keep the query pending, and the arm
    // below keys on `isLoading`, so the reading sentence would outlive the failure it is standing
    // in for by the whole retry budget. `retries: 0` is a count now, not a falsy value (row 3878).
    queryFn: async () =>
      (
        await axiosInstance.get("/api/admin-mfa/status", {
          requestOptions: { quiet: true, retries: 0 },
        })
      ).data,
  });

  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [newKey, setNewKey] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [issued, setIssued] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setError(null);
    setNotice(null);
  };

  const startReplace = useMutation({
    mutationFn: async () =>
      (await axiosInstance.post("/api/admin-mfa/replace/start", { password })).data,
    onSuccess: (data) => {
      reset();
      setNewKey(data);
      setNotice("Type the new key into the app, then enter the code it shows.");
    },
    onError: (failure) => setError(errorText(failure, "That password did not match.")),
  });

  const confirmReplace = useMutation({
    mutationFn: async () =>
      (
        await axiosInstance.post("/api/admin-mfa/replace/confirm", {
          password,
          code,
        })
      ).data,
    onSuccess: (data) => {
      reset();
      setNewKey(null);
      setCode("");
      setPassword("");
      setIssued(data?.recoveryCodes ?? []);
      setNotice("The new authenticator is active and every other session has ended.");
      queryClient.invalidateQueries({ queryKey: ["admin-mfa-status"] });
    },
    onError: (failure) => setError(errorText(failure, "That code did not match.")),
  });

  const regenerate = useMutation({
    mutationFn: async () =>
      (await axiosInstance.post("/api/admin-mfa/recovery-codes", { password, code })).data,
    onSuccess: (data) => {
      reset();
      setIssued(data?.recoveryCodes ?? []);
      setCode("");
      setPassword("");
      setNotice("New codes issued. The old ones no longer work.");
      queryClient.invalidateQueries({ queryKey: ["admin-mfa-status"] });
    },
    onError: (failure) => setError(errorText(failure, "That code did not match.")),
  });

  const busy = startReplace.isPending || confirmReplace.isPending || regenerate.isPending;

  return (
    <div className="mx-auto max-w-3xl space-y-5 p-6">
      <header>
        <h1 className="text-2xl font-semibold text-gray-900">Security</h1>
        <p className="mt-1 text-sm text-gray-600">
          This account can move money, decide cases and pay sellers, so signing in needs a code
          from an authenticator app as well as the password.
        </p>
      </header>

      {status.isLoading && <p className="text-sm text-gray-500">Reading the account…</p>}
      {status.isError && (
        <p className="text-sm text-red-600">
          {errorText(status.error, "Could not read the account's security state.")}
        </p>
      )}

      {status.data && (
        <>
          <Card title="Authenticator app">
            <p className="text-sm text-gray-700">
              {status.data.enrolled
                ? `Set up${status.data.enrolledAt ? ` on ${new Date(status.data.enrolledAt).toLocaleDateString()}` : ""}. Signing in asks for a six-digit code.`
                : "No authenticator is set up on this account."}
            </p>
            <p className="mt-1 text-xs text-gray-500">
              {status.data.stepUpUntil
                ? `A code was confirmed recently; money actions will ask again after ${new Date(status.data.stepUpUntil).toLocaleTimeString()}.`
                : "Money actions ask for a code every fifteen minutes."}
            </p>

            <div className="mt-4 space-y-3 border-t border-gray-100 pt-4">
              <p className="text-sm font-medium text-gray-800">
                {newKey ? "Confirm the new authenticator" : "Replace the authenticator"}
              </p>
              <p className="text-xs text-gray-500">
                Use this when the phone is gone or the app is being replaced. Your password and a
                code from the new app are both needed; every other session ends when it is
                confirmed.
              </p>
              {newKey && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <code className="flex-1 break-all rounded border border-gray-300 bg-gray-50 px-3 py-2 text-sm tracking-wider">
                      {groupSecret(newKey.secret)}
                    </code>
                    <button
                      type="button"
                      className="rounded bg-gray-200 px-3 py-2 text-sm hover:bg-gray-300"
                      onClick={() => navigator.clipboard?.writeText(newKey.secret)}
                    >
                      Copy
                    </button>
                  </div>
                  <a className="text-xs text-blue-600 underline" href={newKey.otpauthUri}>
                    Open the key in the authenticator app
                  </a>
                </div>
              )}
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  className="rounded border border-gray-400 p-2 text-sm"
                  type="password"
                  placeholder="Your password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                />
                <input
                  className="rounded border border-gray-400 p-2 text-sm"
                  placeholder="Code from the app"
                  inputMode="numeric"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  autoComplete="one-time-code"
                />
              </div>
              <button
                type="button"
                disabled={busy || password.length === 0}
                className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
                onClick={() => (newKey ? confirmReplace.mutate() : startReplace.mutate())}
              >
                {newKey ? "Confirm the new authenticator" : "Get a new key"}
              </button>
            </div>
          </Card>

          <Card title="Recovery codes">
            <p className="text-sm text-gray-700">
              {status.data.recoveryCodesLeft === 0
                ? "No recovery codes are left. If the phone is lost, only the server-side reset can open this account."
                : `${status.data.recoveryCodesLeft} of 10 unused. Each one signs in once, in place of a code from the app.`}
            </p>
            <div className="mt-4 space-y-3 border-t border-gray-100 pt-4">
              <p className="text-xs text-gray-500">
                Issuing new codes retires every old one and ends every other session. Your
                password and a current code are both needed.
              </p>
              <button
                type="button"
                disabled={busy || password.length === 0 || code.length === 0}
                className="rounded bg-gray-800 px-4 py-2 text-sm font-medium text-white hover:bg-gray-900 disabled:opacity-60"
                onClick={() => regenerate.mutate()}
              >
                Generate ten new codes
              </button>
            </div>
          </Card>

          {issued.length > 0 && (
            <Card title="Save these now">
              <p className="text-sm text-gray-700">
                Shown once. Each code signs in once if the app is unavailable.
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2 rounded border border-gray-300 bg-gray-50 p-3 font-mono text-sm">
                {formatRecoveryCodes(issued).map((value) => (
                  <span key={value}>{value}</span>
                ))}
              </div>
              <button
                type="button"
                className="mt-3 rounded bg-gray-200 px-3 py-2 text-sm hover:bg-gray-300"
                onClick={() => navigator.clipboard?.writeText(issued.join("\n"))}
              >
                Copy all ten
              </button>
              <button
                type="button"
                className="ml-2 mt-3 rounded bg-gray-100 px-3 py-2 text-sm hover:bg-gray-200"
                onClick={() => setIssued([])}
              >
                I have saved them
              </button>
            </Card>
          )}

          <Card title="Turning it off">
            <p className="text-sm text-gray-700">
              There is no switch here, on purpose. This account is the one that moves money, so
              the factor stays on. If the phone and every recovery code are gone, someone with
              access to the server runs{" "}
              <code className="rounded bg-gray-100 px-1">node scripts/reset-admin-2fa.mjs --email
              … --yes</code>
              , which clears this account's factor, ends its sessions and records who did it. The
              next sign-in sets a new one.
            </p>
          </Card>
        </>
      )}

      {notice && <p className="text-sm text-green-700">{notice}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
