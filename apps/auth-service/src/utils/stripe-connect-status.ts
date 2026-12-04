// A seller finishes Stripe onboarding and gets sent back to the site. Until
// now both the return and the refresh URL pointed at a page that printed
// "success" no matter what Stripe said, so a seller whose account was still
// missing information (or was rejected outright) was told everything worked.
// The status has to come from Stripe's own account record, not from the fact
// that the browser came back.

export type StripeConnectStatus = {
  connected: boolean;
  canTakePayments: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  requirementsDue: string[];
  disabledReason: string | null;
  message: string;
};

const requirementLabel = (code: string) => code.replace(/\./g, " ").replace(/_/g, " ");

// Stripe returns requirement codes ("individual.verification.document",
// "external_account") that mean nothing to a seller. Say what is missing in
// plain words and point them at the dashboard where they can fix it.
export const summarizeStripeAccount = (account: any): StripeConnectStatus => {
  if (!account) {
    return {
      connected: false,
      canTakePayments: false,
      chargesEnabled: false,
      payoutsEnabled: false,
      detailsSubmitted: false,
      requirementsDue: [],
      disabledReason: null,
      message:
        "This shop has no Stripe account yet, so it cannot take card payments. Start the setup to connect one.",
    };
  }

  const chargesEnabled = account.charges_enabled === true;
  const payoutsEnabled = account.payouts_enabled === true;
  const detailsSubmitted = account.details_submitted === true;
  const disabledReason =
    typeof account.requirements?.disabled_reason === "string"
      ? account.requirements.disabled_reason
      : null;
  const requirementsDue = Array.isArray(account.requirements?.currently_due)
    ? account.requirements.currently_due.filter((code: unknown) => typeof code === "string")
    : [];
  const canTakePayments = chargesEnabled && payoutsEnabled && !disabledReason;

  let message: string;
  if (canTakePayments) {
    message =
      "Stripe is done checking this account. Card payments for this shop go to the seller's bank account.";
  } else if (disabledReason) {
    message = `Stripe has paused this account (${disabledReason.replace(/_/g, " ")}). Card payments will fail until it is fixed.`;
  } else if (requirementsDue.length) {
    message = `Stripe still needs more information: ${requirementsDue.map(requirementLabel).join(", ")}. Card payments will fail until it is added.`;
  } else if (!detailsSubmitted) {
    message =
      "Stripe onboarding was not finished. Card payments will fail until the seller completes it.";
  } else {
    message =
      "Stripe is still reviewing this account. Card payments will fail until the review finishes.";
  }

  return {
    connected: true,
    canTakePayments,
    chargesEnabled,
    payoutsEnabled,
    detailsSubmitted,
    requirementsDue,
    disabledReason,
    message,
  };
};

// Both links land on the seller's payment-settings page. Stripe sends the
// seller to refresh_url when the onboarding link expired and to return_url
// when they finished or backed out, and the page treats the two differently:
// an expired link needs a new one, not a "you're all set".
export const buildOnboardingUrls = (baseUrl?: string | null) => {
  const base = (baseUrl || "http://localhost:3000").replace(/\/+$/, "");
  return {
    refreshUrl: `${base}/settings/payments?stripe=refresh`,
    returnUrl: `${base}/settings/payments?stripe=return`,
  };
};
