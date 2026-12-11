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
import React, { useId, useMemo, useState } from "react";
import axiosInstance from "../../../../utils/axiosInstance";
import { reauthWasDeclined } from "../../../../utils/reauth-prompt";
import {
  DESTINATION_COOLING_MINUTES,
  destinationCapabilities,
  destinationRefusal,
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
};

export const PayoutDestinationForm = ({ onSaved, onCancel }: PayoutDestinationFormProps) => {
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

  const capability = offered.find((entry) => entry.type === type) ?? null;
  const needsBankCode = capability ? NEEDS_BANK_CODE.has(capability.identifier) : false;
  const coolingHours = Math.round(DESTINATION_COOLING_MINUTES / 60);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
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
      // The password prompt answered this refusal when the interceptor replayed the request,
      // so its own sentence is not repeated as an error under the form.
      if (!reauthWasDeclined(caught)) {
        setError(caught?.response?.data?.message ?? "This destination could not be saved.");
      }
    } finally {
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
    <form className="mt-4 grid gap-4" onSubmit={submit} noValidate>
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
        A new destination cannot be paid for {coolingHours} hours after it is added. That wait is
        what protects the shop if someone else ever gets into this account.
      </p>

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {error}
        </p>
      ) : null}

      <div className="flex items-center gap-3">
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
