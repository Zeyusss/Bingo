"use client";
// The seller's only way to add a payout destination. The route has existed all along
// (POST /seller/payout-destinations, behind sellerCsrf and requireRecentReauth) and no screen
// called it, so a seller read a disabled button that said "Add a payout destination first" -
// an instruction naming an action the product did not offer.
//
// Two rules this component does not own:
//
// - Which rails can be offered, and what each one needs, comes from destinationCapabilities().
//   A retired rail is already filtered out there, so this form cannot offer one.
// - Whether what the seller typed is a valid destination comes from destinationRefusal(), the
//   same function the route calls. The sentences the seller reads here are the sentences the
//   server would answer with, because they are the same strings - a second copy of the MSISDN
//   or IBAN rule in a component is exactly the defect class this codebase keeps finding.
//
// After a successful save the caller invalidates the list rather than rendering the 201 body:
// a create that asks to be the default can be cleared by a concurrent one, so the body is true
// when it is sent and stale immediately after.
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "react-hot-toast";
import axiosInstance from "../../../../utils/axiosInstance";
import { reauthWasDeclined } from "../../../../utils/reauth-prompt";
import { errorToastText } from "../../../../utils/error-toast";
import {
  destinationCapabilities,
  destinationRefusal,
  destinationHoldDaysOf,
} from "@packages/utils/seller-payout-destinations";

/** What the identifier field is asking for, per kind. A label, not a rule. */
const IDENTIFIER_LABEL: Record<string, string> = {
  msisdn: "Wallet number",
  bank_account: "Account number or IBAN",
  national_id: "National ID",
  paypal: "PayPal email or ID",
  payoneer: "Payoneer email or payee ID",
  wise: "Wise account email",
  stripe_account: "Stripe account ID",
  cash_pickup: "Receiver's mobile number",
  swift: "IBAN or account number",
  manual_bank: "Account number",
};

/** The two kinds that carry a bank code, and the two that carry a bank payout type. */
const NEEDS_BANK_CODE = new Set(["bank_account", "swift"]);

// The value is what the route stores and what a rail integration will read; the label is
// what a person reads. Nothing in the tree consumes this field yet - the create route only
// requires it to be non-empty - so this is a placeholder vocabulary rather than a contract,
// and the label is why it is a map rather than the raw value printed in the option.
const BANK_PAYOUT_TYPES = ["transfer", "salary", "supplier"] as const;

const BANK_PAYOUT_TYPE_LABELS: Record<(typeof BANK_PAYOUT_TYPES)[number], string> = {
  transfer: "Transfer",
  salary: "Salary",
  supplier: "Supplier",
};

export type PayoutDestinationFormProps = {
  /** Called after a successful save. The page invalidates its queries here. */
  onSaved: () => void;
  onCancel?: () => void;
  /**
   * The hold the platform is on, as the destinations payload states it. Absent means the default,
   * which is the figure the route would apply anyway - so the sentence cannot promise a day the
   * server is not going to keep.
   */
  holdDays?: number | null;
};

