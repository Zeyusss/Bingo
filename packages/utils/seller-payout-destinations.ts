// Where a seller can be paid: every rail they might want, which of them this platform can
// actually send on, and the rules that keep a destination from being swapped under a payout.
//
// The rail is not fixed. Paymob is being negotiated, a sending entity outside Egypt is being
// set up, and more rails will follow, so a destination type is data here and a string on the
// row: adding one is an entry in this file, never a migration of existing rows.
//
// Two things are attached to the TYPE rather than to the seller's row, because they are
// properties of the rail and not of this seller's destination:
//
//   1. a capability state - live, needs_account or unsupported - with a short reason a
//      seller-facing screen can print. Today only the seven Paymob issuers and a manual bank
//      transfer are live; the rest need an account we do not have yet.
//   2. a settlement promise, the same shape the Paymob channels already use.
//
// Neither is baked in as a country assumption. Which rails are live and where the sending
// entity is registered are configuration (`payoutRailConfig`), because whether a rail can be
// sent unattended depends on that entity, not on the code: a Wise transfer can only be funded
// through the API by a business account in one of six countries, and PayPal payouts cannot be
// sent from Egypt at all. Flip the configuration when the entity exists; do not edit a rule.
//
// One deliberate omission: every amount in the wallet is stated in EGP minor units, and a
// rail that pays in another currency will need a currency on the request before it can be
// sent on. Recorded here rather than guessed at with a per-type currency field nobody reads.
//
// No provider client lives here or anywhere in this slice. The table says what each rail
// needs and whether we can pay it; sending is a later slice, and the send path refuses by
// type rather than falling through a chain of ifs.
import { MARKETPLACE_TIME_ZONE, addCalendarDaysIn } from "./day-window";
import { RETIRED_DESTINATION_SENTENCE, isRetiredDestination } from "./seller-payout-retired";
import { settlementWindowReasonForType } from "./seller-withdrawal";
import {
  PAYOUT_ISSUERS,
  isPayoutIssuer,
  settlementWindowForType,
  type PayoutIssuer,
  type SettlementPromise,
} from "./seller-withdrawal";

/** Every destination type the marketplace knows about. */
export const DESTINATION_TYPES = [
  // Through Paymob, the Egyptian disbursement rail.
  ...PAYOUT_ISSUERS,
  // Global wallets and platforms.
  "paypal",
  "payoneer",
  "wise",
  "stripe_connect",
  // Cash and agent counters.
  "western_union",
  "moneygram",
  // An international bank transfer.
  "swift_wire",
  // A person sends the money outside the system and records the reference.
  "manual_bank_transfer",
] as const;

export type DestinationType = (typeof DESTINATION_TYPES)[number];

// The retired set and its sentence live in their own module: the window table needs them too, and
// these two modules may not import each other. Re-exported here so callers keep one import.
export {
  RETIRED_DESTINATION_TYPES,
  RETIRED_DESTINATION_SENTENCE,
  isRetiredDestination,
  type RetiredDestinationType,
} from "./seller-payout-retired";

export const isDestinationType = (value: unknown): value is DestinationType =>
  typeof value === "string" && (DESTINATION_TYPES as readonly string[]).includes(value);

/** How the identifier of a type is shaped, which is what validation and masking follow. */
export type IdentifierKind =
  | "msisdn"
  | "bank_account"
  | "national_id"
  | "paypal"
  | "payoneer"
  | "wise"
  | "stripe_account"
  | "cash_pickup"
  | "swift"
  | "manual_bank";

/** Whether we can send on this rail today, and if not, what we are missing. */
export type DestinationCapabilityState = "live" | "needs_account" | "unsupported";

/** How a payout on this rail leaves the building, which is not the same as being payable. */
export type DestinationAutomation = "automatic" | "conditional" | "manual" | "unknown";

export type DestinationTypeInfo = {
  /** The seller-facing name of the rail. */
  name: string;
  /** Which family it belongs to, for grouping on a screen. */
  family: "paymob" | "global" | "cash_agent" | "bank" | "manual";
  identifier: IdentifierKind;
  /** Whether the identifier may be shown as its last four, or must be masked whole. */
  display: "last_four" | "fully_masked";
  /** The state when this deployment has no configuration saying otherwise. */
  defaultState: DestinationCapabilityState;
  /** Why it is not live, in the words a seller reads. Null when it is live by default. */
  reason: string | null;
  automation: DestinationAutomation;
  /** For a conditional rail: the sender-entity countries that make it automatic. */
  automaticSenderCountries?: readonly string[];
  /** Why it cannot be unattended, in the words an operator reads. Null when it can be. */
  automationReason: string | null;
  /** What a later send path has to know about this rail. Not shown to a seller. */
  note?: string;
  /**
   * What this rail's identifier field asks for, when the generic label for its identifier
   * kind is ambiguous on this rail. A seller-facing sentence, shown under the field.
   *
   * It lives on the table rather than in the form because it is a fact about the rail: four
   * rails take an msisdn, and three of them are mobile wallets whose number is obvious. The
   * fourth is a bank's, and "Wallet number" on its own cannot say whose.
   */
  identifierHint?: string;
};

/**
 * The countries whose business accounts can fund a Wise transfer through the API. Anywhere
 * else the transfer is created through the API and then funded by hand in the dashboard, so
 * a Wise payout is only unattended when the sending entity sits in one of these.
 * Source: Wise Platform API funding documentation, recorded with the type rather than in a
 * rule, because it is a property of where the entity is registered.
 */
export const WISE_API_FUNDING_COUNTRIES = ["US", "CA", "AU", "NZ", "SG", "MY"] as const;

const live = (
  name: string,
  identifier: IdentifierKind,
  display: DestinationTypeInfo["display"] = "last_four",
  extra: Partial<DestinationTypeInfo> = {},
): DestinationTypeInfo => ({
  name,
  family: "paymob",
  identifier,
  display,
  defaultState: "live",
  reason: null,
  automation: "automatic",
  automationReason: null,
  ...extra,
});

const needsAccount = (
  name: string,
  family: DestinationTypeInfo["family"],
  identifier: IdentifierKind,
  reason: string,
  extra: Partial<DestinationTypeInfo> = {},
): DestinationTypeInfo => ({
  name,
  family,
  identifier,
  display: "last_four",
  defaultState: "needs_account",
  reason,
  automation: "automatic",
  automationReason: null,
  ...extra,
});

/**
 * One entry per type. The reasons say which account is missing, not that the rail is
 * impossible, because none of these is impossible - they need an account we have not opened.
 */
