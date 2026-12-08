// Where a seller can be paid, and how much of their balance they can ask for, in one
// place and without a database.
//
// The payout rail is one merchant account of ours that sends money to a recipient the
// request describes by an issuer and that issuer's identifiers. A seller connects nothing,
// has no account there and hands back no provider id, so nothing in this file models an
// onboarding: it answers four questions instead - is this destination complete enough to
// send to, what does a person need to read before sending it, is this amount inside the
// channel's limits, and what has the channel promised about when the money is final.
//
// Every number is the rail's own, and it is kept in minor units because that is what the
// ledger, the provider and every amount in this tree use. The channel minimums and the
// wallet caps are the rail's documented limits, so they are stated here with the figure
// they came from rather than left to a screen to remember.

/** The seven issuers the rail accepts, in its own spelling. */
export const PAYOUT_ISSUERS = [
  "vodafone",
  "etisalat",
  "orange",
  "bank_wallet",
  "bank_card",
  "instant_bank",
  "post",
] as const;

export type PayoutIssuer = (typeof PAYOUT_ISSUERS)[number];

/** Wallets: an msisdn, settled on the spot. */
export const WALLET_ISSUERS = ["vodafone", "etisalat", "orange", "bank_wallet"] as const;

/** Bank channels: an account number or IBAN plus the bank's code. */
export const BANK_ISSUERS = ["bank_card", "instant_bank"] as const;

export const isPayoutIssuer = (value: unknown): value is PayoutIssuer =>
  typeof value === "string" && (PAYOUT_ISSUERS as readonly string[]).includes(value);

export const isWalletIssuer = (value: unknown): boolean =>
  typeof value === "string" && (WALLET_ISSUERS as readonly string[]).includes(value);

export const isBankIssuer = (value: unknown): boolean =>
  typeof value === "string" && (BANK_ISSUERS as readonly string[]).includes(value);

/** One EGP, in the minor units every amount here is stated in. */
const EGP = 100;

/**
 * What a channel promises about when its money is final.
 *
 * Three of the seven are a duration and one is a cut-off, and a cut-off is not a duration:
 * Egypt Post settles next business day for a submission before 2:00 PM and within two
 * business days after it, so flattening it into "next business day" would promise a speed
 * on an afternoon request that the channel does not keep. The shape carries both, and the
 * label is the sentence a seller reads.
 */
export type SettlementPromise = {
  kind: "instant" | "hours" | "working_days" | "cutoff";
  /** Stored on the request when it is approved, so an old row keeps its own promise. */
  label: string;
  /** A duration channel: the most it can take, in working days. */
  days?: number;
  /** A channel with a daily cut-off: the hour, in Egypt time, that starts the shorter clock. */
  cutoffHour?: number;
};

export const settlementForIssuer = (issuer: PayoutIssuer): SettlementPromise => {
  if (isWalletIssuer(issuer)) {
    return { kind: "instant", label: "Arrives immediately" };
  }
  if (issuer === "bank_card") {
    // The only channel the rail lists outside Egypt (Egypt, UAE, KSA); nothing here reads
    // that yet, but a destination added from another country is this one.
    return { kind: "working_days", days: 3, label: "Arrives within 3 working days" };
  }
  if (issuer === "instant_bank") {
    return { kind: "hours", label: "Arrives within a few hours" };
  }
  return {
    kind: "cutoff",
    cutoffHour: 14,
    label: "Submitted before 2:00 PM: next business day. After 2:00 PM: within 2 business days.",
  };
};

/** The smallest payout each channel accepts, in minor units. */
export const MINIMUM_MINOR_BY_ISSUER: Record<PayoutIssuer, number> = {
  vodafone: 1 * EGP,
  etisalat: 1 * EGP,
  orange: 1 * EGP,
  bank_wallet: 1 * EGP,
  bank_card: 5 * EGP,
  instant_bank: 112 * EGP,
  post: 5 * EGP,
};

/**
 * The wallet caps, per recipient number rather than per shop: a number that has taken
 * 60,000 EGP today cannot take another payout today from anyone, and the rail refuses it
 * when it does. So the day and month figures are checked against a sum over every payout
 * to the same identifier, which is why the request row keeps that identifier.
 */
export const WALLET_CAP_MINOR = {
  perTransaction: 60_000 * EGP,
  perDay: 60_000 * EGP,
  perMonth: 200_000 * EGP,
} as const;

const MSISDN = /^0\d{10}$/;
/** An Egyptian IBAN: EG and 27 digits, which is also the shape of an account number. */
const BANK_ACCOUNT = /^EG\d{27}$/i;
const NATIONAL_ID = /^\d{14}$/;
const BANK_CODE = /^\d{1,10}$/;

export type PayoutMethodInput = {
  issuer?: string | null;
  holderName?: string | null;
  label?: string | null;
  msisdn?: string | null;
  bankCardNumber?: string | null;
  bankCode?: string | null;
  bankTransactionType?: string | null;
  nationalId?: string | null;
};

const clean = (value?: string | null): string => String(value ?? "").trim();

/**
 * Why this destination cannot be saved, or null when it can.
 *
 * The message names the field and the shape it has to be, because the person who typed it
 * is the person who can fix it - "invalid payout method" is a support ticket.
 */