export const PayoutDestinationForm = ({ holdDays, onSaved, onCancel }: PayoutDestinationFormProps) => {
  // Resolved once: the offer list does not change while the form is open, and re-resolving it
  // on every keystroke would re-read the deployment's rail config for no reason.
  const offered = useMemo(() => destinationCapabilities(), []);
  const [type, setType] = useState<string>(offered[0]?.type ?? "");
  const [holderName, setHolderName] = useState("");
  const [label, setLabel] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [bankCode, setBankCode] = useState("");
  const [bankTransactionType, setBankTransactionType] = useState<string>(BANK_PAYOUT_TYPES[0]);
  const [isDefault, setIsDefault] = useState(false);
  // The hint below is a description of the field, not part of its name, so the input points at
  // it rather than the sentence sitting inside the label.
  const identifierHintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The state is for the button; this is for the handler. Two submits dispatched in the same
  // tick both read `busy` as false before React re-renders, so a double tap on the sticky row
  // could post twice with the attribute already there.
  const inFlight = useRef(false);
  // Opening this form has to put it in front of the seller. The page above it is taller than
  // the phone - wallet card, statement, the withdrawals table - so the form rendered below the
  // fold and a tap on "Add a payout destination" changed nothing visible: measured at 390 the
  // form's first field opened at top 1303 of an 844 viewport, with nothing scrolling to it.
  // The scroll lives here rather than in the caller so every screen that renders the form gets
  // it. `block: "start"` rather than centring: the seller wants the top of the form. The
  // scroll-mt-12 on the form leaves the 48px the fixed menu strip covers, so the form does not
  // open under it. `behavior: "auto"` because an instant jump cannot be interrupted by a
  // second tap mid-animation.
  const formRef = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    // A guard on the method, not only on the ref: `formRef.current?.scrollIntoView(...)` throws
    // in any environment that has no scrollIntoView - jsdom does - and this effect runs on every
    // render of the form, so the optional chain on the ref is not enough. There is nothing to
    // scroll where nothing is laid out, and the browser case measures the position that matters.
    const element = formRef.current;
    if (!element || typeof element.scrollIntoView !== "function") return;
    element.scrollIntoView({ block: "start", behavior: "auto" });
  }, []);

  const capability = offered.find((entry) => entry.type === type) ?? null;
  const needsBankCode = capability ? NEEDS_BANK_CODE.has(capability.identifier) : false;
  const holdDaysNow = destinationHoldDaysOf(holdDays);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    // A second submit in the same tick, or a second tap before the button re-renders, is not a
    // second destination.
    if (inFlight.current) return;
    // The route's own rule, called before the request rather than after it: a refusal the
    // server would answer with is not worth a round trip, and the sentence is the same one.
    const refusal = destinationRefusal({
      type,
      holderName,
      label,
      identifier,
      bankCode: needsBankCode ? bankCode : null,
      bankTransactionType: needsBankCode ? bankTransactionType : null,
    });
    if (refusal) {
      setError(refusal);
      return;
    }
    setError(null);
    inFlight.current = true;
    setBusy(true);
    try {
      await axiosInstance.post("/order/api/seller/payout-destinations", {
        type,
        holderName,
        label,
        identifier,
        ...(needsBankCode ? { bankCode, bankTransactionType } : {}),
        isDefault,
      });
      // Not the 201 body: the caller re-reads the list.
      onSaved();
    } catch (caught: any) {
      // Two arms, two surfaces, and the split is the one the page's own mutations use.
      //
      // A declined prompt is answered on this screen and only on this screen: the prompt has just
      // closed in front of the seller, and a toast saying it was dismissed would be the "page that
      // is stuck" shape the page's `reauthWasDeclined` guards exist to prevent. The sentence sits
      // inline beside the Save button the seller has to press again, which is where it is useful -
      // and it keeps its exact words, because it exists to stop a button that does nothing.
      if (reauthWasDeclined(caught)) {
        setError(
          "Nothing was saved: the password prompt was dismissed. Save the destination again when you can enter the password.",
        );
        return;
      }
      // A server refusal reports through the toast, because it is the arm that has to survive the
      // form being gone. `setError` writes component state, and this refusal most often arrives
      // after the seller was sent to the password prompt and navigated away: that state belongs to
      // an unmounted component and nobody reads it. The interceptor is no help - it speaks for 429
      // and 5xx - so a 400, a 409, or a 403 that is not REAUTH_REQUIRED reached nobody at all, and
      // on a payout destination that is a seller believing their money route is set when it is not.
      //
      // `errorToastText` is the helper the page's two mutations already report through: the route's
      // own sentence, or the caller's fallback, and null when the interceptor has already toasted
      // this answer - so a 429 or a 5xx is said once rather than twice (row 1850).
      const sentence = errorToastText(caught, "This destination could not be saved.");
      if (sentence) toast.error(sentence);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (offered.length === 0) {
    return (
      <p className="mt-4 text-sm text-gray-600">
        No payout method is available for this shop yet.
      </p>
    );
  }

  return (
    <form ref={formRef} className="mt-4 grid gap-4 scroll-mt-12" onSubmit={submit} noValidate>
      <label className="block">
        <span className="text-sm font-medium text-gray-700">Where the money should go</span>
        <select
          className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
          value={type}
          onChange={(event) => setType(event.target.value)}
        >
          {offered.map((entry) => (
            <option key={entry.type} value={entry.type}>
              {entry.name}
              {entry.payable ? "" : " · not payable yet"}
            </option>
          ))}
        </select>
      </label>

      <label className="block">
        <span className="text-sm font-medium text-gray-700">Name on the account</span>
        <input
          className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
          value={holderName}
          onChange={(event) => setHolderName(event.target.value)}
          autoComplete="off"
        />
      </label>

      <div>
        <label className="block">
          <span className="text-sm font-medium text-gray-700">
            {capability ? IDENTIFIER_LABEL[capability.identifier] ?? "Identifier" : "Identifier"}
          </span>
          <input
            className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
            value={identifier}
            onChange={(event) => setIdentifier(event.target.value)}
            autoComplete="off"
            aria-describedby={capability?.identifierHint ? identifierHintId : undefined}
          />
        </label>
        {/* The rail's own sentence about what this field wants, when its identifier kind is
            shared with rails where the answer is obvious. Four rails take an msisdn; three of
            them are mobile wallets whose number needs no explaining, and the fourth is a
            bank's, where "Wallet number" alone cannot say whose. It sits outside the label and
            is named by aria-describedby, because inside the label it joined the field's
            accessible name: a screen reader announced the whole sentence as the name of the
            money field, and the field stopped answering to "Wallet number". */}
        {capability?.identifierHint ? (
          <span id={identifierHintId} className="mt-1 block text-xs text-gray-500">
            {capability.identifierHint}
          </span>
        ) : null}
      </div>

      {needsBankCode ? (
        <>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Bank code</span>
            <input
              className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
              value={bankCode}
              onChange={(event) => setBankCode(event.target.value)}
              autoComplete="off"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-gray-700">Bank payout type</span>
            <select
              className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
              value={bankTransactionType}
              onChange={(event) => setBankTransactionType(event.target.value)}
            >
              {BANK_PAYOUT_TYPES.map((entry) => (
                <option key={entry} value={entry}>
                  {BANK_PAYOUT_TYPE_LABELS[entry]}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : null}

      <label className="block">
        <span className="text-sm font-medium text-gray-700">Name this destination</span>
        <input
          className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          autoComplete="off"
        />
      </label>

      <label className="flex items-center gap-2 text-sm text-gray-700">
        <input type="checkbox" checked={isDefault} onChange={(event) => setIsDefault(event.target.checked)} />
        Use this one by default
      </label>

      <p className="text-xs text-gray-500">
        A new destination cannot be paid for {holdDaysNow} {holdDaysNow === 1 ? "day" : "days"} after
        it is added. That wait is what protects the shop if someone else ever gets into this
        account.
      </p>

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {error}
        </p>
      ) : null}

      {/* The one control that moves money has to be reachable without scrolling the form to
          its end. At 390 the form is taller than the phone - Save destination sat at top 1045
          against a 900 viewport - so the actions are sticky at the bottom of the form, which
          keeps them on screen while any part of the form is, and stops pinning them where the
          form ends rather than floating over the page beneath it - which is also why the last
          field stays reachable: scrolling to the end of the form puts the row back at its own
          place in the flow, with every field above it, rather than holding it over them. A
          fixed bar would not have that property, and a bar fixed over a field is worse than a
          button below the fold. The negative margin and the
          matching padding let the strip reach the panel's sides, and the panel's own background
          keeps it opaque; the panel's bottom padding stays below it, so no corner is squared
          off. From sm up nothing changes. */}
      <div className="sticky bottom-0 z-10 -mx-4 flex items-center gap-3 border-t border-gray-200 bg-gray-50 px-4 py-3 sm:static sm:z-auto sm:mx-0 sm:border-0 sm:bg-transparent sm:px-0 sm:py-0">
        <button
          type="submit"
          disabled={busy}
          className="rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? "Saving…" : "Save destination"}
        </button>
        {onCancel ? (
          <button type="button" onClick={onCancel} className="text-sm text-gray-600">
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
};

export default PayoutDestinationForm;
