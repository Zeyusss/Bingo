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
import { rowAmountMinor } from "./seller-ledger";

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

import { RETIRED_DESTINATION_SENTENCE } from "./seller-payout-retired";
import { formatEgp } from "./currency";
import type { DestinationType } from "./seller-payout-destinations";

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

/**
 * The window each destination type publishes, keyed by the type a request stores.
 *
 * One table, and the only thing that answers "what does this channel promise". Every type the
 * marketplace knows is a key: the seven Paymob channels carry the promises stated above, and
 * the rest are `null` because we have no account on them and no published window to offer, so
 * a window invented here would be a delivery promise to a seller that nothing in this system
 * can keep. `null` rather than absent, so the table covers every type and a type added to one
 * side and not the other is a failing test rather than a silent fallback.
 */
export const SETTLEMENT_WINDOW_BY_TYPE: Readonly<
  Record<DestinationType, SettlementPromise | null>
> = Object.freeze({
  vodafone: settlementForIssuer("vodafone"),
  etisalat: settlementForIssuer("etisalat"),
  orange: settlementForIssuer("orange"),
  bank_wallet: settlementForIssuer("bank_wallet"),
  bank_card: settlementForIssuer("bank_card"),
  instant_bank: settlementForIssuer("instant_bank"),
  post: settlementForIssuer("post"),
  // The rails below publish a window, so the table carries the rail's own number and the source
  // sits beside it in SETTLEMENT_WINDOW_SOURCE_BY_TYPE. A window without its source is a guess
  // wearing a number.
  paypal: { kind: "instant", label: "Arrives in your PayPal balance the day we approve it" },
  payoneer: { kind: "working_days", days: 3, label: "Arrives within 3 business days" },
  wise: {
    kind: "working_days",
    days: 3,
    label: "Arrives within 1 business day; a currency conversion can add up to 2 working days",
  },
  western_union: null,
  // "Many transfers to bank accounts and mobile wallets are completed within just a few hours" is
  // the whole of what the cited page says. The "up to 3 business days" tail it used to carry is
  // not on that page - it is the neighbouring rail's sentence - so it is gone rather than sourced
  // from somewhere convenient.
  moneygram: { kind: "hours", label: "Usually within a few hours" },
  swift_wire: { kind: "working_days", days: 5, label: "Arrives within 1 to 5 business days" },
  // The two that publish no window carry a stated reason in SETTLEMENT_WINDOW_REASON_BY_TYPE: a
  // person moves a manual transfer when they move it, and Stripe is not offered here at all.
  stripe_connect: null,
  manual_bank_transfer: null,
});

/**
 * Why a type publishes no window, for every type that publishes none.
 *
 * A `null` in the window table used to be an absence, and three different situations read the same
 * through it: a channel we have no account on, a channel we do not offer, and a channel a person
 * moves by hand. A seller could not tell "not set up yet" from "never". The reason is stated here so
 * the sentence a seller reads says which one it is.
 */
export const SETTLEMENT_WINDOW_REASON_BY_TYPE: Readonly<Record<DestinationType, string | null>> =
  Object.freeze({
    vodafone: null,
    etisalat: null,
    orange: null,
    bank_wallet: null,
    bank_card: null,
    instant_bank: null,
    post: null,
    paypal: null,
    payoneer: null,
    wise: null,
    western_union:
      "Western Union pays out as cash at an agent counter, and the receiving country comes from the corridor at send time. A counter pickup is timed in minutes on the rail's own page, but the sending leg's time for our corridors is not published, so no window is promised for it.",
    moneygram: null,
    swift_wire: null,
    stripe_connect: RETIRED_DESTINATION_SENTENCE,
    manual_bank_transfer:
      "A person sends this transfer by hand and records the reference, so no window is promised for it.",
  });

/**
 * Where each published window comes from, one entry per rail that publishes one.
 *
 * The number is the rail's own published window and the source sits beside the value, so a reader
 * can check it rather than trust it. A type that publishes no window has no entry here, and says why
 * in SETTLEMENT_WINDOW_REASON_BY_TYPE instead.
 */
