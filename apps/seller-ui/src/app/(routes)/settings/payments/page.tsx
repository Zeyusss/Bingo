"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import axios from "axios";
import { withCsrfRetry } from "@packages/libs/auth/csrf-client";

// Stripe sends the seller back here when they finish onboarding (stripe=return)
// or when the onboarding link expired (stripe=refresh). Either way the status
// shown is Stripe's own account record, not the fact that the browser came back.

type StripeStatus = {
  state: string;
  heading: string;
  connected: boolean;
  canTakePayments: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  requirementsDue: string[];
  disabledReason: string | null;
  message: string;
};

const serverUrl = process.env.NEXT_PUBLIC_SERVER_URL;

const PaymentsSettingsPage = () => {
  const searchParams = useSearchParams();
  const stripeState = searchParams.get("stripe");

  const [status, setStatus] = useState<StripeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await axios.get(`${serverUrl}/api/stripe-connect-status`, {
        withCredentials: true,
      });
      setStatus(res.data?.stripe ?? null);
    } catch (err: any) {
      setError(
        err?.response?.data?.message ||
          "Could not read the Stripe status for this shop. Try again in a moment.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const startSetup = async () => {
    setStarting(true);
    setError(null);
    try {
      // Row 297: outside the shared instance, so it carries the CSRF token
      // itself and retries once when the browser had none.
      const res = await withCsrfRetry(
        (headers) =>
          axios.post(
            `${serverUrl}/api/create-stripe-link`,
            {},
            { withCredentials: true, headers },
          ),
        "seller",
      );
      if (res.data?.url) {
        window.location.href = res.data.url;
        return;
      }
      setError("Stripe did not return a setup link. Try again in a moment.");
    } catch (err: any) {
      setError(
        err?.response?.data?.message ||
          "Could not open the Stripe setup. Try again in a moment.",
      );
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="w-full p-6">
      <h1 className="text-2xl font-semibold text-gray-900 mb-2">Card payments</h1>
      <p className="text-sm text-gray-600 mb-6">
        Card payments for this shop are collected by Stripe. This page shows the
        Stripe account connected to the shop, if there is one.
      </p>

      {stripeState === "refresh" && (
        <p className="mb-4 rounded border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900">
          That Stripe setup link had expired. Start the setup again to pick up
          where you left off.
        </p>
      )}

      {loading && <p className="text-sm text-gray-600">Checking your Stripe account...</p>}

      {error && (
        <p className="mb-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {!loading && status && (
        <div className="rounded border border-gray-200 p-4">
          {/* The heading belongs to the state, not to the booleans: an account
              Stripe has lost and one that was never connected are both
              `connected: false`, and only one of them should say so. */}
          <p className="text-sm font-medium text-gray-900">{status.heading}</p>
          <p className="mt-2 text-sm text-gray-700">{status.message}</p>

          {status.requirementsDue.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-sm text-gray-700">
              {status.requirementsDue.map((code) => (
                <li key={code}>{code.replace(/\./g, " ").replace(/_/g, " ")}</li>
              ))}
            </ul>
          )}

          {/* No control when there is nothing outstanding: the only thing this
              button does is open Stripe's setup flow, so on a finished account
              "Continue Stripe setup" tells a seller to carry on with something
              that is done. */}
          {!status.canTakePayments && (
            <button
              onClick={startSetup}
              disabled={starting}
              className="mt-4 rounded bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
            >
              {starting
                ? "Opening Stripe..."
                : status.connected
                  ? "Continue Stripe setup"
                  : "Connect with Stripe"}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default PaymentsSettingsPage;