export const DESTINATION_TYPE_INFO: Record<DestinationType, DestinationTypeInfo> = {
  // Through Paymob. Settlement, minimums and wallet caps for these live in
  // seller-withdrawal.ts and are not repeated here.
  vodafone: live("Vodafone Cash", "msisdn"),
  etisalat: live("Etisalat Cash", "msisdn"),
  orange: live("Orange Cash", "msisdn"),
  bank_wallet: live("Bank mobile wallet", "msisdn", "last_four", {
    identifierHint:
      "The mobile number you registered with your bank's wallet.",
  }),
  // Paymob's own channel is called "Bank Card" and takes a card, an account number or an IBAN:
  // its disbursement-channel page asks for "a card or account number, a bank code, and the
  // recipient's full name". The name promised a card and the field under it asked for an
  // account number, so the seller chose one thing and was asked for another. The name now
  // carries the second form it accepts, and the hint says all three, because the bank code
  // beside it is required for every one of them.
  bank_card: live("Bank card or account", "bank_account", "last_four", {
    identifierHint:
      "A card number, an account number, or an IBAN. Whichever you enter, the bank code below is what tells us which bank to send it to.",
  }),
  instant_bank: live("Instant bank transfer", "bank_account"),
  // A national ID is the most sensitive identifier on the list, so it is never shown as its
  // last four anywhere: its last four are a date of birth.
  post: live("Egypt Post", "national_id", "fully_masked"),

  paypal: needsAccount(
    "PayPal",
    "global",
    "paypal",
    "We do not have a PayPal account that can send payouts yet. PayPal payouts can only be sent from certain countries and Egypt is not one of them, so this becomes payable once our account outside Egypt exists.",
    {
      automationReason: null,
      note: "PayPal Payouts: POST /v1/payments/payouts, sender country must be on PayPal's supported list. Payable only when PAYOUT_LIVE_TYPES includes paypal and the sending entity is outside Egypt.",
    },
  ),
  payoneer: needsAccount(
    "Payoneer",
    "global",
    "payoneer",
    "We do not have a Payoneer payout programme yet, so this cannot be paid. The address is saved for when it can.",
    {
      note: "Payoneer Mass Payouts: POST /v4/programs/{program_id}/masspayouts, up to 500 payouts per call, funds deposited with Payoneer in advance. The payee normally has to be registered with a payee_id first; the white-label One Step Payments mode submits the beneficiary's own details in the same call and is the intended mode for a marketplace with many sellers.",
    },
  ),
  wise: needsAccount(
    "Wise",
    "global",
    "wise",
    "We do not have a Wise account yet, so this cannot be paid. The address is saved for when it can.",
    {
      automation: "conditional",
      automaticSenderCountries: WISE_API_FUNDING_COUNTRIES,
      automationReason:
        "A Wise transfer is created through the API and then funded, and funding through the API only works for a business account in the US, Canada, Australia, New Zealand, Singapore or Malaysia. Anywhere else it has to be funded by hand in the Wise dashboard, so this payout cannot be unattended.",
      note: "Wise Platform API: recipient, then quote, then transfer, then fund. Four calls per payout, no batching.",
    },
  ),
  stripe_connect: needsAccount(
    "Stripe",
    "global",
    "stripe_account",
    "We do not have a Stripe Connect platform account for payouts yet, so this cannot be paid. The account is saved for when it can.",
    {
      note: "A Stripe destination is a connected account id (acct_...). This is a destination row, not sellers.stripeId: that column and the destination-charge path are untouched by this slice.",
    },
  ),

  western_union: needsAccount(
    "Western Union",
    "cash_agent",
    "cash_pickup",
    "We do not have a Western Union payout account yet, so this cannot be paid. The details are saved for when it can.",
    {
      automation: "unknown",
      automationReason:
        "How a Western Union payout would be sent is not settled, so it cannot be treated as unattended.",
      note: "Cash pickup also needs the receiving country, which comes from the corridor configuration at send time rather than from the destination row. Recorded as a deliberate omission, not a gap.",
    },
  ),
  moneygram: needsAccount(
    "MoneyGram",
    "cash_agent",
    "cash_pickup",
    "We do not have a MoneyGram payout account yet, so this cannot be paid. The details are saved for when it can.",
    {
      automation: "unknown",
      automationReason:
        "How a MoneyGram payout would be sent is not settled, so it cannot be treated as unattended.",
      note: "Same corridor-country omission as Western Union: the receiving country comes from configuration at send time.",
    },
  ),
  swift_wire: needsAccount(
    "International bank transfer",
    "bank",
    "swift",
    "We do not have a bank account set up to send international transfers yet, so this cannot be paid. The account is saved for when it can.",
    {
      automation: "unknown",
      automationReason:
        "How an international transfer would be sent is not settled, so it cannot be treated as unattended.",
      note: "Identifier is an IBAN or account number; the bank's SWIFT/BIC goes in bankCode, which is the row's routing field for every bank-shaped type.",
    },
  ),
  manual_bank_transfer: {
    name: "Manual bank transfer",
    family: "manual",
    identifier: "manual_bank",
    display: "last_four",
    defaultState: "live",
    reason: null,
    automation: "manual",
    automationReason:
      "A person sends this transfer outside the system and records the reference, so it is never unattended.",
    note: "The fallback that keeps a seller payable on day one, before any rail is live.",
  },
};

/**
 * What this deployment can send on, and where its sending entity is registered.
 *
 * Both come from the environment so the capability can be flipped without a code change: the
 * defaults are what is true today (the seven Paymob issuers and a manual transfer, no entity
 * outside Egypt), and the variables are the switch.
 */
export type PayoutRailConfig = {
  /** Rails this deployment can actually send on. */
  liveTypes: readonly string[];
  /** ISO country of the entity that sends the money, or null when there is none yet. */
  senderCountry: string | null;
};

const DEFAULT_LIVE_TYPES: readonly DestinationType[] = [
  ...PAYOUT_ISSUERS,
  "manual_bank_transfer",
];