export const SETTLEMENT_WINDOW_SOURCE_BY_TYPE: Readonly<Partial<Record<DestinationType, string>>> =
  Object.freeze({
    paypal:
      "PayPal Payouts: recipients that already have a PayPal or Venmo account get their payment instantly - developer.paypal.com/payouts/payment-processing",
    payoneer:
      "Payoneer: local bank transfers and wire transfers can take up to 3 business days - payoneer.custhelp.com/app/answers/detail/a_id/33930",
    wise:
      "Wise: it usually arrives the same working day, bank transfers take up to 1 working day, and a conversion can take up to 2 working days - wise.com/help/articles/2932148/guide-to-gbp-transfers",
    moneygram:
      "MoneyGram: many transfers to bank accounts and mobile wallets complete within a few hours - moneygram.com/us/en/help-center/faq/send-receive/track-transaction/when-will-my-receivers-money-be-available-in-their-bank-account-or-mobile",
    swift_wire:
      "Stripe: international wire transfers typically take one to five business days, which is the SWIFT network's range rather than a Stripe payout promise - stripe.com/resources/more/how-long-does-international-payments-take-what-to-know-about-international-wire-transfers",
  });

/** The reason this type publishes no window, or null when it publishes one. */
export const settlementWindowReasonForType = (type: string | null | undefined): string | null => {
  const key = String(type ?? "").trim();
  if (!Object.prototype.hasOwnProperty.call(SETTLEMENT_WINDOW_REASON_BY_TYPE, key)) return null;
  return SETTLEMENT_WINDOW_REASON_BY_TYPE[key as DestinationType] ?? null;
};

/** The window this destination type publishes, or null when it publishes none. */
export const settlementWindowForType = (
  type: string | null | undefined,
  table: Readonly<Record<string, SettlementPromise | null>> = SETTLEMENT_WINDOW_BY_TYPE,
): SettlementPromise | null => {
  const key = String(type ?? "").trim();
  if (!Object.prototype.hasOwnProperty.call(table, key)) return null;
  return table[key] ?? null;
};

/**
 * The answer an approval carries when the transfer has not been scheduled.
 *
 * A hand transfer is not a scheduled payment: an admin moves the money when they move it, so
 * "when the money will be final" has an honest answer that is not a duration. It is stored on
 * the request and printed to the seller verbatim, exactly like the channel windows above, so
 * it lives beside them rather than in the screen that offers it.
 */
export const SETTLEMENT_NOT_SCHEDULED =
  "Not scheduled yet: you will be told when the transfer is sent.";

/**
 * The answers an approval may carry for one destination, in the order the select shows them.
 *
 * The unscheduled answer first, then the window the destination's own channel publishes, read
 * from `settlementForIssuer` for the issuer the request names. The list is per destination on
 * purpose: offering every channel's window let an admin promise "Arrives immediately" on a post
 * destination - the same false promise the preselection made, arriving through the dropdown
 * instead. A window the rail does not publish for this destination is not an answer anybody can
 * keep. Nothing here is a default either: the screen starts with no choice, because the
 * strongest claim in a list is otherwise the one an admin already has selected before they have
 * read it.
 *
 * A destination type with no published window gets the unscheduled answer alone, rather than a
 * guess at which channel it might behave like.
 *
 * The window table decides, not the payout-issuer list. Those answer two different questions:
 * whether a request can be paid at all is `isPayoutIssuer`'s, and what window the channel
 * publishes is this table's. Asking the first to answer the second meant that the day a global
 * rail went live its first approved request could only be recorded as "not scheduled yet",
 * because the rail is not a Paymob issuer - the admin could not record what was true and the
 * seller read less than the truth. Keyed this way, a channel with a window offers it and a
 * channel without one offers the honest fallback, whether or not it is live.
 */
export const settlementChoicesFor = (
  type: string | null | undefined,
  table: Readonly<Record<string, SettlementPromise | null>> = SETTLEMENT_WINDOW_BY_TYPE,
): readonly string[] => {
  const window = settlementWindowForType(type, table);
  return window ? [SETTLEMENT_NOT_SCHEDULED, window.label] : [SETTLEMENT_NOT_SCHEDULED];
};

/**
 * The sentence that introduces the list, for the destination being decided.
 *
 * Composed from the same list the select renders, so the screen cannot describe a choice it is
 * not offering: telling an admin to "pick the channel's own time" on a destination whose channel
 * publishes no window sends them looking for an option that is not there, which is a worse
 * failure than the false promise this list replaced - it looks like a bug rather than a claim.
 */
export const settlementChoicePrompt = (issuer: string | null | undefined): string =>
  settlementChoicesFor(issuer).length > 1
    ? "Nothing is chosen for you: pick the channel's own time, or that nothing is scheduled yet."
    : "This destination's channel publishes no window, so there is nothing else to pick: the only answer is that nothing is scheduled yet.";