export const payoutMethodRefusal = (input: PayoutMethodInput): string | null => {
  if (!isPayoutIssuer(input.issuer)) return "Choose where the money should go.";
  if (clean(input.holderName).length < 3) return "Enter the full name on the account.";
  if (clean(input.label).length === 0) return "Give this destination a name you will recognise.";

  if (isWalletIssuer(input.issuer)) {
    const msisdn = clean(input.msisdn);
    if (!MSISDN.test(msisdn)) return "Enter the wallet number as 11 digits starting with 0.";
    return null;
  }

  if (isBankIssuer(input.issuer)) {
    if (!BANK_ACCOUNT.test(clean(input.bankCardNumber))) {
      return "Enter the account number or IBAN: EG followed by 27 digits.";
    }
    if (!BANK_CODE.test(clean(input.bankCode))) return "Enter the bank code.";
    if (clean(input.bankTransactionType).length === 0) return "Choose the bank payout type.";
    return null;
  }

  // post
  if (!NATIONAL_ID.test(clean(input.nationalId))) return "Enter the 14-digit national ID.";
  return null;
};

/** The identifier the money is sent to, whichever field this issuer uses. */
export const identifierOf = (method: PayoutMethodInput): string => {
  if (isWalletIssuer(method.issuer)) return clean(method.msisdn);
  if (isBankIssuer(method.issuer)) return clean(method.bankCardNumber);
  return clean(method.nationalId);
};

/**
 * The line a person reads before sending money, and the line copied onto the request.
 *
 * It carries the holder name and the identifier in full: this is the seller's own record
 * and the person paying it has to be able to compare it with what the rail shows them.
 */
export const payoutMethodSummary = (method: PayoutMethodInput): string => {
  const issuer = isPayoutIssuer(method.issuer) ? method.issuer : "unknown";
  return `${clean(method.holderName)} - ${issuer} ${identifierOf(method)}`.trim();
};

/** Whether a saved destination may be paid: archived and unverified ones may not. */
export const payoutReadinessRefusal = (method: {
  archivedAt?: Date | string | null;
  verifiedStatus?: string | null;
}): string | null => {
  if (method.archivedAt) return "This destination has been removed. Choose another one.";
  const status = clean(method.verifiedStatus) || "unverified";
  if (status === "rejected") return "This destination could not be verified. Add another one.";
  if (status !== "verified") return "This destination is still being verified.";
  return null;
};

const egp = (minor: number): string => (minor / EGP).toFixed(2);

export type WithdrawalAmountInput = {
  issuer?: string | null;
  amountMinor: number;
  /** Every payout already sent to this recipient today, in minor units. */
  sentTodayMinor?: number;
  /** Every payout already sent to this recipient this calendar month, in minor units. */
  sentThisMonthMinor?: number;
};

/**
 * Why this amount cannot be asked for on this channel, or null when it can.
 *
 * The wallet figures are checked against what the recipient has already taken today and
 * this month, not only against this one request: a seller can send four payouts of 60,000
 * and the rail will refuse the second one, so the refusal belongs here and before the
 * request is made rather than in the rail's error afterwards.
 *
 * The caps are the recipient wallet's, not our account's, so a payout the sums here allow
 * can still be refused by the rail when that wallet has hit its own limit elsewhere. That
 * is a refusal the send path has to survive and report, not something this function can
 * validate away.
 */
export const withdrawalAmountRefusal = (input: WithdrawalAmountInput): string | null => {
  if (!isPayoutIssuer(input.issuer)) return "Choose where the money should go.";
  const amount = Math.round(Number(input.amountMinor ?? 0));
  if (!Number.isFinite(amount) || amount <= 0) return "Enter an amount greater than zero.";

  const minimum = MINIMUM_MINOR_BY_ISSUER[input.issuer];
  if (minimum !== undefined && amount < minimum) {
    return `The smallest payout on this channel is ${egp(minimum)} EGP.`;
  }

  if (!isWalletIssuer(input.issuer)) return null;

  if (amount > WALLET_CAP_MINOR.perTransaction) {
    return `A wallet payout is capped at ${egp(WALLET_CAP_MINOR.perTransaction)} EGP.`;
  }
  const today = Math.max(0, Math.round(Number(input.sentTodayMinor ?? 0)));
  if (today + amount > WALLET_CAP_MINOR.perDay) {
    const left = Math.max(0, WALLET_CAP_MINOR.perDay - today);
    return `This wallet has taken ${egp(today)} EGP today and can take ${egp(left)} EGP more before the daily cap of ${egp(WALLET_CAP_MINOR.perDay)} EGP.`;
  }
  const month = Math.max(0, Math.round(Number(input.sentThisMonthMinor ?? 0)));
  if (month + amount > WALLET_CAP_MINOR.perMonth) {
    const left = Math.max(0, WALLET_CAP_MINOR.perMonth - month);
    return `This wallet has taken ${egp(month)} EGP this month and can take ${egp(left)} EGP more before the monthly cap of ${egp(WALLET_CAP_MINOR.perMonth)} EGP.`;
  }
  return null;
};

/** The statuses a request can be in. `approved` is money on its way, not money settled. */
export const WITHDRAWAL_STATUSES = ["pending", "approved", "declined", "cancelled"] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

/** The statuses that count against a recipient's daily and monthly caps. */
export const COUNTED_TOWARD_CAPS: readonly WithdrawalStatus[] = ["approved"];
