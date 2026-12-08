// A seller finishes Stripe onboarding and gets sent back to the site. Until
// now both the return and the refresh URL pointed at a page that printed
// "success" no matter what Stripe said, so a seller whose account was still
// missing information (or was rejected outright) was told everything worked.
// The status has to come from Stripe's own account record, not from the fact
// that the browser came back.

// The states a shop's Connect setup can be in. The booleans cannot tell "never
// connected" from "was connected and the account is gone": both are
// `connected: false`, and the page printed "No Stripe account connected" over a
// sentence saying the shop's account could no longer be found (row 969). The
// heading belongs to the state, and both are decided here, so the page never
// guesses a sentence from a boolean.
export type StripeConnectState =
  | "never_connected"
  | "account_gone"
  | "paused"
  | "incomplete"
  | "reviewing"
  | "ready";

export type StripeConnectStatus = {
  state: StripeConnectState;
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

const requirementLabel = (code: string) => code.replace(/\./g, " ").replace(/_/g, " ");

// Stripe returns requirement codes ("individual.verification.document",
// "external_account") that mean nothing to a seller. Say what is missing in
// plain words and point them at the dashboard where they can fix it.
export const summarizeStripeAccount = (
  account: any,
  options: { accountGone?: boolean } = {},
): StripeConnectStatus => {
  if (!account) {
    // No account on the seller row is not the same as an account the seller had
    // and Stripe no longer knows about. The caller is the only place that knows
    // which one it is holding, so it says so and this decides the words.
    const gone = options.accountGone === true;
    return {
      state: gone ? "account_gone" : "never_connected",
      heading: gone ? "Stripe account not found" : "No Stripe account connected",
      connected: false,
      canTakePayments: false,
      chargesEnabled: false,
      payoutsEnabled: false,
      detailsSubmitted: false,
      requirementsDue: [],
      disabledReason: null,
      message: gone
        ? "The Stripe account this shop was connected to can no longer be found. Start the setup again to connect a new one."
        : "This shop has no Stripe account connected.",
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
  let state: StripeConnectState;
  if (canTakePayments) {
    state = "ready";
    message = "Stripe is done checking this account.";
  } else if (disabledReason) {
    state = "paused";
    message = `Stripe has paused this account (${disabledReason.replace(/_/g, " ")}).`;
  } else if (requirementsDue.length) {
    state = "incomplete";
    message = `Stripe still needs more information: ${requirementsDue.map(requirementLabel).join(", ")}.`;
  } else if (!detailsSubmitted) {
    state = "incomplete";
    message = "Stripe onboarding was not finished.";
  } else {
    state = "reviewing";
    message = "Stripe is still reviewing this account.";
  }

  // Every state where the account exists answers the page's question the same
  // way: it cannot take a card payment yet, and the message says which of the
  // four reasons it is. Only the missing-account states need different words,
  // and they are decided above.
  const heading = state === "ready" ? "Card payments are on" : "Card payments are not available yet";

  return {
    state,
    heading,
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