/**
 * What the sentence under the select says the seller will read, again for this destination.
 *
 * The same rule: where the channel has a window, the admin is told whose clock it is and that it
 * is not a delivery date; where it has none, the only thing the notice can carry is that nothing
 * is scheduled yet.
 */
export const settlementChoiceHelper = (issuer: string | null | undefined): string =>
  settlementChoicesFor(issuer).length > 1
    ? "The seller reads this sentence on their own row. The channel's own time counts from when the transfer is sent, so it is not a delivery date - and if nothing is scheduled yet, say that instead of inventing a time."
    : "The seller reads this sentence on their own row. It says the transfer has not been scheduled yet, and that they will be told when it is sent.";

/** The smallest payout each channel accepts, in minor units. */export const MINIMUM_MINOR_BY_ISSUER: Record<PayoutIssuer, number> = {
  vodafone: 1 * EGP,
  etisalat: 1 * EGP,
  orange: 1 * EGP,
  bank_wallet: 1 * EGP,
  bank_card: 5 * EGP,
  instant_bank: 112 * EGP,
  post: 5 * EGP,
};

/**
 * The wallet caps, per shop: a shop that has taken 60,000 EGP today cannot take another payout
 * today, and the rail refuses it when it does. So the day and month figures are checked against a
 * sum over that shop's payouts to the same identifier - the shop and the destination together, which
 * is why the request row keeps both.
 *
 * Per shop and not per recipient number: two shops paying out to one bank account are two sellers
 * with two balances and two records, and a cap one consumes for the other is a limit on the
 * marketplace wearing a seller's name. Zeyad's decision of 1 January.
 */
export const WALLET_CAP_MINOR = {
  perTransaction: 60_000 * EGP,
  perDay: 60_000 * EGP,
  perMonth: 200_000 * EGP,
} as const;

export type WithdrawalAmountInput = {
  issuer?: string | null;
  amountMinor: number;
  /** Every payout already sent to this recipient today, in minor units. */
  sentTodayMinor?: number;
  /** Every payout already sent to this recipient this calendar month, in minor units. */
  sentThisMonthMinor?: number;
  /** The currency the amount is stated in. EGP unless the request says otherwise. */
  currency?: string | null;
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
  // The minimums and the wallet caps below are EGP figures, so an amount in another
  // currency cannot be checked against them. Refused rather than converted: a conversion
  // is a rate nobody here can quote, and a guessed one would misstate the amount.
  const currency = String(input.currency ?? "EGP").trim().toUpperCase();
  if (currency !== "EGP") {
    return `The smallest payout and the wallet caps on this channel are stated in EGP, so a ${currency} withdrawal cannot be checked against them yet.`;
  }

  const amount = Math.round(Number(input.amountMinor ?? 0));
  if (!Number.isFinite(amount) || amount <= 0) return "Enter an amount greater than zero.";

  const minimum = MINIMUM_MINOR_BY_ISSUER[input.issuer];
  if (minimum !== undefined && amount < minimum) {
    return `The smallest payout on this channel is ${formatEgp(minimum / 100)}.`;
  }

  if (!isWalletIssuer(input.issuer)) return null;

  if (amount > WALLET_CAP_MINOR.perTransaction) {
    return `A wallet payout is capped at ${formatEgp(WALLET_CAP_MINOR.perTransaction / 100)}.`;
  }
  const today = Math.max(0, Math.round(Number(input.sentTodayMinor ?? 0)));
  if (today + amount > WALLET_CAP_MINOR.perDay) {
    const left = Math.max(0, WALLET_CAP_MINOR.perDay - today);
    return `This wallet has ${formatEgp(today / 100)} committed today and can take ${formatEgp(left / 100)} more before the daily cap of ${formatEgp(WALLET_CAP_MINOR.perDay / 100)}.`;
  }
  const month = Math.max(0, Math.round(Number(input.sentThisMonthMinor ?? 0)));
  if (month + amount > WALLET_CAP_MINOR.perMonth) {
    const left = Math.max(0, WALLET_CAP_MINOR.perMonth - month);
    return `This wallet has ${formatEgp(month / 100)} committed this month and can take ${formatEgp(left / 100)} more before the monthly cap of ${formatEgp(WALLET_CAP_MINOR.perMonth / 100)}.`;
  }
  return null;
};

/** The statuses a request can be in. `approved` is money on its way, not money settled. */
export const WITHDRAWAL_STATUSES = [
  "pending",
  "approved",
  "declined",
  "cancelled",
  "paid",
  "failed",
] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