export const payoutRailConfig = (
  env: Record<string, string | undefined> = process.env,
): PayoutRailConfig => {
  const configured = (env.PAYOUT_LIVE_TYPES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const country = (env.PAYOUT_SENDER_COUNTRY ?? "").trim().toUpperCase();
  return {
    liveTypes: configured.length > 0 ? configured : DEFAULT_LIVE_TYPES,
    senderCountry: country.length > 0 ? country : null,
  };
};

export type DestinationCapability = {
  type: DestinationType;
  name: string;
  family: DestinationTypeInfo["family"];
  identifier: IdentifierKind;
  /** Whether the identifier may be shown as its last four, or must be masked whole. */
  display: DestinationTypeInfo["display"];
  state: DestinationCapabilityState;
  /** True only when the state is live: a saved destination is not a payable one. */
  payable: boolean;
  /** Why it cannot be paid, in the words a seller reads. Null when it can. */
  reason: string | null;
  automation: DestinationAutomation;
  /** What this rail's identifier field asks for, when the generic label is ambiguous. */
  identifierHint?: string;
};

export const destinationCapability = (
  type: unknown,
  config: PayoutRailConfig = payoutRailConfig(),
): DestinationCapability | null => {
  if (!isDestinationType(type)) return null;
  const info = DESTINATION_TYPE_INFO[type];
  const state: DestinationCapabilityState = config.liveTypes.includes(type)
    ? "live"
    : info.defaultState;
  // A retired type keeps its row and its identifier, and answers with the retirement sentence
  // rather than the rail's "no account yet" reason: the difference a seller needs to read is "we do
  // not offer this" rather than "we have not set it up yet". No new field: payable and reason
  // already say it.
  if (isRetiredDestination(type)) {
    return {
      type,
      name: info.name,
      family: info.family,
      identifier: info.identifier,
      display: info.display,
      // "unsupported", not the rail's default state: the create route refuses on exactly this
      // value, and `needs_account` walked through it - a request could still be given a retired
      // destination with isDefault set, while the offer list had already stopped showing it.
      state: "unsupported",
      payable: false,
      reason: RETIRED_DESTINATION_SENTENCE,
      automation: info.automation,
      ...(info.identifierHint ? { identifierHint: info.identifierHint } : {}),
    };
  }
  return {
    type,
    name: info.name,
    family: info.family,
    identifier: info.identifier,
    display: info.display,
    state,
    payable: state === "live",
    reason: state === "live" ? null : info.reason,
    automation: info.automation,
    ...(info.identifierHint ? { identifierHint: info.identifierHint } : {}),
  };
};

/** Every type with its capability resolved for this deployment, for a seller-facing list. */
export const destinationCapabilities = (
  config: PayoutRailConfig = payoutRailConfig(),
): DestinationCapability[] =>
  DESTINATION_TYPES
    // A retired type is not offered. Its saved rows still answer through destinationCapability,
    // which is where the sentence lives, so the row is shown rather than dropped.
    .filter((type) => !isRetiredDestination(type))
    .map((type) => destinationCapability(type, config))
    .filter((entry): entry is DestinationCapability => entry !== null);

/** Why this type cannot be paid right now, or null when it can. */
export const payoutCapabilityRefusal = (
  type: unknown,
  config: PayoutRailConfig = payoutRailConfig(),
): string | null => {
  const found = destinationCapability(type, config);
  if (!found) return "Choose where the money should go.";
  return found.payable ? null : found.reason;
};

/**
 * Why a payout on this rail cannot be sent unattended, or null when it can.
 *
 * Separate from the capability on purpose: a rail can be live and still need a person, and a
 * rail that is live but conditional on where the sending entity sits would silently go
 * half-automatic if this were folded into `payable`.
 */
export const automaticPayoutRefusal = (
  type: unknown,
  config: PayoutRailConfig = payoutRailConfig(),
): string | null => {
  if (!isDestinationType(type)) return "Choose where the money should go.";
  const info = DESTINATION_TYPE_INFO[type];
  if (info.automation === "automatic") return null;
  if (info.automation === "manual") return info.automationReason;
  if (info.automation === "unknown") return info.automationReason;
  const allowed = info.automaticSenderCountries ?? [];
  if (config.senderCountry && allowed.includes(config.senderCountry)) return null;
  return info.automationReason;
};

/**
 * When the money is final on this rail.
 *
 * The seven Paymob channels answer from seller-withdrawal.ts, which is where their cut-off,
 * working-day and instant promises are stated and tested; nothing is restated here. Every
 * other rail answers "not agreed yet", because no window is agreed on it and inventing a
 * delivery time would promise a seller something the system cannot keep. That is true whether
 * or not we have an account on the rail: a rail can be live and still publish no window, and
 * the sentence a seller reads has to be true in both states.
 */
export type DestinationSettlement =
  | { known: true; promise: SettlementPromise }
  | { known: false; label: string };

export const settlementForDestination = (
  type: unknown,
  table: Readonly<Record<string, SettlementPromise | null>> | undefined = undefined,
): DestinationSettlement | null => {
  if (!isDestinationType(type)) return null;
  // The same table the approval list reads, so the two answers cannot disagree about which
  // channels publish a window. It is a parameter for the same reason the choices take one: a
  // case can then show that the answer follows the table rather than happening to agree with
  // it today.
  const window = settlementWindowForType(type, table);
  if (window) return { known: true, promise: window };
  // A null in the table is three different situations, and SETTLEMENT_WINDOW_REASON_BY_TYPE is
  // where they are told apart: a channel we do not offer, a channel a person moves by hand, and a
  // channel we have no account on. Without this the stranded seller on a retired destination read
  // a settings gap - "no time is agreed yet" - instead of "choose another destination", which is
  // the sentence that tells them what to do about their money.
  const stated = settlementWindowReasonForType(type);
  if (stated) return { known: false, label: stated };
  return {
    known: false,
    label:
      "No settlement time is agreed yet for this destination, so nothing here can promise when the money lands.",
  };
};

/**
 * Which currencies each rail can pay.
 *
 * Paymob disburses Egyptian pounds, so its seven channels are EGP and nothing else, and a
 * hand transfer is EGP because the person sending it moves EGP. Every rail we have no
 * account on answers null instead of a guessed list: which currencies a PayPal or a Wise
 * payout can carry is the provider's answer, and inventing one here would let the
 * withdrawal request accept a currency the rail would refuse. A withdrawal in a currency
 * the rail cannot pay is refused rather than converted, because converting is a rate
 * nobody in this repository can quote.
 */
export const DESTINATION_CURRENCIES: Record<DestinationType, readonly string[] | null> = {
  vodafone: ["EGP"],
  etisalat: ["EGP"],
  orange: ["EGP"],
  bank_wallet: ["EGP"],
  bank_card: ["EGP"],
  instant_bank: ["EGP"],
  post: ["EGP"],
  paypal: null,
  payoneer: null,
  wise: null,
  stripe_connect: null,
  western_union: null,
  moneygram: null,
  swift_wire: null,
  manual_bank_transfer: ["EGP"],
};

const CURRENCY_CODE = /^[A-Z]{3}$/;

export const isCurrencyCode = (value: unknown): boolean =>
  typeof value === "string" && CURRENCY_CODE.test(value.trim().toUpperCase());

/** Why this rail cannot pay a withdrawal in this currency, or null when it can. */
export const currencyRefusal = (type: unknown, currency: unknown): string | null => {
  if (!isDestinationType(type)) return "Choose where the money should go.";
  if (!isCurrencyCode(currency)) return "Choose the currency the money should be sent in.";
  const code = String(currency).trim().toUpperCase();
  const payable = DESTINATION_CURRENCIES[type];
  const name = DESTINATION_TYPE_INFO[type].name;
  if (payable === null) {
    return `We have not settled which currencies ${name} can pay, so a ${code} withdrawal cannot be checked against it.`;
  }
  if (payable.includes(code)) return null;
  return `${name} is paid in ${payable.join(" or ")}. A ${code} withdrawal cannot be sent to this destination.`;
};

/**
 * Whether a seller can request a withdrawal at all, as the refusal a route answers.
 *
 * The switch itself lives in `withdrawals-switch.ts` and is read from the admin setting by
 * `currentWithdrawalsOpen()` in the order service; this helper is the sentence a caller uses when it
 * is shut. The reason this comment used to give for the door being closed was that the debits were
 * not written when a refund settles or a chargeback opens, so every figure the wallet reported was an
 * upper bound. That is no longer true, and it was already false when it was written: the
 * settled-in-full webhook arm and the pending-refund sweep both call `syncSellerLedgerInTransaction`
 * inside the transaction that moves the status, and a dispute opening writes the ledger at
 * `chargeback-order-writes.ts:449`. Row 1856 records the correction.
 *
 * What stays true is the shape: one read, asked by the wallet payload, the console queue and the
 * request route alike, so the three cannot disagree about whether withdrawals exist.
 *
 * The state is an ARGUMENT, with no default. It used to default to the switch module's own read,
 * which meant a caller that forgot to read it got a live answer from somewhere else and the route's
 * decision was made on a value nobody had checked. Now a caller that has not read the setting does
 * not compile, and the one reading is the request route's, handed to the decision it refuses on.
 * Called with nothing at all - a caller that read nothing - the door reads closed, which is the
 * direction every unreadable answer in this module fails in.
 */

export const WITHDRAWALS_CLOSED_REASON =
  "Withdrawals aren't open yet. The wallet shows the balance we've recorded so far. No withdrawal was requested and no money was held for this request.";

export const withdrawalAvailabilityRefusal = (open: boolean): string | null =>
  open === true ? null : WITHDRAWALS_CLOSED_REASON;

/** The columns a destination read needs. A row carries more; a read returns less. */
export type DestinationRow = {
  id: string;
  type: string;
  holderName?: string | null;
  label?: string | null;
  identifierLast4?: string | null;
  bankCode?: string | null;
  bankTransactionType?: string | null;
  verifiedStatus?: string | null;
  verifiedAt?: Date | string | null;
  payableAfter?: Date | string | null;
  isDefault?: boolean | null;
  archivedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

/**
 * A destination as any read path may show it: the masked identifier, the rail, and the
 * state of the row. Never the ciphertext, never the hash, never the plaintext - the same
 * object the seller's list and the admin queue both return, so there is no second read
 * path that could forget.
 */
export const destinationSummaryOf = (row: DestinationRow) => {
  const capability = destinationCapability(row.type);
  return {
    id: String(row.id),
    type: String(row.type),
    name: capability?.name ?? null,
    holderName: row.holderName ?? null,
    label: row.label ?? null,
    masked: maskStoredIdentifier(row.type, row.identifierLast4),
    bankCode: row.bankCode ?? null,
    bankTransactionType: row.bankTransactionType ?? null,
    verifiedStatus: row.verifiedStatus ?? "unverified",
    verifiedAt: row.verifiedAt ?? null,
    payableAfter: row.payableAfter ?? null,
    isDefault: Boolean(row.isDefault),
    archivedAt: row.archivedAt ?? null,
    createdAt: row.createdAt ?? null,
    capability: capability
      ? { state: capability.state, payable: capability.payable, reason: capability.reason }
      : null,
    settlement: settlementForDestination(row.type),
  };
};

const clean = (value?: string | null): string => String(value ?? "").trim();

const MSISDN = /^0\d{10}$/;
const BANK_ACCOUNT = /^EG\d{27}$/i;
const NATIONAL_ID = /^\d{14}$/;
const BANK_CODE = /^\d{1,10}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PAYPAL = new RegExp(`${EMAIL.source}|^[A-Z0-9]{8,20}$`, "i");
const PAYONEER = new RegExp(`${EMAIL.source}|^\\d{8,12}$`, "i");
const STRIPE_ACCOUNT = /^acct_[A-Za-z0-9]{8,32}$/;
const CASH_PICKUP = /^\+\d{8,15}$/;
const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/i;
const SWIFT_BIC = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/i;

/**
 * The formatting a person adds when reading a number off a card or a phone screen.
 *
 * Spaces (including the non-breaking ones a copy-paste brings), dots, dashes, brackets and the
 * hyphens a keyboard produces. None of them is part of an identifier, and all of them are typed.
 */
const FORMATTING = /[\s\u00a0\u2007\u202f.\-()\u2010-\u2015]/g;

/**
 * One wallet, one key.
 *
 * The hash a payout destination keeps is what the recipient's caps sum over, and the caps are
 * the number's: a wallet that has taken 60,000 today cannot take another payout today from
 * anyone. That holds only if one wallet produces one hash, so the value that is hashed is this
 * function's output and never the string the seller typed. "01012345678" and "010 1234 5678"
 * are one wallet; hashed as typed they are two ceilings and two refusals for it.
 *
 * It lives here, beside the regexes that already decide what an identifier of each kind is,
 * because a second normaliser somewhere else is how two keys happen: `destinationRefusal`
 * validates this function's output and the route hashes it, so the set of values this platform
 * accepts is the set of values it keys.
 *
 * What is removed is formatting, not information. Case is folded only where the rail treats it
 * as insignificant - an IBAN is upper case by ISO 13616, an email address is matched without
 * case - and a Stripe account id is left exactly as given because its case is part of it. The
 * leading "+" of a cash-pickup number is part of the number, not formatting.
 */
export const canonicalIdentifierOf = (type: unknown, identifier: unknown): string => {
  const value = clean(typeof identifier === "string" ? identifier : String(identifier ?? ""));
  const found = destinationCapability(type);
  if (!found) return value;
  switch (found.identifier) {
    case "msisdn":
    case "national_id":
    case "cash_pickup":
      return value.replace(FORMATTING, "");
    case "bank_account":
    case "swift":
      // An IBAN is upper case by its own standard, and the account number beside it is digits.
      return value.replace(FORMATTING, "").toUpperCase();
    case "manual_bank":
      // Read by a person at a bank. The separators go, the case stays: it is their reference.
      return value.replace(FORMATTING, "");
    case "paypal":
    case "payoneer":
    case "wise":
      return value.toLowerCase();
    default:
      // stripe_account: `acct_` ids are case-sensitive, so nothing is folded.
      return value;
  }
};

export type DestinationInput = {
  type?: string | null;
  holderName?: string | null;
  label?: string | null;
  identifier?: string | null;
  bankCode?: string | null;
  bankTransactionType?: string | null;
};

/**
 * Why this destination cannot be saved, or null when it can.
 *
 * Saving is allowed for a rail we cannot pay yet: the seller keeps the address, the
 * capability decides what may be done with it. What is refused here is a destination that
 * could never be sent to by anyone - a wallet number of the wrong length, an IBAN that is
 * not one, a Stripe id that is not an account id.
 */
export const destinationRefusal = (input: DestinationInput): string | null => {
  const found = destinationCapability(input.type);
  if (!found) return "Choose where the money should go.";
  if (clean(input.holderName).length < 3) return "Enter the full name on the account.";
  if (clean(input.label).length === 0) return "Give this destination a name you will recognise.";

  // Validated after canonicalisation, not before: the value this platform accepts has to be the
  // value it keys, or a number that passed here can still be a second key in the caps.
  const identifier = canonicalIdentifierOf(input.type, input.identifier);
  switch (found.identifier) {
    case "msisdn":
      return MSISDN.test(identifier) ? null : "Enter the wallet number as 11 digits starting with 0.";
    case "bank_account":
      if (!BANK_ACCOUNT.test(identifier)) return "Enter the account number or IBAN: EG followed by 27 digits.";
      if (!BANK_CODE.test(clean(input.bankCode))) return "Enter the bank code.";
      if (clean(input.bankTransactionType).length === 0) return "Choose the bank payout type.";
      return null;
    case "national_id":
      return NATIONAL_ID.test(identifier) ? null : "Enter the 14-digit national ID.";
    case "paypal":
      return PAYPAL.test(identifier)
        ? null
        : "Enter the PayPal email address or PayPal ID this account is paid to.";
    case "payoneer":
      return PAYONEER.test(identifier)
        ? null
        : "Enter the email on the Payoneer account, or the Payoneer payee ID.";
    case "wise":
      return EMAIL.test(identifier) ? null : "Enter the email on the Wise account.";
    case "stripe_account":
      return STRIPE_ACCOUNT.test(identifier)
        ? null
        : "Enter the Stripe account ID, which starts with acct_.";
    case "cash_pickup":
      return CASH_PICKUP.test(identifier)
        ? null
        : "Enter the receiver's mobile number with its country code, like +201234567890.";
    case "swift":
      if (!IBAN.test(identifier)) return "Enter the IBAN or the account number the transfer goes to.";
      return SWIFT_BIC.test(clean(input.bankCode))
        ? null
        : "Enter the bank's SWIFT or BIC code, which is 8 or 11 characters.";
    case "manual_bank":
      // A hand transfer is read by a person at a bank, so the account number is theirs to
      // type: what matters is that something identifying was given.
      return identifier.length >= 6 ? null : "Enter the account number the transfer should go to.";
    default:
      return "Choose where the money should go.";
  }
};

/**
 * How an identifier is shown, everywhere: the seller's own list, the admin queue and any
 * export. The national ID is masked whole rather than to its last four, because the last
 * four of an Egyptian national ID are a date of birth.
 */
export const maskIdentifier = (type: unknown, identifier: string): string => {
  const found = destinationCapability(type);
  const value = clean(identifier);
  if (!found || value.length === 0) return "";
  if (found.display === "fully_masked") return "••••••••••••";
  return value.length <= 4 ? "••••" : `•••• ${value.slice(-4)}`;
};

/** The same rule for a stored row, which keeps only the last four and never the value. */
export const maskStoredIdentifier = (type: unknown, lastFour?: string | null): string => {
  const found = destinationCapability(type);
  if (!found) return "";
  if (found.display === "fully_masked") return "••••••••••••";
  const tail = clean(lastFour);
  return tail.length === 0 ? "••••" : `•••• ${tail}`;
};

/**
 * How long a new or changed destination waits before it can be paid, when nobody has set the
 * setting.
 *
 * Five calendar days is the STARTING VALUE and not the rule: it is a setting on the admin dashboard
 * (`site_config.payoutDestinationHoldDays`), because a hold that turns out to be too short for a
 * marketplace is the one number that decides whether an account takeover pays out before the seller
 * notices. Etsy holds five days, and a takeover moves in half a day. The value lives here so a read
 * that cannot answer still answers the conservative direction rather than no hold at all.
 *
 * The unit is CALENDAR DAYS, and the arithmetic is calendar days in the marketplace zone rather than
 * `now + n * 24h`: across a DST change the latter opens an hour off the wall clock the seller was
 * told, so a hold described as five days can end on the fourth evening. `addCalendarDaysIn` is the
 * one helper that adds a day the way the calendar does.
 */
export const PAYOUT_DESTINATION_HOLD_DAYS = 5;

/** The same wait in minutes at the nominal 24-hour day, for the payloads that speak minutes. */
export const DESTINATION_COOLING_MINUTES = PAYOUT_DESTINATION_HOLD_DAYS * 24 * 60;

/** Bounds the admin screen refuses outside of: a typo must not hold a shop for a year, or for none. */
export const PAYOUT_DESTINATION_HOLD_BOUNDS = { min: 1, max: 30 } as const;

/**
 * The hold in days, from the stored setting with the starting value for anything unreadable.
 *
 * A stored value outside the band is not a decision: it answers the starting value, and the admin
 * screen names the number it could not use. Zero is refused rather than accepted, because a hold of
 * zero is not a shorter hold, it is the absence of the defence this module exists for.
 */
export const destinationHoldDaysOf = (stored: unknown): number => {
  const bounds = PAYOUT_DESTINATION_HOLD_BOUNDS;
  return typeof stored === "number" &&
    Number.isInteger(stored) &&
    stored >= bounds.min &&
    stored <= bounds.max
    ? stored
    : PAYOUT_DESTINATION_HOLD_DAYS;
};

/** The old unit's band, kept only to read a value written before the unit moved. */
export const PAYOUT_DESTINATION_HOLD_HOURS_BOUNDS = { min: 1, max: 720 } as const;

/**
 * The hold in days from a row that may carry either unit, which is what a rename in Mongo costs.
 *
 * `payoutDestinationHoldHours` is gone from the schema, and a schema push is a drop plus a create:
 * the documents keep the old field and its number, and the new one arrives absent. Reading only the
 * new field would answer "nobody has set this" over a number somebody did set - and, worse, would
 * lengthen a hold an admin had chosen shorter than the starting value, because the stored figure is
 * still there in hours and nothing would read it.
 *
 * So both are read, days first, and an hours value is converted the only way that cannot shorten a
 * security hold: rounded UP to the whole day, clamped into the band. Twelve stored hours is a day,
 * not zero days. When both fields are valid the larger figure wins, so a value written by an old
 * instance mid-roll can only lengthen a hold. `fromHours` says the row still carries an hours value,
 * so the caller writes the effective figure back and clears it.
 */
export const destinationHoldDaysFromStored = (stored: {
  days?: unknown;
  hours?: unknown;
}): { days: number; fromHours: boolean } => {
  const bounds = PAYOUT_DESTINATION_HOLD_BOUNDS;
  const daysValue = stored?.days;
  const validDays =
    typeof daysValue === "number" && Number.isInteger(daysValue) && daysValue >= bounds.min && daysValue <= bounds.max
      ? daysValue
      : null;

  const hoursValue = stored?.hours;
  const hoursBand = PAYOUT_DESTINATION_HOLD_HOURS_BOUNDS;
  const validHours =
    typeof hoursValue === "number" &&
    Number.isInteger(hoursValue) &&
    hoursValue >= hoursBand.min &&
    hoursValue <= hoursBand.max
      ? Math.ceil(hoursValue / 24)
      : null;

  // When a row carries both, the LARGER wins, and this is the one rule in the file that is about a
  // rolling deploy rather than about a rename. An old admin-service instance can still serve the
  // PATCH, and its code writes the hours field and leaves days alone: the row then carries both, and
  // a converter that preferred days would answer the older figure - so an admin lengthening the hold
  // from one day to thirty would get one day, which is the direction a takeover defence cannot
  // afford. Taking the larger means a stale field can only ever lengthen a hold, never shorten it,
  // whichever order the roll happens in, and the same rule covers the case where the fields simply
  // disagree. It also cannot shorten a hold on a row that never had the problem: with only one field
  // valid, the other contributes nothing.
  const candidates = [validDays, validHours].filter((value): value is number => value !== null);
  if (candidates.length === 0) return { days: PAYOUT_DESTINATION_HOLD_DAYS, fromHours: false };
  const effective = Math.min(bounds.max, Math.max(bounds.min, Math.max(...candidates)));

  // `fromHours` says the row still carries an hours value, so the caller writes the effective figure
  // back and clears it: that is what stops the old field mattering. It is true even when days won,
  // because a stale hours value left on the row is what the next reader would have to reason about.
  return { days: effective, fromHours: validHours !== null };
};

/**
 * When a hold of `days` ends, as an instant: the same wall clock `days` calendar days on, in the
 * marketplace zone. The one place this arithmetic lives, so the row's `payableAfter`, the refusal
 * sentence and the seller's notice cannot disagree about which day the hold opens.
 */
export const destinationHoldEndsAt = (days: number, now: Date = new Date()): Date =>
  addCalendarDaysIn(MARKETPLACE_TIME_ZONE, destinationHoldDaysOf(days), now);

/** The wait in minutes for a hold of `days`, at the nominal day - a label, never the pricing. */
export const coolingMinutesOf = (days: number): number => destinationHoldDaysOf(days) * 24 * 60;

/**
 * Why a destination is not payable yet, or null when the cooling period has passed.
 *
 * This is the destination-swap defence: taking over an account and pointing the payout at
 * a new wallet is only worth doing if the money moves before the seller notices, so a new
 * or changed identifier waits a day, the seller is told when it is added, and a payout
 * requested inside the window is refused with the time it opens.
 */
const OPENS_AT = new Intl.DateTimeFormat("en-GB", {
  // The one business timezone, from the module that owns the day and month windows: the hour
  // printed here and the window the caps count in are the same zone or they are two answers
  // to one question. A second literal "Africa/Cairo" here is how one of them ends up on UTC.
  timeZone: MARKETPLACE_TIME_ZONE,
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * When a destination opens, in the words the seller reads.
 *
 * "11 December 2026 at 10:15", not 11/12/2026: a seller who reads 11/12 as the twelfth of
 * November is being told the wrong day about their own money, and the month is spelled for
 * that reason. The clock is Cairo's, the zone the caps and the business day already count in,
 * so the time here and the "in 23 hours" in the refusal sentence are the same instant said
 * two ways rather than two different instants.
 *
 * Null when the row carries no payableAfter: a destination that never waited is not "open
 * from" anything, and an empty label is better than one invented from the absence.
 */
export const coolingOpensLabel = (payableAfter?: Date | string | null): string | null => {
  if (!payableAfter) return null;
  const opens = payableAfter instanceof Date ? payableAfter : new Date(payableAfter);
  if (Number.isNaN(opens.getTime())) return null;
  const parts = OPENS_AT.formatToParts(opens);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")} ${part("month")} ${part("year")} at ${part("hour")}:${part("minute")}`;
};

/**
 * How long the wait has left, in the short form a dropdown option can carry: "23 hours".
 *
 * The option is a single line in a select, and the full stamp does not fit in it: printed
 * there it was clipped mid-minute, which is worse than not printing it. So the option says how
 * long, and the sentence under the field says the instant - one fact, two places, neither of
 * them truncated and neither of them repeating the other.
 */
export const coolingOpensIn = (input: { payableAfter?: Date | string | null; now?: Date }): string | null => {
  if (!input.payableAfter) return null;
  const opens = input.payableAfter instanceof Date ? input.payableAfter : new Date(input.payableAfter);
  if (Number.isNaN(opens.getTime())) return null;
  const now = input.now ?? new Date();
  if (now.getTime() >= opens.getTime()) return null;
  const hours = Math.ceil((opens.getTime() - now.getTime()) / (60 * 60 * 1000));
  return `${hours} hour${hours === 1 ? "" : "s"}`;
};

/**
 * Why a destination cannot be paid yet, or null once the wait has passed.
 *
 * The rule and nothing else: how long is left is coolingOpensIn's to say, and the instant it
 * opens is coolingOpensLabel's. This sentence used to carry the hours as well, so one card
 * stated the same fact three times - in the option, in "can be paid in 23 hours", and in "It
 * opens on 11 December 2026 at 09:24" - and the first of the three was cut off by the width of
 * the select. A rule that explains itself does not need to repeat the clock.
 */
export const coolingSentence = (input: { payableAfter?: Date | string | null; now?: Date }): string | null => {
  const rule = coolingRefusal(input);
  if (!rule) return null;
  const opens = coolingOpensLabel(input.payableAfter ?? null);
  return opens ? `${rule} It opens on ${opens}.` : rule;
};

export const coolingRefusal = (input: { payableAfter?: Date | string | null; now?: Date }): string | null => {
  if (!input.payableAfter) return null;
  const opens = input.payableAfter instanceof Date ? input.payableAfter : new Date(input.payableAfter);
  if (Number.isNaN(opens.getTime())) return "This destination is still being set up.";
  const now = input.now ?? new Date();
  if (now.getTime() >= opens.getTime()) return null;
  // A hold, not a day. The wait is a setting banded one to thirty days, so "on the same day it is
  // added" is false at the short end - a destination added at 11:00 on the first of the month can be
  // paid on the second - and it understates the long end by a month. The sentence that follows this one names the instant it
  // opens, so this says only the rule, and the rule is the same at every value: not yet, and here is
  // when.
  return "This payout method cannot be paid out yet.";
};

/**
 * The withdrawal states that mean the money is finished with this destination. The table's
 * six states are `pending`, `approved`, `declined`, `cancelled`, `paid` and `failed`, and
 * only these four are over.
 */
export const FINISHED_WITHDRAWAL_STATES = ["declined", "cancelled", "paid", "failed"] as const;

/**
 * The read that feeds destinationEditRefusal: every withdrawal on a destination that is not
 * finished, so the predicate is given the rows it refuses.
 *
 * Row 1133. The caller fetched only `pending` and `approved` - the two states that mean "open"
 * to a reader - so a withdrawal in a state nobody has classified never reached the predicate,
 * and widening the predicate alone did nothing for exactly the rows it was widened to protect.
 * The query and the predicate are one change, and this function is here so they cannot drift:
 * the caller imports it, and the test asserts its clause.
 *
 * `withdrawal_requests.status` is required with a default, so there is no absent arm to add;
 * `notIn` is the whole filter. A value that is not one of the six still matches it, which is
 * the point.
 */
export const unfinishedWithdrawalsWhere = (methodId: string) => ({
  methodId,
  status: { notIn: [...FINISHED_WITHDRAWAL_STATES] },
});

/**
 * Why a destination may not be edited right now, or null when it may.
 *
 * A destination with a withdrawal that is not finished is frozen: the row is the record of
 * where that money is going, and editing it would either send the payout somewhere else or
 * leave the request describing a destination that no longer exists. The refusal names the
 * withdrawal.
 */
export const destinationEditRefusal = (input: {
  openWithdrawals?: Array<{ id: string; status: string }>;
}): string | null => {
  // Row 1133. This used to keep only `pending` and `approved`, so a state added to the
  // table later - a "processing", a "settling", money committed and not yet paid - would
  // leave the destination editable while a payout was pointing at it. The states that mean
  // the withdrawal is over are named instead, and every other value freezes the
  // destination, including one nobody has classified.
  const open = (input.openWithdrawals ?? []).filter(
    (row) => !(FINISHED_WITHDRAWAL_STATES as readonly string[]).includes(row.status),
  );
  if (open.length === 0) return null;
  const first = open[0];
  // The sentence the seller reads, and what it must not contain.
  //
  // It used to interpolate the withdrawal's id, and for a state nobody had classified also
  // the raw state string: "This destination has a withdrawal on it (6b1bd5507e371fd0319d8848)
  // in the state \"processing\", which this screen does not recognise." Both are the
  // database's words rather than the seller's - an id names nothing they can look up, and a
  // state this screen cannot classify is by definition not a word it can explain. What the
  // seller can act on is that a withdrawal of theirs has not finished and that their own
  // requests table is where to find it.
  //
  // The two states this screen knows say what they are by existing: money is committed and
  // not yet paid. Any other state freezes the destination the same way, and the sentence
  // says so without quoting it. That second arm is reachable today only from a status the
  // product cannot write, and it becomes reachable the day a seventh status is added and not
  // classified here - the vocabulary and this sentence live in different files and nothing
  // reds when they diverge.
  //
  // Where the sentence points. It used to say "you can see it in your requests below", and
  // that was false in a case the product reaches: the requests table is the shop's fifty
  // newest, newest first, with no paging, while this refusal fires for a withdrawal on this
  // destination in any status outside the finished set - including one older than those
  // fifty, since another rail's requests consume the same fifty. So it says where the table
  // is and how it is ordered rather than promising the row is in it - and the UI pass measured
  // the other half: at 1280 the table begins below the fold, so "below" also costs a scroll.
  // Both are limits of the sentence rather than defects in it; the id it replaced was worse in
  // every one of them. Naming the withdrawal
  // by its amount and the day it was asked would be better and is not possible from here:
  // the input is id and status only, and the one caller selects exactly those two columns.
  const found = String(first.status ?? "").trim();
  const which = open.length > 1 ? `, along with ${open.length - 1} more` : "";
  if (found === "pending" || found === "approved") {
    return `One of your withdrawals from this destination has not finished${which}. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.`;
  }
  return `One of your withdrawals from this destination has not finished${which}, in a state this screen cannot name. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.`;
};

/**
 * Why a payout may not be sent to this destination yet, or null when it may.
 *
 * The schema has promised since this table was written that "a payout to it waits for this to
 * be verified, and that wait is stated rather than discovered". Nothing enforced it: every
 * row is written unverified, no screen showed the state, and nothing read it, so the promise
 * was a sentence in a comment. It is enforced here, at the two actions that commit money
 * (approve and pay), and the action that satisfies it is on the queue where the decision is
 * made - the admin records that they compared the name on the account against the seller's
 * reviewed identity documents.
 *
 * Refusing at approve rather than at the seller's request is deliberate. A seller cannot
 * verify their own account, and nothing puts a destination in front of a person until a
 * request does, so a refusal at request time would leave the seller holding a refusal with
 * nothing to do about it.
 */
export const destinationVerificationRefusal = (
  verifiedStatus?: string | null,
): string | null => {
  if (clean(verifiedStatus) === "verified") return null;
  return (
    "This account has not been checked yet, so nothing can be paid to it. Compare the name " +
    "on the account with the seller's identity documents, record the check on this request, " +
    "and the payout can be approved."
  );
};

/**
 * What the decision route says about the account a request points at, or null when it may go.
 *
 * The rule, in one sentence: an archived destination blocks the check, not the decision. A
 * request was made against the account the seller named while that account was live, and that
 * money still belongs to that account - refusing every decision on it would leave an approved
 * request that can be neither paid nor declined, because declining is only legal from pending.
 * What archiving does block is recording a check on an account that is gone, so an account
 * nobody checked and that has since been removed cannot be approved. `gone` covers the row that
 * was archived and the row that is no longer there at all: both leave nothing to check against,
 * and both have exactly one action left, which this sentence names.
 */
export const destinationDecisionRefusal = (input: {
  verifiedStatus?: unknown;
  gone?: boolean;
}): string | null => {
  if (clean(input.verifiedStatus as string | null) === "verified") return null;
  if (input.gone) {
    return (
      "The account this request was made to has been removed, so there is nothing left to " +
      "check it against. Decline the request instead: the money goes back to the seller's " +
      "available balance and they can ask again to an account that exists."
    );
  }
  return destinationVerificationRefusal(input.verifiedStatus as string | null);
};

/**
 * What a seller reads about that wait, or null when there is none.
 *
 * The seller is told the state rather than the refusal, because the refusal is not theirs to
 * act on: they cannot check their own account and the check is the platform's. This is the
 * sentence the request route returns beside the request it just wrote, and the withdrawals
 * page prints beside the destination it is going to.
 *
 * The last clause - "your request is in the queue" - is about a request the route has just
 * written, and it is true only there. A caller that is not answering a request passes
 * `queued: false` and gets the same sentence without it: the page that prints this line sits
 * above a list of the seller's requests, and with none made it would otherwise say a request
 * is in the queue one line above "Nothing yet".
 */
export const destinationVerificationWait = (
  verifiedStatus?: string | null,
  options?: { queued?: boolean },
): string | null => {
  if (clean(verifiedStatus) === "verified") return null;
  return (
    "This account has not been checked yet. The platform checks the name on the account " +
    "before it sends money, so a payout to it waits until that check is recorded." +
    (options?.queued ?? true ? " Nothing is lost: your request is in the queue." : "")
  );
};

/**
 * Why an admin cannot record that check yet, or null when they can.
 *
 * "Verified" has to mean something a person asserted, or it is a rubber stamp within a week.
 * The assertion is that the account holder's name matches the seller's own name as reviewed
 * on the verifications screen - the ID front and back, the personal photo, the signed
 * contract. With no reviewed identity there is nothing to compare the name against, so this
 * refuses instead of accepting a click that checked nothing.
 */
export const accountCheckRefusal = (input: {
  verificationStatus?: string | null;
}): string | null => {
  if (clean(input.verificationStatus) === "Approved") return null;
  return (
    "This seller's identity has not been reviewed yet, so there is nothing to check the " +
    "account name against. Review their documents first, then record the check."
  );
};

/** How recent a re-authentication has to be before a destination may be added or changed. */
export const REAUTH_WINDOW_MINUTES = 15;

/**
 * Whether the caller re-authenticated recently enough to change a destination.
 *
 * The step this rule needs exists, and this comment used to say it did not. The seller
 * confirms the password at POST /re-auth-seller (reAuthSeller in
 * apps/auth-service/src/controllers/auth/password.ts: it compares against the stored hash
 * and writes the marker), the marker lives in Redis per session for fifteen minutes
 * (packages/libs/auth/recent-reauth.ts), requireRecentReauth
 * (packages/middleware/requireRecentReauth.ts) reads it on every money route, and
 * seller-ui answers its 403 with one password prompt and replays the request. So a caller
 * with no marker is refused because the seller has not confirmed - not because there is no
 * way to.
 */
/** The destination routes' words for the refusal: this action decides where the money goes. */
export const REAUTH_REFUSAL = "Confirm your password before changing where your money is sent.";

/**
 * The sentence a route refuses in.
 *
 * `sentence` exists for the one route the guard also protects that does not change where money
 * is sent: the delivery step is what starts a shop's payout, so it asks for the password too,
 * and a seller marking a parcel delivered must not be told they are changing a payout address
 * they are not touching. Every other caller passes nothing and gets the sentence above.
 */
export const reauthRefusal = (input: {
  lastAuthAt?: Date | string | null;
  now?: Date;
  sentence?: string;
}): string | null => {
  const sentence = input.sentence ?? REAUTH_REFUSAL;
  if (!input.lastAuthAt) return sentence;
  const at = input.lastAuthAt instanceof Date ? input.lastAuthAt : new Date(input.lastAuthAt);
  if (Number.isNaN(at.getTime())) return sentence;
  const now = input.now ?? new Date();
  const minutes = (now.getTime() - at.getTime()) / (60 * 1000);
  if (minutes <= REAUTH_WINDOW_MINUTES) return null;
  return sentence;
};

/** The audit actions a destination write can record. Append-only, one row per action. */
export const DESTINATION_AUDIT_ACTIONS = [
  "added",
  "edited",
  "archived",
  "reauth",
  "payout_refused",
  // An admin recorded that the name on the account matches the seller's reviewed identity.
  // The row is the record of who asserted it and when, which is the whole point of asking.
  "verified",
] as const;
export type DestinationAuditAction = (typeof DESTINATION_AUDIT_ACTIONS)[number];

/**
 * What an audit row says about a destination change.
 *
 * It records what changed by name, and the identifiers only as their masked form: an audit
 * trail that holds plaintext wallet numbers would be the leak it exists to detect.
 */
export const destinationAuditEntry = (input: {
  action: DestinationAuditAction;
  shopId: string;
  sellerId: string;
  actorId: string;
  actorRole: "seller" | "admin" | "system";
  methodId?: string | null;
  type?: string | null;
  changedFields?: string[];
  beforeMasked?: string | null;
  afterMasked?: string | null;
  at?: Date;
}) => ({
  action: input.action,
  shopId: input.shopId,
  sellerId: input.sellerId,
  actorId: input.actorId,
  actorRole: input.actorRole,
  methodId: input.methodId ?? null,
  type: input.type ?? null,
  changedFields: [...(input.changedFields ?? [])].sort(),
  beforeMasked: input.beforeMasked ?? null,
  afterMasked: input.afterMasked ?? null,
  at: input.at ?? new Date(),
});

/** Re-exported so a caller holding a Paymob issuer does not import two modules. */
export type { PayoutIssuer };
export { isPayoutIssuer };