/**
 * The statuses that count against a recipient's daily and monthly caps.
 *
 * Pending as well as approved, because a pending request is money this recipient will be
 * sent unless it is declined, and the cap is what the rail will refuse at send time. With
 * only approved rows counted, three pending 60,000 requests to one wallet all passed the
 * check and the rail refused the second one at send time - the refusal this check exists to
 * make before the seller asks. A declined or cancelled request stops counting by its own
 * status, so the headroom comes back without a second write.
 */
/**
 * Which statuses count, keyed by the enum rather than listed beside it.
 *
 * The list below is built from this record, so a status added to WITHDRAWAL_STATUSES fails to
 * compile here until someone says whether it counts - the same shape WITHDRAWAL_WAIT uses, and for
 * the same reason: a status nobody classified is a row that silently stops counting toward a cap,
 * and the cap then lets a seller ask for money the rail will refuse at send.
 *
 * `paid` is false here on purpose and is true on the rail's clock, which is a different set with a
 * different reason (apps/order-service/src/utils/withdrawal-caps.ts). A paid payout has already
 * left the ledger, so counting it here would subtract the same money twice from the available
 * balance.
 */
export const CAP_COUNTS: Record<WithdrawalStatus, boolean> = {
  pending: true,
  approved: true,
  declined: false,
  cancelled: false,
  paid: false,
  failed: false,
};

export const COUNTED_TOWARD_CAPS: readonly WithdrawalStatus[] = WITHDRAWAL_STATUSES.filter(
  (status) => CAP_COUNTS[status],
);

/**
 * Which of the seller's two waits a status sits in.
 *
 * `pending` is a request nobody has decided. `approved` is one we decided and have not paid.
 * Those are two different promises and the seller is owed different words for each, so the
 * split is stated once, here, rather than by a caption on a screen borrowing a predicate
 * written for the caps.
 *
 * Typed as a total Record over `WithdrawalStatus`, so a status added to the list above fails
 * to compile until someone says which wait it belongs to. `closed` is not a wait at all:
 * declined, cancelled, paid and failed are answers, not something outstanding.
 */
export const WITHDRAWAL_WAIT: Record<
  WithdrawalStatus,
  "awaiting_decision" | "awaiting_payment" | "closed"
> = {
  pending: "awaiting_decision",
  approved: "awaiting_payment",
  declined: "closed",
  cancelled: "closed",
  paid: "closed",
  failed: "closed",
};

/**
 * The statement line a request makes while it is still holding the seller's money.
 *
 * The wallet's balance subtracts the live requests (`withdrawalWaitSplitOf`), and the statement under
 * it is built from `ledger_entries` - which a request does not write. So a seller who asked for their
 * money watched the available figure fall with nothing in the list accounting for it: the money was
 * in the arithmetic and invisible on the page. This is the line that closes that gap, and it is a
 * statement line rather than a ledger row on purpose:
 *
 * - the ledger is the record of money that moved, and at request time none has. Writing a row would
 *   put a debit on the books for a payout that may still be declined, and every reader that sums the
 *   ledger - the balance itself included - would then subtract the same money twice.
 * - a `paid` request already has its own row, written when the decision pays it (`withdrawal_paid`).
 *   A live request gets this line and nothing else, so the two never stand together for one payout.
 *
 * The line says the money is spoken for, not sent, which is the page's own rule for a hold: it is a
 * debit against what the seller can ask for, and the memo says which wait it is in.
 */
export const WITHDRAWAL_REQUEST_STATEMENT_TYPE = "withdrawal_requested";

export type WithdrawalStatementLine = {
  at: Date | string | null;
  type: string;
  direction: "debit";
  amountMinor: number;
  availableAt: null;
  memo: string;
  orderId: null;
  /** The request this line stands for, so a screen can link to it rather than guess. */
  requestId: string | null;
};

const REQUEST_STATEMENT_MEMO: Record<"awaiting_decision" | "awaiting_payment", string> = {
  awaiting_decision: "Requested - waiting for us to approve it",
  awaiting_payment: "Approved - waiting to be paid",
};

/**
 * One line per request that is still holding the seller's money, and none for a closed one.
 *
 * Only the two live waits make a line: a declined, cancelled, failed or paid request is not holding
 * anything, and a paid one is on the statement as its own `withdrawal_paid` row. The amount is the
 * same `rowAmountMinor` the balance subtracts, so the lines and the subtraction cannot disagree.
 */
export const withdrawalRequestStatementLines = (
  rows: ReadonlyArray<{ id?: unknown; status?: unknown; amountMinor?: unknown; requestedAt?: unknown }>,
): WithdrawalStatementLine[] => {
  const lines: WithdrawalStatementLine[] = [];
  for (const row of rows ?? []) {
    const wait = WITHDRAWAL_WAIT[String(row?.status ?? "") as WithdrawalStatus];
    if (wait !== "awaiting_decision" && wait !== "awaiting_payment") continue;
    lines.push({
      at: (row?.requestedAt as Date | string | null | undefined) ?? null,
      type: WITHDRAWAL_REQUEST_STATEMENT_TYPE,
      direction: "debit",
      amountMinor: Math.max(0, rowAmountMinor(row?.amountMinor, "withdrawalRequestStatementLines")),
      availableAt: null,
      memo: REQUEST_STATEMENT_MEMO[wait],
      orderId: null,
      requestId: row?.id === undefined || row?.id === null ? null : String(row.id),
    });
  }
  return lines;
};

export type WithdrawalWaitSplit = {
  /** Requests nobody has decided yet: waiting on us to decide. */
  awaitingDecisionMinor: number;
  /** Requests we decided and have not paid yet: waiting on us to pay. */
  awaitingPaymentMinor: number;
  /**
   * Everything the caps count, which is what the wallet subtracts from the balance and what
   * the request route refuses against. The same sum this figure has always been, so headroom
   * does not move: the split classifies the rows, it does not narrow them.
   */
  countedTowardCapsMinor: number;
};

/**
 * Split the rows a cap read returned into the two waits, without changing what they sum to.
 *
 * The caller's query has already filtered to COUNTED_TOWARD_CAPS, so every row handed in
 * counts toward the total and the status only decides which wait it is in. That is deliberate:
 * re-filtering here would be a second place that decides what counts toward the caps, and the
 * two could disagree. `excludeRequestId` is for the pay path, which adds the request it is
 * paying back to the balance and must not count it twice.
 */
export const withdrawalWaitSplitOf = (
  rows: ReadonlyArray<{ id?: unknown; status?: unknown; amountMinor?: unknown }>,
  options: { excludeRequestId?: unknown } = {},
): WithdrawalWaitSplit => {
  let awaitingDecisionMinor = 0;
  let awaitingPaymentMinor = 0;
  let countedTowardCapsMinor = 0;
  for (const row of rows ?? []) {
    if (
      options.excludeRequestId !== undefined &&
      options.excludeRequestId !== null &&
      String(row?.id ?? "") === String(options.excludeRequestId)
    ) {
      continue;
    }
    // The clamp stays, because this sum is a magnitude: it is subtracted from what a seller may
    // withdraw. The read refuses an amount that is not there, which is the case the clamp cannot
    // answer - `Math.max(0, Math.round(Number(row?.amountMinor) || 0))` turned an unreadable row
    // into a request of nothing, and a pending request counted as nothing overstates the balance
    // and understates what the rail has already been asked for.
    const amount = Math.max(0, rowAmountMinor(row?.amountMinor, "withdrawalWaitSplitOf"));
    countedTowardCapsMinor += amount;
    const wait = WITHDRAWAL_WAIT[String(row?.status ?? "") as WithdrawalStatus];
    if (wait === "awaiting_decision") awaitingDecisionMinor += amount;
    else if (wait === "awaiting_payment") awaitingPaymentMinor += amount;
  }
  return { awaitingDecisionMinor, awaitingPaymentMinor, countedTowardCapsMinor };
};

/**
 * What the admin screen prints beside "Promised to the seller at approval".
 *
 * The approve path only ever stores a label `settlementChoicesFor` would accept, and every label
 * in that list is prose ("Arrives within 3 working days"). A row can still carry something else:
 * an older build stored the choice's key, and a hand edit can store anything. Printing it raw put
 * `working_days` where a sentence belongs, on the screen an admin reads before paying a seller
 * (row 2039).
 *
 * So the value is read, not echoed. A stored label has words separated by spaces and no
 * underscores; anything else is a token, and a token is reported as unreadable rather than shown.
 * The fallback says the promise could not be read, which is a fact about this screen, and it does
 * not guess which promise the token meant.
 */
export const settlementExpectationLabel = (value: unknown): string | null => {
  const raw = String(value ?? "").trim();
  if (raw.length === 0) return null;
  const looksLikeWords = /\s/.test(raw) && !/_/.test(raw);
  return looksLikeWords ? raw : "the promise on this row was recorded in a form this screen cannot read";
};
