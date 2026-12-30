"use client";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readStateIsStale, readStateOf } from "@packages/utils/query-read-state";
import { toast } from "react-hot-toast";
import { errorToastText } from "apps/seller-ui/src/utils/error-toast";
import { reauthWasDeclined } from "apps/seller-ui/src/utils/reauth-prompt";
import { PayoutDestinationForm } from "./PayoutDestinationForm";
import { PayoutDestinationArchive } from "./PayoutDestinationArchive";
import {
  ArrowUpRight,
  Banknote,
  Clock3,
  Info,
  Lock,
  Receipt,
  Wallet,
  X,
} from "lucide-react";
import axiosInstance from "../../../../utils/axiosInstance";
import { formatEgp } from "@packages/utils/currency";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import {
  coolingRefusal,
  coolingSentence,
  destinationCapability,
  destinationVerificationWait,
} from "@packages/utils/seller-payout-destinations";
import { isRetiredDestination } from "@packages/utils/seller-payout-retired";
import { withdrawalCeiling } from "@packages/utils/seller-withdrawal-ceiling";
import {
  SETTLEMENT_WINDOW_SOURCE_BY_TYPE,
  SETTLEMENT_WINDOW_BY_TYPE,
  settlementWindowReasonForType,
} from "@packages/utils/seller-withdrawal";
import { storedDirectionOf } from "@packages/utils/withdrawal-direction";
import type { SettlementPromise } from "@packages/utils/seller-withdrawal";
import { MARKETPLACE_TIME_ZONE, civilDayIn } from "@packages/utils/day-window";
import { SELLER_WALLET_QUERY_KEY, fetchSellerWallet } from "apps/seller-ui/src/shared/utils/seller-wallet";

/**
 * The rows behind the figures. `getSellerWallet` already sends the last page of the same
 * ledger rows the balance sums - `statement`, a sibling of `wallet` in the body - and nothing
 * rendered them, so a seller could see two numbers and no way to check either one.
 *
 * The type strings mirror SELLER_ENTRY in packages/utils/seller-ledger.ts, which this app
 * cannot import (that file reaches the Prisma client). A unit spec asserts this map covers
 * every value of SELLER_ENTRY, so a new entry type fails a test instead of reaching a seller
 * as a raw snake_case word; the fallback still shows something readable rather than nothing.
 */
export type StatementRow = {
  at?: string | null;
  type?: string | null;
  direction?: string | null;
  amountMinor?: number | null;
  availableAt?: string | null;
  memo?: string | null;
  orderId?: string | null;
};

/**
 * The shop's civil day, through the reader the tree already owns.
 *
 * There were two readers on this page. `when()` formatted the request's day in the runtime's
 * zone and `dayLabelOf` read every other day off the stored string, so one screen could show
 * one request as two different days: a row stamped 2026-12-10T22:30Z is 00:30 on 11 December
 * in Cairo, and the request cell said 11 Dec while the paid row's settled line beside it said
 * 10 Dec - the day before the request was made.
 *
 * The basis is the shop's civil day, `MARKETPLACE_TIME_ZONE`, not the reader's: a money date is a
 * fact about the seller's account, so it must not change when the seller travels or when
 * support reads it from a third zone. Nothing new is declared here - `day-window.ts` already
 * states the zone and `civilDayIn` already reads a day through it, and the buyer's case page
 * already formats through `Intl` with that zone. This page was the surface that ignored both.
 *
 * Through `Intl` with the zone named, never a fixed +2: Egypt observes daylight saving again,
 * so a fixed offset is an hour wrong for half the year, and an hour is enough to move a day
 * cell across midnight. The summer fixture in withdrawals-one-day-basis.spec.tsx is what fails
 * on a fixed offset; a December-only test passes on one.
 *
 * The buyer-side twin is the case-deadline row, and it already formats through the same zone
 * (`dateWords` in the order page's case screen). Both surfaces now share one basis rather than
 * two, which is the answer this page owed.
 */
export const pageDayOf = (value?: string | null): string => {
  if (!value) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: MARKETPLACE_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(at);
};

/**
 * The civil day a stored timestamp falls on, in the market's zone.
 *
 * Not the first ten characters of the string: those are the UTC day, and a decision made at
 * 01:30 in Cairo is stored 23:30Z the day before. Slicing it answered the previous day, so a
 * request approved in the small hours was counted from the day before it was made and read
 * "it was due yesterday" on the morning it was approved - every morning between midnight and
 * two. `civilDayIn` is the reader `day-window.ts` already owns.
 */
const civilDayOf = (value?: string | null): string | null => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? civilDayIn(MARKETPLACE_TIME_ZONE, new Date(at)) : null;
};

import { isEgyptBankHoliday } from "@packages/utils/egypt-bank-holidays";

const addDays = (iso: string, days: number): string => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

/** Friday and Saturday, which is the weekend these rails keep. */
const isWeekend = (iso: string): boolean => {
  const [y, m, d] = iso.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 5 || day === 6;
};

/**
 * The day `days` working days after a day, counting from the next day.
 *
 * The promise says business days and the seller reads a date, so something has to count them,
 * and counting calendar days would print a day earlier than the rail promises on every promise
 * that crosses a weekend. Friday and Saturday are the weekend here.
 *
 * A day the banks are closed is not a working day either. The table is
 * `packages/utils/egypt-bank-holidays.ts` and it carries its own horizon and its own provenance: a
 * window that spans Eid now lands a day or two late rather than early, which is the direction a
 * promise about money has to err in. An Islamic date there is the calendar's prediction until the
 * decree, and the entry says which it is rather than presenting a guess as a fact.
 */
export const businessDaysAfter = (iso: string, days: number): string => {
  let out = iso;
  let left = Math.max(0, Math.floor(Number(days) || 0));
  while (left > 0) {
    out = addDays(out, 1);
    if (!isWeekend(out) && !isEgyptBankHoliday(out)) left -= 1;
  }
  return out;
};

/** The promise a stored sentence came from, by matching the sentence itself. */
export const promiseForLabel = (label?: string | null): SettlementPromise | null => {
  const wanted = String(label ?? "");
  if (!wanted) return null;
  for (const promise of Object.values(SETTLEMENT_WINDOW_BY_TYPE)) {
    if (promise && promise.label === wanted) return promise;
  }
  return null;
};

/**
 * The day an approval's promise falls due, from the day it was made.
 *
 * Null when the promise is one of the cut-off channels: whether Egypt Post settles tomorrow or
 * the day after depends on the hour the request was submitted, and the row carries a decision
 * time rather than that hour. A date invented there would be a promise the channel did not
 * make, so the sentence is printed anchored to the day it was given instead.
 */
export const promiseDueDay = (
  promise: SettlementPromise | null,
  promisedAt?: string | null,
): string | null => {
  const start = civilDayOf(promisedAt);
  if (!start || !promise) return null;
  switch (promise.kind) {
    case "working_days":
      return businessDaysAfter(start, promise.days ?? 0);
    case "instant":
      return start;
    case "hours":
      // A few hours from an evening approval lands the next morning, so the day it can still
      // arrive on is the next one. Not the same day: that would call a payout overdue at
      // midnight on a promise that had hours left to run.
      return addDays(start, 1);
    default:
      return null;
  }
};

/**
 * What an approved request tells the seller about when the money lands.
 *
 * It used to print the admin's sentence alone - "Arrives within 3 business days" - which is a
 * duration with no start, so a row approved a week ago read exactly as it did the hour it was
 * approved and never admitted the window had passed. The day it is due fixes that; past the
 * day, the line says what is true rather than letting a promise quietly turn into a reproach.
 *
 * `today` is the Cairo civil day, passed in so the case can pin the reading without waiting for
 * a clock. The comparison is between civil days, so a device whose clock is minutes off does not
 * flip a row.
 */
export const promiseLine = (
  row: {
    settlementExpectation?: string | null;
    decidedAt?: string | null;
    methodType?: string | null;
  },
  today: string,
): { text: string; overdue: boolean } | null => {
  const label = String(row.settlementExpectation ?? "");
  if (!label) return null;
  const due = promiseDueDay(promiseForLabel(label), row.decidedAt);
  if (!due) {
    const promisedOn = civilDayOf(row.decidedAt);
    // "Not scheduled yet" is the one state where nothing is promised, and on its own it says
    // nothing about why: a seller cannot tell a transfer a person sends by hand from a rail
    // nobody has set up. The module that owns the rails already states the reason for every
    // rail that publishes no window, and until now only the destination picker read it. It
    // follows the clause rather than replacing it, because "you will be told when the transfer
    // is sent" is the commitment and the reason is the why. A rail with a window, or a
    // cut-off rail with none to explain, has no reason and its line is unchanged.
    // Not on a retired rail. SETTLEMENT_WINDOW_REASON_BY_TYPE holds two kinds of answer:
    // for a hand transfer and western union it says why that rail publishes no window,
    // which is true of any row; for stripe_connect it is the retired-destination
    // sentence, which answers "why can this destination not be used any more". The
    // picker asks that second question and is right to. A row does not: it is an
    // approved request that was sent to that rail, so printing "this account can't
    // receive your money" and "choose another destination to get paid" over it
    // contradicts the row's own state on a money surface. A retired row keeps the line
    // it has today.
    const reason = isRetiredDestination(row.methodType) ? null : settlementWindowReasonForType(row.methodType);
    const said = reason ? `${label} ${reason}` : label;
    return {
      text: promisedOn ? `Promised ${pageDayOf(promisedOn)} \u00b7 ${said}` : said,
      overdue: false,
    };
  }
  const dueLabel = pageDayOf(due);
  if (today > due) {
    // The approval day leads, because it is the fact the seller quotes to support: the
    // deadline on its own is the app's arithmetic, and the day it was given is theirs. No
    // "Promised" in this state - a promise in the past tense is still a promise, and the
    // point of the line is that this one is late.
    const approvedOn = civilDayOf(row.decidedAt);
    const approvedLabel = approvedOn ? `Approved ${pageDayOf(approvedOn)}. ` : "";
    return {
      text: `${approvedLabel}It was due by ${dueLabel} and it has not arrived. It stays approved and the amount stays set aside.`,
      overdue: true,
    };
  }
  return { text: `Arrives by ${dueLabel}`, overdue: false };
};

export const statementLabelOf = (type?: string | null): string => {
  switch (String(type ?? "")) {
    case "sale_earning":
      return "Order earned";
    case "sale_reversal":
      return "Refund taken back";
    case "chargeback_loss":
      return "Chargeback";
    case "chargeback_won":
      return "Chargeback won";
    case "withdrawal_paid":
      return "Paid out to you";
    default: {
      const raw = String(type ?? "").trim();
      return raw ? raw.replace(/_/g, " ") : "Movement";
    }
  }
};

/**
 * Which of the two movements this row records - or neither.
 *
 * The column has no closed set of values in the schema, and the writer refuses anything but
 * "credit" and "debit" (`ledgerDirectionOf`, packages/utils/seller-ledger.ts:119, called at
 * seller-ledger-write.ts:110), so a value this screen does not recognise is a row that did not
 * come from that writer. The screen then says it does not know instead of picking: the old test
 * treated everything that was not exactly "debit" as a credit, so a row reading "Debit" or
 * "transfer" was signed with a plus and painted in the credit green - a claim about the money,
 * made by a value nobody checked.
 *
 * Exact match, and no trimming: the writer's refusal is exact too, so a padded " debit " is not
 * a debit this screen should vouch for either.
 */
export type StatementDirection = "credit" | "debit" | "unknown";

export const statementDirectionOf = (value?: string | null): StatementDirection =>
  storedDirectionOf(value) ?? "unknown";

/** The sign each direction takes. An unknown one takes none: it is not a claim either way. */
const STATEMENT_SIGN: Record<StatementDirection, string> = {
  credit: "+",
  debit: "-",
  unknown: "",
};

/**
 * The ink each direction wears. An unknown row is muted rather than wearing either ink, because
 * a colour that reads as a credit while the sign says nothing is the same claim in a second
 * channel - and the seller reads the colour before the sign.
 */
const STATEMENT_TONE: Record<StatementDirection, string> = {
  credit: "text-emerald-700",
  debit: "text-gray-900",
  unknown: "text-gray-500",
};

/** Signed the way the balance moved: a credit adds, a debit takes, an unknown adds nothing. */
export const statementAmountOf = (row: StatementRow, currency: string): string => {
  const minor = Math.abs(Math.round(Number(row.amountMinor ?? 0)));
  return `${STATEMENT_SIGN[statementDirectionOf(row.direction)]}${formatEgp((minor) / 100)}`;
};

/** The class the amount wears, read from the same three-way test as the sign. */
export const statementToneOf = (row: StatementRow): string =>
  STATEMENT_TONE[statementDirectionOf(row.direction)];

/**
 * Whether this saved destination sits on a rail the marketplace has retired.
 *
 * `unsupported`, which is the value the create route and the request route both refuse on. A
 * rail we have no account on yet is a different state: saving it is allowed and the address is
 * kept for the day it opens, so it keeps its option here.
 *
 * A retired row is not deleted from the screen - it is still the record of where the seller
 * asked to be paid - but it loses the option, because a choice the screen offers and the server
 * refuses is discovered only after an amount has been typed.
 */
export const isUnsupportedDestination = (row: { capability?: Destination["capability"] }): boolean =>
  row?.capability?.state === "unsupported";

/**
 * The sentence a seller reads about when this destination's money lands.
 *
 * Two shapes arrive on the row: a published window, or the reason there is none - a rail we
 * have no account on, one a person moves by hand, or one we no longer offer. Both are sentences
 * a seller can act on, so both are printed; what must never happen is the second one being read
 * as a settings gap, which is why the endpoint composes it rather than the screen.
 */
export const settlementSentenceOf = (
  settlement?: Destination["settlement"],
): string | null => {
  if (!settlement) return null;
  const label = settlement.known === true ? settlement.promise?.label : settlement.label;
  const sentence = String(label ?? "").trim();
  return sentence.length > 0 ? sentence : null;
};

/**
 * Where a published window comes from.
 *
 * The endpoint sends the window and not its citation, and the contract is not this screen's to
 * widen. The citation is a property of the rail rather than of this seller, so it is read from
 * the table the window itself comes from, by type. A rail with no published window has no entry
 * here, and one is not invented for it: the sentence beside it already says why there is none.
 */
export const settlementSourceOf = (type?: string | null): string | null => {
  const key = String(type ?? "").trim();
  const source = (SETTLEMENT_WINDOW_SOURCE_BY_TYPE as Record<string, string | undefined>)[key];
  return source ?? null;
};

/**
 * Whether this destination cannot be paid today, though it may be paid later.
 *
 * A rail we have no account on yet is not a retired one: the seller's address is kept for the
 * day it opens, and the endpoint says what is missing. So it stays in the list and keeps its
 * option - what it must not do is look ready. The request route refuses it exactly like a
 * retired rail, and the seller who is not told that here is told it as a 409 after typing an
 * amount, which is the same dead end by a slower road.
 */
/**
 * The rail's seller-facing name, from the one table that defines it.
 *
 * The row stores an enum - "vodafone", "bank_account" - and the select printed it with its
 * underscores swapped, so one screen showed a seller two names for one rail: the picker said
 * "Vodafone Cash" and the list said "vodafone". The name is a fact about the rail, not about
 * the row, and destinationCapability is where the tree keeps it.
 *
 * An unknown type still gets something readable rather than an empty option, because a row
 * written by a newer build is better shown plainly than hidden.
 */
export const destinationNameOf = (type?: string | null): string => {
  const capability = type ? destinationCapability(type) : null;
  if (capability) return capability.name;
  return type ? type.replace(/_/g, " ") : "Destination";
};

/**
 * What a destination's name is allowed to occupy, in the page's own font at 14px.
 *
 * The name is the seller's own words and nothing bounds it: the form has no `maxLength`,
 * `destinationRefusal` only refuses an empty one ("Give this destination a name you will
 * recognise."), and the column is a Mongo string with no length. The picker is a native select,
 * which cannot wrap, and a native select clips the END of a line - which is the mask, the part that
 * confirms which account this is. A 57-character name measured 492px of text in a 300px box, 192
 * over, clipped mid-word with the mask gone entirely.
 *
 * A character cap was the first version of this and it was the wrong instrument: 22 characters
 * only holds for average letters, and twenty-two capital Ws are about 13px each. Widths, then:
 * the mask 84, which never gives way; a character 8.5, wider than an average letter because a name
 * of capitals or digits is the case an average breaks on; and eight pixels held back. The account
 * name is reserved only when the comparison below found a twin, because only then is there a suffix
 * to reserve.
 *
 * The box is the one number here that is measured rather than assumed, and it has to be: 270 is the
 * select at 360, and the column is 878 at 1280, so a budget of 270 applied at every width cut the
 * name to twenty characters in a box with six hundred pixels free. A corrected constant would be
 * the same defect one width over, so the width comes from the element (`useBoxWidth` below) and
 * 270 is only what a prerendered first frame has before there is a box to read.
 */
const PICKER_BOX_INITIAL_PX = 270;
const PICKER_MASK_PX = 84;
const PICKER_GLYPH_PX = 8.5;
const PICKER_SLACK_PX = 8;
// Fewer characters than this is not a name: below it the name is dropped and the row reads as its
// mask and the account name, which is what is doing the distinguishing anyway. A four-character
// stub beside a full account name is noise that reads like a name.
const PICKER_NAME_MIN = 6;

const pickerNameRoom = (boxPx: number, reservedPx: number): number =>
  Math.floor((boxPx - PICKER_MASK_PX - reservedPx - PICKER_SLACK_PX) / PICKER_GLYPH_PX);

/**
 * The rendered width of an element, and the reason the budget is measured rather than assumed.
 *
 * `initial` is what the first frame uses. Next prerenders this page, so the first HTML is built with
 * no layout and no box to measure: the constant is the value that frame is drawn with, and the
 * measurement replaces it on mount. That is one extra render, and the option text can change width
 * once on the first frame - the alternative is a first frame with no budget at all.
 *
 * A box that reports 0 (jsdom, a hidden panel, a display:none ancestor) keeps `initial` rather than
 * fitting the name to a negative room, and the observer follows the window and the column rather
 * than reading once: the column stops growing at 1024, and a read on mount alone would keep the
 * width the page happened to open at.
 */
const useBoxWidth = (ref: React.RefObject<HTMLElement | null>, initial: number): number => {
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => {
      const measured = element.getBoundingClientRect().width;
      setWidth(measured > 0 ? measured : initial);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, initial]);
  return width;
};

const fitNameToRoom = (name: string, room: number): string =>
  name.length <= room ? name : `${name.slice(0, Math.max(1, room - 1)).trimEnd()}\u2026`;

/**
 * The mask to print beside a request's rail, with the rail's own name taken off the front of it.
 *
 * A withdrawal freezes `methodMasked` when it is requested, and some of those frozen strings carry
 * the type word themselves - "vodafone •••• 5678" beside a name that reads "Vodafone Cash", so the
 * table named the same rail twice in one line. The stored string stays as it is: it is the only
 * truth left for a rail the product has retired (#1466), and the screen is the thing that should
 * stop repeating itself.
 *
 * The prefix is the RAW TYPE TOKEN, not the display name - a test against "Vodafone Cash" would
 * never match a mask that says "vodafone". A separator has to follow the token, so a mask that
 * merely starts with the same letters ("vodafoneish •••• 1") is left alone, and the match is
 * case-insensitive because the frozen vocabulary and the enum never agreed on case.
 *
 * A mask that does not begin with the token is returned exactly as stored. That is the trap the row
 * named: a mask frozen from an older vocabulary may lead with a word the current enum no longer
 * uses, and stripping a word off it would be editing the record rather than the screen.
 */
export const requestMaskWithoutRail = (
  methodType: string | null | undefined,
  mask: string | null | undefined,
): string => {
  const stored = String(mask ?? "").trim();
  const type = String(methodType ?? "").trim();
  if (!stored || !type) return stored;
  const lowered = stored.toLowerCase();
  const token = type.toLowerCase();
  // Two spellings of one rail's name, and only two: the type itself, and its FIRST underscore-separated
  // segment - `stripe` for `stripe_connect`, `vodafone` for `vodafone_cash`. The first segment is the
  // boundary because it is the name and the rest is the qualifier: with any segment, a mask beginning
  // "cash 1234" on `vodafone_cash` would lose its word, and "cash" is half a name rather than one.
  const names = [token, token.split("_")[0]].filter(Boolean);
  const matched = names.find((candidate) => {
    if (!lowered.startsWith(candidate)) return false;
    // A separator has to follow, so a mask that merely shares the letters ("stripey ...") is left alone.
    return /[\s.\u00b7\u2022\-:]/.test(stored.charAt(candidate.length));
  });
  if (!matched) return stored;
  // Strip the name and the separator after it - but never the bullet, which is the mask itself:
  // "vodafone" followed by bullets loses the word and keeps every dot.
  return stored.slice(matched.length).replace(/^[\s.\u00b7\-:]+/, "");
};

export const cannotBePaidYet = (row: { capability?: Destination["capability"] }): boolean =>
  row?.capability?.payable === false;

/**
 * Whether this page would refuse a payout to the destination today, by any of the three reasons it
 * prints a sentence for.
 *
 * `cannotBePaidYet` reads the rail alone, which is one of the three: a destination inside its
 * 24-hour cooling window keeps `payable: true` and is refused by the request route, and an account
 * whose name check is not recorded is refused too. A count of the rail alone said "1 of 3 cannot be
 * paid yet" over a list where two could not, and stayed silent on a list whose only blocked rows
 * were cooling or unchecked - which is a list mixed in exactly the way a seller cares about.
 *
 * The verification arm is gated on a live rail for the page's own reason: a rail we hold no
 * account on is not holding the money for a name check, and its capability reason is the sentence
 * that belongs there.
 */
export const cannotBePaidNow = (
  row: { capability?: Destination["capability"]; payableAfter?: string | null; verifiedStatus?: string | null },
  now: Date = new Date(),
): boolean => {
  if (cannotBePaidYet(row)) return true;
  if (coolingRefusal({ payableAfter: row?.payableAfter ?? null, now }) !== null) return true;
  const railIsLive = (row?.capability?.state ?? "live") === "live";
  return railIsLive && destinationVerificationWait(row?.verifiedStatus ?? null) !== null;
};

/** The second line under a movement: what it was, or when the money lands. */
export const statementNoteOf = (
  row: StatementRow,
  now: number = Date.now(),
): string | null => {
  const memo = String(row.memo ?? "").trim();
  if (memo) return memo;
  const lands = String(row.availableAt ?? "");
  const when = Date.parse(lands);
  if (Number.isFinite(when) && when > now) return `Available from ${pageDayOf(lands)}`;
  return null;
};

type Destination = {
  id: string;
  type?: string;
  masked?: string;
  identifierMasked?: string;
  payableAfter?: string | null;
  // What this recipient has already taken today and this month, counted by the endpoint over
  // every payout to the number rather than over this shop's own rows. The wallet caps are the
  // number's, so the screen cannot add these up itself: it would offer an amount the request
  // route refuses because another shop paid the same wallet this morning.
  // What is left of the wallet caps for this recipient, as the destinations list sends it.
  // The committed sums are cross-shop and stay on the server; the page needs the room that is
  // left to state a ceiling it can keep. Null on a rail that has no caps.
  remainingTodayMinor?: number | null;
  remainingThisMonthMinor?: number | null;
  // The name on the account and whether the platform has checked it. A payout to an
  // unchecked account waits, and the seller is told that here rather than discovering it when
  // a request sits undecided.
  holderName?: string | null;
  // The name the seller gave this destination when they saved it ("Name this destination",
  // PayoutDestinationForm.tsx), or null when they left it blank. The endpoint has sent it beside
  // every row all along - destinationSummaryOf, packages/utils/seller-payout-destinations.ts -
  // and nothing on this screen read it, so a seller who had named two destinations still saw two
  // rails with the same mask and no way to tell which was which.
  label?: string | null;
  verifiedStatus?: string | null;
  // What this rail can do in this deployment: `state` is live, needs_account or unsupported,
  // and `reason` is the sentence a seller reads when it is not live. The screen needs the
  // state and not only the row, because a rail the marketplace has retired keeps its row -
  // the destination is still where the seller asked to be paid - and loses the offer.
  capability?: {
    state?: string | null;
    payable?: boolean | null;
    reason?: string | null;
  } | null;
  // When the money is final on this rail, or the sentence that says why it publishes no
  // window. The endpoint has sent it beside every row all along; nothing read it, so the
  // choice of where the money goes was made without either answer.
  settlement?: {
    known?: boolean | null;
    promise?: { label?: string | null } | null;
    label?: string | null;
  } | null;
};

type Withdrawal = {
  id: string;
  amountMinor: number;
  currency?: string;
  status: string;
  methodMasked?: string;
  requestedAt?: string;
  decisionNote?: string | null;
  // When the request was decided. The approval's promise is a duration counted from this day,
  // so without it the screen could only print the duration. The endpoint has always sent it.
  decidedAt?: string | null;
  // The rail the request was made against, as the list has always sent it. The promise line
  // reads the reason a rail publishes no window from it.
  methodType?: string | null;
  payRefusedAt?: string | null;
  settlementExpectation?: string | null;
  payoutReference?: string | null;
  settledAt?: string | null;
  // What the rail actually paid. The pay path debits only this figure, so a payout that
  // arrived short leaves the difference in the wallet - and the row used to print the
  // amount that was asked for, on the same screen as the ledger line that says otherwise.
  settledMinor?: number | null;
};

// Exported for the specs: a case that pins what a chip says should name this table rather than
// retype its classes, or the two drift apart the next time a treatment changes.
export const STATUS: Record<string, { label: string; className: string }> = {
  pending: { label: "Waiting", className: "bg-amber-50 text-amber-700 ring-amber-200" },
  approved: { label: "Approved", className: "bg-blue-50 text-blue-700 ring-blue-200" },
  paid: { label: "Paid", className: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  declined: { label: "Declined", className: "bg-rose-50 text-rose-700 ring-rose-200" },
  cancelled: { label: "Cancelled", className: "bg-gray-100 text-gray-600 ring-gray-200" },
  // Not "Declined": this one was approved and the bank sent it back. The note beside it says
  // so. The row does not say where the money is: a failed request only stops holding back the
  // balance, so whether available came back whole depends on what moved since, and a row that
  // stays on the page keeps its text long after the figure above it has changed.
  failed: { label: "Payout failed", className: "bg-orange-50 text-orange-700 ring-orange-200" },
};

/**
 * The one bucket that explains an available figure lower than the seller expected.
 *
 * The endpoint already carries every bucket separately, and the page prints two figures and
 * two sentences - the shortfall and the reserved refunds. Neither of those answers "why is
 * this number smaller than what I earned", so this names the bucket that took the most out of
 * it, and names exactly one: two explanations for one number hand the seller the job of
 * working out which one matters.
 *
 * Order is by amount, and a tie is broken by the order a seller can act on. A case's hold
 * wins a tie because nothing else on this page mentions it - the money is frozen by a case
 * the seller cannot see from here - and a payout already made is last because a seller who
 * has been paid is the least likely to be asking where the money went.
 */
export type AvailableBucket = "held" | "awaitingRemittance" | "pendingRelease" | "withdrawn";

/**
 * The explanation, or the state where there is none to give.
 *
 * `pendingReleaseUnread` is not a fourth bucket: it is the case where the payload did not carry
 * the pending-release figure at all, so the page cannot rank the buckets honestly. Ranking them
 * anyway is what the verifier saw on a payload missing that field: the pending-release candidate
 * fell out at zero, the awaiting-remittance sentence took its place, and the page explained a
 * balance by naming a smaller true fact while 3,460.80 of unreleased earnings went unmentioned.
 * A missing figure is not a zero figure - the same rule the balance itself follows.
 */
export type AvailableExplanation =
  | { bucket: AvailableBucket; amountMinor: number }
  | { bucket: "pendingReleaseUnread" }
  // A bucket that could not be read at all. Not a bucket of zero: the clause cannot rank a figure it
  // does not have, and naming a smaller one that did arrive would be a true fact used to explain a
  // number it does not explain.
  | { bucket: "amountUnread" };

export const explainAvailable = (input: {
  heldMinor: number | undefined;
  awaitingRemittanceMinor: number | undefined;
  pendingReleaseMinor: number | undefined;
  withdrawnMinor: number | undefined;
}): AvailableExplanation | null => {
  if (
    typeof input.pendingReleaseMinor !== "number" ||
    !Number.isFinite(input.pendingReleaseMinor)
  ) {
    return { bucket: "pendingReleaseUnread" };
  }
  // The other three, on the same rule: absent is not zero. Any one missing and the ranking cannot be
  // trusted, because the bucket that is missing might be the one that would have been named - and
  // the hold is the one most likely to be the largest of them.
  if (
    typeof input.heldMinor !== "number" ||
    !Number.isFinite(input.heldMinor) ||
    typeof input.awaitingRemittanceMinor !== "number" ||
    !Number.isFinite(input.awaitingRemittanceMinor) ||
    typeof input.withdrawnMinor !== "number" ||
    !Number.isFinite(input.withdrawnMinor)
  ) {
    return { bucket: "amountUnread" };
  }
  const candidates = ([
    { bucket: "held", amountMinor: Math.max(0, Math.round(Number(input.heldMinor ?? 0))) },
    {
      bucket: "awaitingRemittance",
      amountMinor: Math.max(0, Math.round(Number(input.awaitingRemittanceMinor ?? 0))),
    },
    {
      bucket: "pendingRelease",
      amountMinor: Math.max(0, Math.round(Number(input.pendingReleaseMinor ?? 0))),
    },
    { bucket: "withdrawn", amountMinor: Math.max(0, Math.round(Number(input.withdrawnMinor ?? 0))) },
  ] as Array<{ bucket: AvailableBucket; amountMinor: number }>).filter((row) => row.amountMinor > 0);
  if (candidates.length === 0) return null;
  // `>` rather than `>=` so the first of two equal amounts wins, which is the order above.
  return candidates.reduce((best, row) => (row.amountMinor > best.amountMinor ? row : best));
};

/**
 * The amber sentence under the balance, in the three shapes the payload can tell apart.
 *
 * `owedMinor` can be driven by a debit - a refund, a chargeback, or a coupon that left the order
 * owing the platform's fee share - or by a case holding the money, or by both. The hold is the
 * only one of those that is not a movement, so it is the only one the movements card cannot
 * explain: without saying so, the card shows a seller a credit and the page still refuses it.
 * The hold is always stated as its own figure, never as a slice of the shortfall, because a debit
 * landing after a freeze can leave the hold larger than the shortfall itself.
 */
export const shortfallSentenceOf = (input: {
  owedMinor: number;
  heldMinor: number;
  /**
   * Reserved refunds: earnings the page has already set aside for refunds that have not finished
   * processing. They are not part of the shortfall - the money has not left yet - but they are the
   * second fact a seller needs at the same moment as "you are short", and the branch that used to
   * carry them cannot render at all while there is a shortfall. So they ride here as their own
   * clause, in the same shape as the hold's, and the clause is absent when the figure is zero
   * rather than naming a zero.
   */
  reservedMinor?: number;
}): string => {
  const owed = formatEgp(input.owedMinor / 100);
  const held = formatEgp(input.heldMinor / 100);
  const reservedMinor = Math.max(0, Math.round(Number(input.reservedMinor ?? 0)));
  const reserved = formatEgp(reservedMinor / 100);
  // The refund clause takes its joining word from the branch it lands in. With no hold in front
  // of it there is nothing for it to be separate from, so it reads "and 200.00 EGP is going
  // back". Behind a hold it reads "and separately 200.00 EGP", because a hold and a reserved
  // refund can be the same figure - 200.00 held and 200.00 set aside for refunds is a shape a
  // seller can be in - and two bare identical amounts joined by "and" read on a skim as one
  // number said twice or as an error. Not "a further": the sentence opens with the shortfall, so
  // "a further 200.00" invites the reader to add it to that figure, and in the branch where the
  // hold is larger than the shortfall the two do not add up to anything. "Separately" says a
  // second fact rather than more money.
  const refundsClauseOf = (lead: string): string =>
    reservedMinor > 0
      ? `, and ${lead}${reserved} of your earnings is going back to buyers in refunds that have not finished processing`
      : "";
  const refundsClause = refundsClauseOf("");
  if (input.heldMinor <= 0) {
    // "where it went" is only true when the list below is the whole explanation. A reserved
    // refund is not a movement - it has not gone anywhere yet - so with that clause in front of
    // it the same tail points at a list that does not contain the thing the sentence just named.
    // The tail then says what the list actually is: the rest, the part the sentence did not
    // account for. Same words as the mixed branch, so the two frames that name a second cause
    // agree about what sits below them.
    const tail =
      reservedMinor > 0 ? "The movements below show the rest." : "The movements below show where it went.";
    return `You are ${owed} short: more has come off your balance than your orders have earned${refundsClause}. ${tail} New orders pay that down before anything can be withdrawn.`;
  }
  if (input.heldMinor >= input.owedMinor) {
    // The closing sentence accounts for every figure the sentence named. The hold is not a
    // movement, and neither are the reserved refunds - the money has not left yet either - so with
    // both figures in front of it the tail has to say both, or a seller who looks for the refund
    // figure in the list below has been told why for one number and not the other.
    const notAMovement =
      reservedMinor > 0
        ? "Neither the hold nor the refund money set aside for buyers is a movement, so neither is in the list below."
        : "A hold is not a movement, so it is not in the list below.";
    return `You are ${owed} short: ${held} of your earnings is on hold while we settle a case on one of your orders, and it comes back if the case goes your way${refundsClauseOf("separately ")}. ${notAMovement}`;
  }
  return `You are ${owed} short: more has come off your balance than your orders have earned, and ${held} of your earnings is on hold while we settle a case on one of your orders${refundsClauseOf("separately ")}. The movements below show the rest, and the held part comes back if the case goes your way.`;
};

// What the closed panel says, and why it is not the route's refusal.
//
// The panel used to print WITHDRAWALS_CLOSED_REASON verbatim. That constant says no
// money was held for this request, which is true where it belongs - refusing one
// attempt - and false as a standing panel: a case hold comes from a frozen order, not from a
// withdrawal request, so the card directly above can name 450.00 on hold while the panel
// promises nothing is held.
//
// The panel describes the recorded figure without promising a future amount or
// claiming to list everything that could change it. The balance card explains any
// case holds and refund reservations the wallet reports for this shop.
//
// seller-withdrawals-closed-reason.spec.tsx drives all five money states and pins the whole
// string with toEqual. Pinning two substrings is what let a contradicting sentence be appended
// to this one and keep every case green: a string can say a thing and its opposite and still
// contain both.
export const CLOSED_PANEL_SENTENCE =
  "You can't request a withdrawal yet. The figure above is the balance recorded so far, not a promise of what you can withdraw when withdrawals open.";

// The pending-release figure as the payload has it, or undefined when it has none: a string is
// read as its number, and a missing or unreadable field stays missing rather than becoming zero.
/** A wallet figure the payload may not have carried: a number, or undefined. Never a zero. */
const minorOf = (data: unknown, field: string): number | undefined => {
  const raw = (data as Record<string, unknown> | undefined)?.[field];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

const pendingReleaseMinorOf = (data: unknown): number | undefined => {
  const raw = (data as { pendingReleaseMinor?: unknown } | undefined)?.pendingReleaseMinor;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

export const availableClauseOf = (
  bucket: AvailableBucket | "pendingReleaseUnread" | "amountUnread",
  amount: string,
): string => {
  switch (bucket) {
    case "pendingReleaseUnread":
      // Names the missing read and promises no figure. The alternative - falling through to a
      // sentence about a different bucket - is a true fact used to explain a number it does not
      // explain.
      return "Part of your earnings is still waiting to be released, and the amount could not be read just now, so this figure does not explain itself yet. Reload the page to read it again.";
    case "amountUnread":
      // Names no bucket, because it does not know one: an absent field says nothing about whether
      // that bucket has money in it, so a sentence naming it would assert a fact nobody has.
      return "An amount behind this figure could not be read just now, so we cannot say which part of your earnings it leaves out. Reload the page to read it again.";
    case "held":
      return `${amount} is on hold while we settle a case on one of your orders. If the case goes your way, it stops being held.`;
    case "awaitingRemittance":
      return `${amount} is cash a courier has not handed over yet. It becomes available once we record the remittance.`;
    case "pendingRelease":
      return `${amount} is earned but not released yet, so it is not part of what you can withdraw today.`;
    case "withdrawn":
      return `${amount} has already been paid out to you.`;
  }
};

/**
 * What the toast says after a seller cancels a request.
 *
 * Cancelling only removes the subtraction the request was making from `availableMinor`: it
 * gives the request's amount back and nothing else. If a refund or a chargeback took the
 * balance down since, available does not come back whole, and "the money is back" would be a
 * claim the figure does not bear out. So the claim is made only when available, read before
 * the cancel and again after it, rose by exactly the request's amount. "Positive" is not that
 * test: a seller who is short, or whose balance moved for another reason at the same moment,
 * can have a positive figure that is not this request's money. When the figure did not rise by
 * the amount the toast says the request is cancelled and no more, except for a shortfall,
 * where the page already has the sentence that says why (shortfallSentenceOf).
 */
export const cancelToastOf = (input: {
  amountMinor: number;
  availableBeforeMinor: number | null;
  availableAfterMinor: number | null;
  owedMinor: number;
  heldMinor: number;
}): string => {
  const { availableBeforeMinor: before, availableAfterMinor: after } = input;
  if (
    input.amountMinor > 0 &&
    before !== null &&
    after !== null &&
    after - before === input.amountMinor
  ) {
    return "Request cancelled. The money is back in your available balance.";
  }
  if (input.owedMinor > 0) {
    return `Request cancelled. ${shortfallSentenceOf({ owedMinor: input.owedMinor, heldMinor: input.heldMinor })}`;
  }
  return "Request cancelled.";
};

// The request's day, through the same formatter as every other day on the page. A dash for a
// row the endpoint sent no stamp for, which is a missing value rather than a day.
const when = (value?: string) => pageDayOf(value) || "—";

/**
 * What a refused or failed read says, so the page can say it instead of printing zeroes.
 *
 * A money screen that turns a refused read into "0.00 EGP" and "Nothing of yours is waiting on
 * us" is not showing an empty wallet, it is stating a fact it does not have. Measured on the
 * live stack with the gateway refusing all three of this page's reads: every figure read zero,
 * every empty-state sentence printed, and the server's own sentence appeared nowhere.
 */
/**
 * When the wait ends, read from the response's Retry-After.
 *
 * Both forms are legal: delta-seconds, and an HTTP-date that a proxy is as likely to send. A
 * count read off the error at fetch time is a snapshot - the page went on printing "Try again in
 * 2 seconds" three and a half seconds later, naming a wait that had already passed, and `Number()`
 * of a date string is NaN, which made the wait line vanish rather than fall back. So the header is
 * turned into an instant here, once, and every sentence about the wait is derived from it.
 */
// A wait longer than this is shown as this. One bad header must not hold a control for longer
// than a person would sit there: measured, a date-form "Mon, 01 Jan 2035" rendered "Try again in
// 253987990 seconds" with the button disabled for eight years, and reloading the page was the only
// way out. Ten minutes is longer than any limiter window this gateway sets, and a click after it
// is answered with a fresh refusal rather than with the thing the seller wanted.
const MAX_RETRY_WAIT_SECONDS = 600;

const retryDeadlineOf = (header: unknown, at: number): number | null => {
  const raw = typeof header === "number" ? String(header) : typeof header === "string" ? header.trim() : "";
  if (!raw) return null;
  // Delta-seconds: the whole string has to be the number. "2" is two seconds; "2, 3" is not.
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (seconds <= 0) return null;
    return at + Math.min(seconds, MAX_RETRY_WAIT_SECONDS) * 1000;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(parsed, at + MAX_RETRY_WAIT_SECONDS * 1000);
};

// Codes whose failure a retry cannot clear, because the data behind them is what is broken.
const DEAD_END_CODES = new Set(["WALLET_FIGURES_UNREADABLE", "RECORD_UNREADABLE"]);


/**
 * What the seller should tell support, per dead-end code.
 *
 * The sentence used to be one fixed line naming the balance, and the refusal can come from any of
 * the three reads on this page - the wallet, the destinations, the requests. A corrupt destinations
 * row therefore told the seller their balance could not be priced, which was false and sent them to
 * support with the wrong fault. The reason travels with the code now.
 */
const deadEndReasonOf = (code: string | null): string => {
  switch (code) {
    case "WALLET_FIGURES_UNREADABLE":
      return "your balance could not be priced";
    case "RECORD_UNREADABLE":
      // The middleware's own wording, and true of all three reads: something on our side could not
      // be read. It deliberately does not name the balance, because the balance may be fine.
      return "something on our side could not be read";
    default:
      return "something on our side could not be read";
  }
};

/**
 * Whether a refusal's own sentence already carries both things the line under it says: that a retry
 * cannot clear this, and that support is the way out.
 *
 * The facts in the text, not a comparison against one constant. The line was gated on the body being
 * the middleware's `RECORD_UNREADABLE_MESSAGE`, which suppressed it for exactly one of the two
 * dead-end sentences the tree sends. The balance's own refusal - `WalletFiguresUnreadable` in
 * `packages/utils/seller-ledger.ts`, "Part of your balance could not be read, so we cannot price a
 * withdrawal. Trying again will not clear it: a record behind this balance has to be repaired, so
 * please contact support." - already says all three things, so the line repeated them two lines under
 * it. Gating on the facts covers both arms and any future refusal that writes its own full sentence,
 * and it keeps the instruction alive for a refusal that writes a bare one.
 */
/**
 * Where a seller goes when a refusal is a dead end, or null when this deploy cannot say.
 *
 * seller-ui has no support route; the contact form is user-ui's, and the only thing that names that
 * app's origin here is `NEXT_PUBLIC_USER_UI_LINK` - the same variable the product links read. Unset
 * or empty returns null rather than a string ending in `/contact`, because a link built from nothing
 * is `undefined/contact`, and a broken link dressed as a way out is worse than the sentence alone.
 */
export const supportLinkFor = (link: string | null | undefined): string | null => {
  const base = String(link ?? "").trim().replace(/\/+$/, "");
  return base ? `${base}/contact` : null;
};

const SAYS_SUPPORT = /\bcontact support\b/i;
const SAYS_A_RETRY_CANNOT_CLEAR = /\b(?:will not|won't|will never|cannot) (?:be )?clear(?:ed)?\b/i;

const saysBothFacts = (body: string): boolean =>
  SAYS_SUPPORT.test(body) && SAYS_A_RETRY_CANNOT_CLEAR.test(body);

// A refusal is an answer, and an answer does not improve by being asked again. react-query's
// default three retries held this page's panel back for the 16-20 seconds the live drive measured,
// with the server's sentence already in hand. These three reads carry no retry for that reason: the
// panel says what failed and offers its own way forward, so the retry the seller chooses is the
// retry that happens. A read that never answered is covered by the same rule - the panel's
// "the server could not send" arm is the honest thing to print while nothing is answering.
const REFUSAL_BEARING_QUERY = { retry: false as const };

const readRefusalOf = (
  error: unknown,
  // When the failure happened, from the query that holds it. The deadline is a property of the
  // failure, not of the render: measured, a page that printed "Try again in 30 seconds" printed
  // 27 three seconds later and then 30 again after an unmount and remount with the same cached
  // error, because the deadline was re-derived from the clock on each mount.
  failedAt: number,
): {
  message: string;
  retryDeadline: number | null;
  code: string | null;
  deadEnd: boolean;
  // Whether the refusal carried a sentence of its own, which decides who writes the sentence the
  // panel prints: the server, or the package for a dead end that arrived without one.
  hasOwnMessage: boolean;
} | null => {
  if (!error) return null;
  const response = (error as any)?.response;
  const body = response?.data ?? {};
  // Kept apart from the sentence this file falls back to, because the two are different facts: a
  // refusal that named its own fault, and one that said nothing at all. The panel prints the
  // package's sentence for a dead-end code in the second case, so testing a defaulted string would
  // be testing this file's own fallback rather than the server's silence - the branch could never
  // fire, and a dead end that arrives without a sentence would print the generic line instead.
  const ownMessage =
    typeof body?.message === "string" && body.message.trim() ? body.message.trim() : null;
  // Empty rather than a sentence of this file's own: the card is gated on whether the words came
  // from the server or from the package's dead-end constant, so a fallback here was a string nothing
  // printed - and a comment claiming it printed for both states was how that stayed invisible.
  const message = ownMessage ?? "";
  const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : null;
  const headers = response?.headers;
  const header =
    headers?.["retry-after"] ??
    headers?.["Retry-After"] ??
    (typeof headers?.get === "function" ? headers.get("retry-after") : null);
  return {
    message,
    retryDeadline: retryDeadlineOf(header, failedAt),
    code,
    // A refusal a retry cannot clear. Both codes below mean a stored row could not be read, so the
    // same request fails the same way until the data is repaired: telling the seller to try again in
    // a moment asks for the one action that cannot work. The panel is shared with genuinely
    // transient failures, so this is decided per code rather than for the screen.
    //
    // `WALLET_FIGURES_UNREADABLE` comes from the balance's own guard; `RECORD_UNREADABLE` comes from
    // the shared error middleware's Prisma P2023 branch, which is what a corrupt ledger row raises.
    deadEnd: code !== null && DEAD_END_CODES.has(code),
    hasOwnMessage: ownMessage !== null,
  };
};

const WithdrawalsPage = () => {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState("");
  const [destinationId, setDestinationId] = useState("");
  // The add form, opened from the destination field. It is not gated on `open`: saving a
  // destination is allowed for a rail that cannot be paid yet, and the seller needs an address
  // saved before the day the money switches on, not after it.
  const [addingDestination, setAddingDestination] = useState(false);

  const wallet = useQuery({
    queryKey: SELLER_WALLET_QUERY_KEY,
    // Quiet: this screen renders the reason a read failed and how long it lasts, in words that
    // stay on the page. The interceptor's toast said the same thing for four seconds on top of it.
    queryFn: () => fetchSellerWallet({ quiet: true }),
    ...REFUSAL_BEARING_QUERY,
  });

  // Read-only: nothing on this screen saves a destination. Whoever builds the create form has
  // to invalidate this key after a successful save rather than render the row from the 201
  // body. A create that asks to be the default can be cleared by a concurrent one a moment
  // later - the later request wins, deliberately - so that body is true when it is sent and
  // stale immediately after.
  const destinations = useQuery({
    queryKey: ["seller-payout-destinations"],
    ...REFUSAL_BEARING_QUERY,
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/seller/payout-destinations", {
        requestOptions: { quiet: true },
      });
      return {
        rows: (res.data?.destinations ?? []) as Destination[],
        // A fact about the shop rather than about any row: the picker's empty option says which of
        // the two empty states the seller is in, and the archived rows themselves stay on the
        // server.
        hasArchived: res.data?.hasArchivedDestinations === true,
      };
    },
  });

  const requests = useQuery({
    queryKey: ["seller-withdrawals"],
    ...REFUSAL_BEARING_QUERY,
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/seller/withdrawals", {
        requestOptions: { quiet: true },
      });
      return (res.data?.withdrawals ?? []) as Withdrawal[];
    },
  });

  const open = wallet.data?.withdrawalsOpen === true;
  // The Cairo civil day, read once: every date on this screen is the seller's day, and two rows
  // on one screen cannot disagree about what day it is.
  const today = civilDayIn(MARKETPLACE_TIME_ZONE);
  // Already net of what this seller has asked for and nobody has decided: the endpoint does
  // that subtraction once. Subtracting the pending sum again here would offer less than the
  // request route allows, which is the same bug pointing the other way.
  // Undefined while the wallet has not been read, and passed through as undefined: the ceiling
  // module answers "the balance could not be read" for that, and `Number(undefined ?? 0)` here
  // turned every load into a genuine zero - the screen saying there was nothing to ask for
  // before it had asked the server anything.
  const availableMinor =
    wallet.data === undefined ? undefined : Number(wallet.data.availableMinor);
  // What the shop owes, in minor units: its debits, each netted against that order's own
  // unreleased credit first, plus a hold, less the credits the shop has already released,
  // floored at zero. Not how far `availableMinor` is under zero - a pending request lowers
  // what can be asked for without being a debt - and the floor means there is no negative
  // balance for it to express. The endpoint sends it on its own line so the two numbers
  // cannot disagree with the form that offers zero.
  const owedMinor = Number(wallet.data?.owedMinor ?? 0);
  // The seller's share of refunds that are committed but have not settled. Already taken
  // out of `availableMinor` by the endpoint, so this is a figure to explain, never one to
  // subtract again.
  const refundReservedMinor = Number(wallet.data?.refundReservedMinor ?? 0);
  // Two waits, not one. The endpoint splits the requests it counts toward the caps (row 1220):
  // a request nobody has decided and a request we approved and have not paid are different
  // promises, and the second one is not a decision outstanding. Both figures are sent, so the
  // page prints them and never subtracts one from the other.
  const awaitingDecisionMinor = Number(wallet.data?.awaitingDecisionMinor ?? 0);
  const awaitingPaymentMinor = Number(wallet.data?.awaitingPaymentMinor ?? 0);
  // One rule for both blocks: a wait is shown when something is in it. A request's amount is
  // always positive - the request route refuses a non-positive amount - so a figure of zero
  // means nothing is in that wait, not that zero money is waiting. Without this the empty state
  // read "To pay 0.00 EGP / Requests we approved", which asserts approved requests on an
  // account that has none.
  const waits = [
    {
      key: "decision",
      label: "To decide",
      caption: "Requests we have not decided yet.",
      amountMinor: awaitingDecisionMinor,
    },
    {
      key: "payment",
      label: "To pay",
      caption: "Requests we approved. The money has not left yet.",
      amountMinor: awaitingPaymentMinor,
    },
  ].filter((wait) => wait.amountMinor > 0);
  const currency = wallet.data?.currency ?? "EGP";
  // Money a case is holding, which is a bucket of its own rather than a reserved refund: the
  // two are named together below when both are present.
  const heldMinor = Number(wallet.data?.heldMinor ?? 0);
  // One paragraph explains the figure, whatever is in it. A shortfall has the amber sentence,
  // and that is the whole explanation. A reserved refund has the grey one, and when a hold is
  // there as well the two amounts share a single sentence instead of standing beside each
  // other: two paragraphs of the same class about one number read as two explanations of it,
  // and the seller has to work out which one matters. The clause is the third shape, for when
  // neither of those is on screen.
  // The endpoint's own page of rows - the same rows the balance above sums, so the list and
  // the figures cannot disagree about what happened.
  const statementRows: StatementRow[] = Array.isArray(wallet.data?.statement)
    ? (wallet.data.statement as StatementRow[])
    : [];
  // Only when there is no shortfall: with one, the amber sentence is the explanation, and a
  // second one beside it competes with the sentence a seller most needs to read.
  const availableClause =
    owedMinor > 0 || refundReservedMinor > 0
      ? null
      : explainAvailable({
          // The same reader as the two below it: absent is not zero, and the hold is the bucket
          // most likely to be the largest of the three.
          heldMinor: minorOf(wallet.data, "heldMinor"),
          // Passed through as absent, like the figure below: a payload that did not carry one of
          // these must not be ranked as if it were zero.
          awaitingRemittanceMinor: minorOf(wallet.data, "awaitingRemittanceMinor"),
          // Passed through as absent rather than as zero: a payload that did not carry this
          // figure must not be ranked against the others as if it were the smallest one.
          pendingReleaseMinor: pendingReleaseMinorOf(wallet.data),
          withdrawnMinor: minorOf(wallet.data, "withdrawnMinor"),
        });

  // Every saved row, then the ones that can be chosen. Both lists, because a retired
  // destination is still the record of where the seller asked to be paid: dropping it from the
  // screen would read as the row having vanished rather than as the rail having closed.
  const savedDestinations = useMemo(
    () => (destinations.data?.rows ?? []).filter((row) => row && row.id),
    [destinations.data],
  );
  // Whether the shop has an archived destination. Read from the response rather than from the
  // rows: the archived ones are not in the payload, which is why an empty list is ambiguous.
  const hasArchivedDestination = destinations.data?.hasArchived === true;
  const retiredDestinations = useMemo(
    () => savedDestinations.filter(isUnsupportedDestination),
    [savedDestinations],
  );
  const liveDestinations = useMemo(
    () => savedDestinations.filter((row) => !isUnsupportedDestination(row)),
    [savedDestinations],
  );
  const selected = destinationId || liveDestinations[0]?.id || "";
  const selectedDestination = liveDestinations.find((row) => row.id === selected) ?? null;
  // The live rows other than the one being archived. Its own value rather than an inline filter,
  // because the archive confirmation asks two questions of it - is it empty, and can none of them
  // be paid yet - and two filters written at the call site are two chances to ask about a
  // different list.
  const otherLiveDestinations = useMemo(
    () => liveDestinations.filter((row) => row.id !== selectedDestination?.id),
    [liveDestinations, selectedDestination],
  );
  // What this rail promises and where that promise comes from, read off the destination the
  // select is pointing at rather than the first in the list, so the two sentences under the
  // form describe the destination the request would use.
  const selectedSettlement = settlementSentenceOf(selectedDestination?.settlement);
  const selectedSettlementSource = settlementSourceOf(selectedDestination?.type);
  // A destination that cannot be paid yet, and whether any other saved one can. The two
  // sentences under the select are different: one points at a destination that works today,
  // the other says there is nothing to point at, which is a different thing to be told.
  const selectedCannotBePaid = selectedDestination ? cannotBePaidYet(selectedDestination) : false;
  const anotherCanBePaid = liveDestinations.some((row) => !cannotBePaidYet(row));
  // The fact about the list, on the field's own line. With more than one saved destination the
  // picker lists rows of identical shape, so which of them can take money is otherwise visible
  // only one at a time, by selecting each and reading the lines under it. Counted from
  // `liveDestinations`, the same list the options are drawn from, so an address the picker does
  // not offer is not in the denominator.
  //
  // It speaks only when the list is mixed. All payable makes a count noise on a field label, and
  // none payable is already said by the amber line under the field, which names the reason and
  // the way out; a count there would be the same fact said twice.
  //
  // It counts what cannot be paid yet rather than what can, because the two are not complements: a
  // destination inside its cooling window is refused by the request route while its own row still
  // reads as payable, so a count of what can be paid would print "3 of 3 can be paid now" directly
  // above "this account opens for payouts at <time>". Mirroring the refusal's word keeps the label
  // and the sentence under it agreeing. Which states count as a refusal is `cannotBePaidNow`'s
  // business, documented where that predicate is defined.
  const cannotBePaidDestinations = liveDestinations.filter((row) => cannotBePaidNow(row)).length;
  const listIsMixed =
    cannotBePaidDestinations > 0 && cannotBePaidDestinations < liveDestinations.length;
  // Which rows the picker can offer today, in the list's own order. The option text is the
  // identity only - a suffix was tried here and ellipsised mid-word at every width the card has
  // had - so on a mixed list the state goes where a native select can carry it without clipping:
  // an optgroup heading. That answers "which of these" before the seller selects each row in turn
  // and reads the amber lines under the field, which describe only the row that is selected.
  const payableDestinations = liveDestinations.filter((row) => !cannotBePaidNow(row));
  const blockedDestinations = liveDestinations.filter((row) => cannotBePaidNow(row));
  // Two rows of one rail whose masks match print the same words, and a stored row keeps only the
  // mask: a rail that masks whole, or a row saved before the last four were recorded, reads
  // "••••••••••••" for every one of them. The account name is the only thing on the row that can
  // tell them apart, and it is already printed under the field for the selected row, so naming it
  // in the option adds no fact the screen was withholding.
  // The picker's box, measured. Every reader of the fitted string below takes its room from this
  // one value in this one render - the option labels, the twin comparison and the archive controls -
  // because two of them reading different budgets is how a comparison stops matching the line it is
  // comparing.
  const pickerRef = useRef<HTMLSelectElement | null>(null);
  const pickerBoxPx = useBoxWidth(pickerRef, PICKER_BOX_INITIAL_PX);
  const destinationIdentityOf = (row: Destination): string => {
    const mask = row.masked ?? row.identifierMasked ?? "";
    const named = String(row.label ?? "").trim();
    // A row that no writer in this tree produces - `label` is a required column and an empty one is
    // refused - kept because deleting the arm would render such a row with a leading separator and
    // no first token. It keeps exactly the wording it had, account-name suffix and all.
    // The arm for a row with no name at all. Nothing in this tree can create one through the app -
    // the refusal at packages/utils/seller-payout-destinations.ts:668 rejects a blank label before the
    // write, and writePayoutDestination is the only create - so this is for a row written outside the
    // app, or written before that refusal existed. It stays because such a row renders as the rail and
    // the mask alone, which is exactly the ambiguity this file is about, and it costs one branch.
    if (!named) {
      const base = `${destinationNameOf(row.type)} · ${mask}`;
      const railTwins = liveDestinations.filter(
        (other) =>
          !String(other.label ?? "").trim() &&
          (other.masked ?? other.identifierMasked ?? "") === mask &&
          destinationNameOf(other.type) === destinationNameOf(row.type),
      );
      const holder = String(row.holderName ?? "").trim();
      return railTwins.length > 1 && holder ? `${base} · ${holder}` : base;
    }
    // The comparison runs on the string the seller sees, not on the raw labels: two names that
    // differ at the twenty-fifth character render identically once fitted, and comparing the raw
    // text would find no twin and leave two identical lines with no rescue.
    // One room, computed once: the label, the twin comparison and the floor below all read this
    // value, so the comparison cannot be made on a string the seller is not shown.
    const room = pickerNameRoom(pickerBoxPx, 0);
    const bare = fitNameToRoom(named, room);
    const twins = liveDestinations.filter((other) => {
      const otherNamed = String(other.label ?? "").trim();
      if (!otherNamed) return false;
      const otherMask = other.masked ?? other.identifierMasked ?? "";
      return otherMask === mask && fitNameToRoom(otherNamed, room) === bare;
    });
    const holder = String(row.holderName ?? "").trim();
    if (twins.length > 1 && holder) {
      // The account name is reserved only here, where the comparison found a twin and the suffix is
      // what tells the two rows apart. The name takes what is left, and gives up entirely when what
      // is left is not a name.
      const twinRoom = pickerNameRoom(pickerBoxPx, (holder.length + 3) * PICKER_GLYPH_PX);
      return twinRoom >= PICKER_NAME_MIN
        ? `${fitNameToRoom(named, twinRoom)} · ${mask} · ${holder}`
        : `${mask} · ${holder}`;
    }
    // The same floor the twin arm applies, and for the same reason: below it what is left is not a
    // name, and a two-character stub beside the mask costs the pixels the mask needs. That is the
    // only way this line can push the mask out of the box - the suffix is appended after the cut,
    // never fitted against it - so the box being too narrow for a name is the one case where the
    // name has to give way entirely rather than be cut.
    return room >= PICKER_NAME_MIN ? `${bare} · ${mask}` : mask;
  };
  // The identity as the seller wrote it, for the confirmation rather than for the list.
  //
  // The picker's option is fitted to a width budget because a native select cannot wrap and clips
  // the END of the line, which is where the mask lives. The confirmation is a paragraph that wraps,
  // so the same cut costs the words that tell two rows apart and buys nothing - and it is the step
  // that cannot be undone. Two names sharing a long prefix render identically once fitted, which is
  // exactly the case where a person cannot tell from the mask which row they are removing.
  const destinationIdentityFullOf = (row: Destination): string => {
    const mask = row.masked ?? row.identifierMasked ?? "";
    const named = String(row.label ?? "").trim();
    const holder = String(row.holderName ?? "").trim();
    if (!named) {
      const base = `${destinationNameOf(row.type)} · ${mask}`;
      const railTwins = liveDestinations.filter(
        (other) =>
          !String(other.label ?? "").trim() &&
          (other.masked ?? other.identifierMasked ?? "") === mask &&
          destinationNameOf(other.type) === destinationNameOf(row.type),
      );
      return railTwins.length > 1 && holder ? `${base} · ${holder}` : base;
    }
    // The twin rescue, compared on the words rather than on the fitted line: two rows carrying the
    // same identity are still two rows, and the account name is the fact that separates them.
    const twins = liveDestinations.filter(
      (other) =>
        String(other.label ?? "").trim() === named &&
        (other.masked ?? other.identifierMasked ?? "") === mask,
    );
    return twins.length > 1 && holder ? `${named} · ${mask} · ${holder}` : `${named} · ${mask}`;
  };
  // What the picker's option says for a row: the same string the archive control beside it shows,
  // so one row is never named two ways on one card.
  const optionLabelOf = (row: Destination): string => destinationIdentityOf(row);
  // The wait, in the same words the request route answers with: one sentence, from the module
  // that owns the rule, so the screen and the response cannot say two different things.
  const destinationWait = destinationVerificationWait(
    selectedDestination?.verifiedStatus ?? null,
    // Not the request route: nothing has been queued yet. Its sentence ends "Nothing is lost:
    // your request is in the queue", which is true beside a request the route just wrote and
    // false on this page, whose own list below reads "Nothing yet" until one is made.
    { queued: false },
  );
  // A rail we have no account on is not holding the money for a name check: the capability
  // reason under the field says what is, and printing both reads as two causes for one hold.
  const railState = selectedDestination?.capability?.state ?? "live";
  const waitIsWhatHoldsTheMoney = railState === "live";
  const amountMinor = Math.round(Number(amount.replace(/[^\d.]/g, "")) * 100) || 0;
  // The ceiling the request route will actually accept, computed by the module that owns the
  // rules: the balance, the channel's floor, the wallet's per-request, daily and monthly caps,
  // and a destination still inside its cooling period. The sentence under the field is that
  // module's, so the screen and the 400 cannot say two different things.
  const ceiling = withdrawalCeiling({
    issuer: selectedDestination?.type ?? null,
    availableMinor,
    remainingTodayMinor: selectedDestination?.remainingTodayMinor ?? null,
    remainingThisMonthMinor: selectedDestination?.remainingThisMonthMinor ?? null,
    payableAfter: selectedDestination?.payableAfter ?? null,
  });
  // Only meaningful when there is something to ask for: at a ceiling of zero the sentence
  // below already says why, and "more than 0.00" would be a second, worse answer.
  const tooMuch = ceiling.ceilingMinor > 0 && amountMinor > ceiling.ceilingMinor;
  // The channel's floor, which the request route refuses on and this screen never read: on
  // instant_bank a 100.00 request was offered a live button and answered 400, because the
  // smallest payout there is 112.00. The module that owns the rule hands the figure over and
  // the sentence is in its words, so the field and the 400 cannot say two different things.
  const belowMinimum =
    ceiling.minimumMinor > 0 && amountMinor > 0 && amountMinor < ceiling.minimumMinor;
  const minimumSentence = `The smallest payout on this channel is ${formatEgp(ceiling.minimumMinor / 100)}.`;
  // A destination inside its cooling period, in the words the request route answers with, and
  // the hour it opens: "cannot be paid yet" alone leaves the seller to guess when.
  const selectedCooling = coolingSentence({
    payableAfter: selectedDestination?.payableAfter ?? null,
  });

  const ask = useMutation({
    mutationFn: async () => {
      const res = await axiosInstance.post("/order/api/seller/withdrawals", {
        methodId: selected,
        amountMinor,
        idempotencyKey:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `wd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      });
      return res.data;
    },
    onSuccess: (data: any) => {
      // The server answers with the account's state when a payout to it will wait. That is the
      // more useful sentence than "Request sent", and it is the same one printed under the
      // destination below, so the seller reads it once rather than twice differently.
      toast.success(data?.notice ?? "Request sent. It appears below as Waiting.");
      setAmount("");
      queryClient.invalidateQueries({ queryKey: ["seller-withdrawals"] });
      queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
    },
    onError: (error: any) => {
      // The password prompt answered this refusal; a toast repeating its sentence
      // beside the prompt the seller just cancelled reads as a page that is stuck.
      if (!reauthWasDeclined(error)) {
        // The interceptor may already have toasted this answer (a 429 shows the route's own
        // sentence there), and a second identical toast for one refusal reads as a page stuck.
        const sentence = errorToastText(error, "The request was not sent.");
        if (sentence) toast.error(sentence);
      }
      // A refusal is the moment the page learns its figures are stale. The ceiling under the
      // field is computed from the balance and from what is left of the recipient wallet's
      // caps, and both are read once at load: this app's query client turns off refetch on
      // focus and on mount. The caps belong to the number, not the shop, so a second tab or
      // another shop paying the same wallet moves them while the page sits open, and without
      // this the field kept stating a ceiling the server had just refused. Not on a declined
      // password prompt: nothing was sent, so nothing was learned.
      if (!reauthWasDeclined(error)) {
        queryClient.invalidateQueries({ queryKey: ["seller-payout-destinations"] });
        queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
      }
    },
  });

  const cancel = useMutation({
    mutationFn: async ({ id, amountMinor }: { id: string; amountMinor: number }) => {
      // The figure the cancel is measured against is read now, not taken from what the page
      // loaded a while ago: a refund that landed in between would make a stale figure look
      // like the cancel had not given the money back. A failed read leaves it null, and the
      // toast then makes no claim about the money.
      let availableBeforeMinor: number | null = null;
      try {
        const before: any = await queryClient.fetchQuery({
          queryKey: SELLER_WALLET_QUERY_KEY,
          // Invoked, not passed by reference: `fetchSellerWallet` takes an options object now, and
          // React Query calls its queryFn with a context. Passing the function itself typed as a
          // QueryFunction is what the spec type-check refused, and behaviourally it would have read
          // `context.quiet` as undefined - the read this cut quiets would have toasted anyway.
          queryFn: () => fetchSellerWallet({ quiet: true }),
          staleTime: 0,
        });
        availableBeforeMinor = Number.isFinite(Number(before?.availableMinor))
          ? Number(before.availableMinor)
          : null;
      } catch {
        availableBeforeMinor = null;
      }
      const res = await axiosInstance.post(`/order/api/seller/withdrawals/${id}/cancel`);
      const served = Number(res.data?.withdrawal?.amountMinor);
      return {
        data: res.data,
        availableBeforeMinor,
        amountMinor: Number.isFinite(served) && served > 0 ? served : amountMinor,
      };
    },
    onSuccess: async (result) => {
      queryClient.invalidateQueries({ queryKey: ["seller-withdrawals"] });
      // Waits for the wallet to be read again: the toast compares the figure after the cancel
      // with the one before it, and an unread figure would be compared with itself.
      try {
        await queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
      } catch {
        // The cancel happened; a failed refresh only means the toast claims less.
      }
      const after: any = queryClient.getQueryData(SELLER_WALLET_QUERY_KEY);
      const availableAfterMinor = Number.isFinite(Number(after?.availableMinor))
        ? Number(after.availableMinor)
        : null;
      toast.success(
        cancelToastOf({
          amountMinor: result.amountMinor,
          availableBeforeMinor: result.availableBeforeMinor,
          availableAfterMinor,
          owedMinor: Number(after?.owedMinor ?? 0),
          heldMinor: Number(after?.heldMinor ?? 0),
        }),
      );
    },
    onError: (error: any) => {
      if (!reauthWasDeclined(error)) {
        const sentence = errorToastText(error, "The request was not cancelled.");
        if (sentence) toast.error(sentence);
      }
    },
  });

  // The three reads this page is made of. If any of them was refused or failed, the page does
  // not know the seller's balance, their destinations or their requests - so it says that, and
  // prints none of the figures and none of the empty-state sentences.
  // Memoised on the errors themselves: the deadline is an instant worked out once per failure,
  // and re-deriving it on every render would move it forward with the clock, which is the same
  // never-counting-down snapshot in a new place.
  const readRefusal = useMemo(
    () =>
      readRefusalOf(wallet.error, wallet.errorUpdatedAt) ??
      readRefusalOf(destinations.error, destinations.errorUpdatedAt) ??
      readRefusalOf(requests.error, requests.errorUpdatedAt),
    [
      wallet.error,
      wallet.errorUpdatedAt,
      destinations.error,
      destinations.errorUpdatedAt,
      requests.error,
      requests.errorUpdatedAt,
    ],
  );
  const anyReadFailed = wallet.isError || destinations.isError || requests.isError;
  // The balance card's own read, asked rather than inferred. The guard below tested `isLoading`
  // and was right only because a paused read also leaves `availableMinor` undefined: the day a
  // paused read carries a stale figure, it would print that figure as the balance with no dash
  // and no waiting state, and every case would stay green because nothing asserts on the figure's
  // own node.
  const walletState = readStateOf({
    isPending: wallet.isPending,
    isLoading: wallet.isLoading,
    isError: wallet.isError,
    fetchStatus: wallet.fetchStatus,
    data: wallet.data,
  });
  const walletIsStale = readStateIsStale({ data: wallet.data, fetchStatus: wallet.fetchStatus });
  // The requests table is a fourth arm that asked `isLoading` and printed a definite sentence
  // underneath it: a paused read is not loading and has no rows, so a seller whose connection
  // dropped read "Nothing yet. The first request you send shows up here." about a history nobody
  // had read.
  const requestsState = readStateOf(
    {
      isPending: requests.isPending,
      isLoading: requests.isLoading,
      isError: requests.isError,
      fetchStatus: requests.fetchStatus,
      data: requests.data,
    },
    (rows) => Array.isArray(rows) && rows.length === 0,
  );

  // The wait is derived from the deadline on every tick, so the sentence counts down and never
  // names a wait that has passed. A deadline that is absent or unparseable is not a zero: the
  // page says "in a moment" and leaves the control live, because a wrong number is worse than
  // no number.
  const retryDeadline = readRefusal?.retryDeadline ?? null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (retryDeadline === null) return;
    setNow(Date.now());
    const tick = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= retryDeadline) clearInterval(tick);
    }, 1000);
    return () => clearInterval(tick);
  }, [retryDeadline]);
  const waitSeconds =
    retryDeadline === null ? null : Math.max(0, Math.ceil((retryDeadline - now) / 1000));
  const waiting = waitSeconds !== null && waitSeconds > 0;
  // Read once at render: the variable is inlined at build time, and a test that changes it between
  // renders would otherwise be reading a different value from the one the branch used.
  const supportHref = supportLinkFor(process.env.NEXT_PUBLIC_USER_UI_LINK);

  if (readRefusal || anyReadFailed) {
    // A read failed and no refusal could be read out of it, which is a different state from a server
    // that answered in words: this is the absence of any answer. `hasOwnMessage` is false for it for
    // the same reason it is false for a code with no message - the field asks whether the server sent
    // a sentence, and here nothing came back at all, so the sentence below is this file's own. That
    // makes the panel print the figures paragraph, which is true of this state too: the figures were
    // never sent, and a reader who sees none of them must not read that as there being nothing in
    // them. It is deliberately not `true` to quiet that paragraph - that would be a lie about where
    // the sentence came from, and it would be told to the reader as a fact about the server.
    const refusal =
      readRefusal ?? {
        message: "",
        retryDeadline: null,
        code: null,
        deadEnd: false,
        hasOwnMessage: false,
      };
    // The sentence the panel prints: the server's own when it sent one, and the package's constant
    // for a dead end that arrived without words. Named once because the line under it is gated on
    // the same text - the two used to be derived separately, which is how one of them was gated on
    // the wrong fact.
    const bodySentence =
      refusal.deadEnd && !refusal.hasOwnMessage ? RECORD_UNREADABLE_MESSAGE : refusal.message;
    return (
      <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Withdrawals</h1>
          <p className="mt-1 text-sm text-gray-500">
            Ask for the money you have earned, and follow every request until it lands.
          </p>
        </div>
        {/* The figures are not known, so none of them is printed. A zero here would be a fact
            about the seller's money that this page has not been told. */}
        <div className="mt-6 rounded-2xl border border-rose-200 bg-rose-50 p-4 sm:p-5">
          <div className="flex items-center gap-2 text-sm font-medium text-rose-800">
            <Info className="h-4 w-4 flex-none" />
            Your withdrawals could not be loaded
          </div>
          {/* The server's own sentence, and the package's constant when a dead-end refusal arrived
              without one: the two cannot drift, because there is only one string. */}
          {/* Printed only when the words came from somewhere other than this file: the server's own
              sentence, or the package's constant for a dead end that arrived without one. This
              file's fallback is never printed - the headline above already says the read failed and
              the paragraph below already says which figures are missing, so a third sentence
              restating it is the page telling a seller the same thing twice in different words. */}
          {refusal.hasOwnMessage || refusal.deadEnd ? (
            <p className="mt-2 text-sm leading-relaxed text-rose-800">{bodySentence}</p>
          ) : null}
          {refusal.deadEnd ? (
            // Not a wait, because waiting does not fix it: the figures behind the balance could not
            // be read, so the same read fails the same way until the data is repaired. Asking for a
            // retry would be the one action that cannot work, and leaving the seller with nothing
            // would be honest and useless - so the panel names the dead end and offers the only
            // route out of it.
            //
            // Only where the body has not already said it. Both dead-end sentences in the tree carry
            // the dead end and the way out - the middleware's constant, and the ledger's own refusal
            // for a balance it cannot price - so this line used to repeat both facts in different
            // words two lines under the body, on the screen a seller reads at their worst moment. A
            // refusal whose sentence is bare still gets the line, because nothing else says it.
            !saysBothFacts(bodySentence) && (
              <p className="mt-1 text-sm leading-relaxed text-rose-800">
                Waiting will not clear this. Contact support and tell them{" "}
                {deadEndReasonOf(refusal.code)}.
              </p>
            )
          ) : waitSeconds !== null && waitSeconds > 0 ? (
            <p className="mt-1 text-sm leading-relaxed text-rose-800">
              Try again in {waitSeconds} second{waitSeconds === 1 ? "" : "s"}.
            </p>
          ) : (
            // No header, a header that is not a wait, or a deadline that has already passed. The
            // last one used to render nothing, which is the vanished line by another route: the
            // Date.parse this accepts is wider than an HTTP-date, so "1.5", "-5" and "Dec 15" all
            // land in the past.
            <p className="mt-1 text-sm leading-relaxed text-rose-800">Try again in a moment.</p>
          )}
          {/* Only where the refusal carries no sentence of its own, which is the same fact the
              sentence above is chosen by: one rule, because these are two halves of one failure.
              A refusal that spoke is already described by what it said - a second sentence here
              would be two sentences about one failure, differing in wording, which is what this
              panel used to print. Not `code === null`: a body that carries a message and no code
              is a server that answered, and this paragraph is about a server that did not. */}
          {!refusal.hasOwnMessage ? (
            <p className="mt-2 text-sm leading-relaxed text-rose-800">
              These are the figures the server could not send, which is not the same as there being
              nothing in them.
            </p>
          ) : null}
          {/* Disabled while the wait it just named is running: a live button here refetches all
              three reads into the same limiter, which can push the window out further than the
              sentence beside it says. */}
          {refusal.deadEnd ? (
            // A way out, when the deploy can point at one. seller-ui has no support route of its
            // own - `/contact` belongs to user-ui - so the link is built from the same
            // `NEXT_PUBLIC_USER_UI_LINK` the product links use, and it is rendered only when that
            // variable is set. Unset is the state the sentence above already covers: the words say
            // what to do, which is what the two other seller screens that ask for support do
            // (ClientRestrictionWrapper, VerificationStatusCard). A link built from an unset
            // variable would be "undefined/contact", which is the 404 this arm was written to avoid.
            supportHref ? (
              <a
                href={supportHref}
                target="_blank"
                rel="noreferrer"
                className="mt-3 inline-block rounded-xl border border-rose-300 bg-white px-3 py-2 text-sm font-medium text-rose-800 hover:bg-rose-50"
              >
                Contact support
              </a>
            ) : null
          ) : (
            <button
              type="button"
              disabled={waiting}
              onClick={() => {
                void wallet.refetch();
                void destinations.refetch();
                void requests.refetch();
              }}
              className="mt-3 rounded-xl border border-rose-300 bg-white px-3 py-2 text-sm font-medium text-rose-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Try again
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
      <div className="flex items-start justify-between gap-6">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Withdrawals</h1>
          <p className="mt-1 text-sm text-gray-500">
            Ask for the money you have earned, and follow every request until it lands.
          </p>
        </div>
      </div>

      {/* A saved destination on a rail we no longer offer, said at the top of the page rather
          than at the moment a request is refused. The seller's money is aimed at it, so the
          first thing they read here is that it cannot receive money and what to do about it.
          The sentence is the endpoint's, not this screen's: it is the same one the request
          route answers with, and it is the only place the balance clause is written. */}
      {retiredDestinations.length > 0 ? (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-800">
            <Info className="h-4 w-4 flex-none" />
            {retiredDestinations.length === 1
              ? "A payout destination you saved is retired"
              : "Some payout destinations you saved are retired"}
          </div>
          <ul className="mt-2 space-y-3">
            {retiredDestinations.map((row) => (
              <li key={row.id} className="text-sm leading-relaxed text-amber-800">
                <p className="font-medium">
                  {destinationNameOf(row.type)} · {row.masked ?? row.identifierMasked ?? ""}
                </p>
                {row.capability?.reason ? <p className="mt-0.5">{row.capability.reason}</p> : null}
                {/* The one row on this page the seller could not act on. The archive control
                    lives beside the picker, and a retired rail is never an option in it, so this
                    block named the row and offered nothing. The act is the same one: the route
                    writes archivedAt and keeps the row, so archiving is what takes it out of the
                    seller's sight without deleting the record of where money went. Same
                    confirmation, same refusals, same re-read - one behaviour in two places rather
                    than a second control with its own words.

                    Two facts a future reader will need and cannot see from here. First, this is
                    one-way from the seller's side: there is no unarchive route anywhere in the
                    tree, and the only recovery for a row archived by mistake is someone clearing
                    archivedAt in the database - so do not add an "unarchive" that would bring a
                    rail back whose money has already gone elsewhere. Second, the row keeps
                    isDefault true if it was the default, because the archive route writes only
                    archivedAt and leaves the flag alone; nothing reads that flag to route money
                    today - a withdrawal names its own destination and this page preselects
                    liveDestinations[0] - so a reader who starts trusting it should read this
                    first rather than discover the stale flag as a bug. */}
                <PayoutDestinationArchive
                  destinationId={row.id}
                  // Deliberately NOT the string the picker shows for this row. The picker fits the
                  // identity to a width budget because a native select clips the end of the line,
                  // and the confirmation is a paragraph that wraps - so the two differ exactly
                  // where the difference matters: on a long identity the fitted line hides the tail
                  // that tells two rows apart. The rail is not lost: the confirmation names it
                  // beside this string.
                  label={destinationIdentityFullOf(row)}
                  railName={destinationNameOf(row.type)}
                  // A retired row can receive nothing, so archiving it leaves the seller with no
                  // destination at all only when there is no live one left - and with none that can
                  // receive money yet when the live rows it does have all fail that test. Read off
                  // the list the server returned, not off a count this page keeps, and the same
                  // cannotBePaidNow the count on the picker's own label counts further down this
                  // page, so the two surfaces cannot disagree about whether a rail can be paid.
                  // That count is not above this block: it sits in the card that holds the form,
                  // below this one, and it is gray rather than amber - amber on this page is the
                  // warning treatment, and a count is not a warning.
                  leftBehind={
                    liveDestinations.length === 0
                      ? "none"
                      : liveDestinations.every((other) => cannotBePaidNow(other))
                        ? "unpayable"
                        : null
                  }
                  onArchived={() => {
                    queryClient.invalidateQueries({ queryKey: ["seller-payout-destinations"] });
                    queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
                    toast.success(
  "Destination archived. No new withdrawal can use it.",
);
                  }}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* One card: the available figure is the top of it and the two waits sit inline beneath a
          rule. Two equal columns rather than flex-wrap, so a longer caption cannot push the second
          wait onto its own row and change the card's height with the copy (row 1220). */}
      <div
        data-testid="balance-card"
        className="mt-6 rounded-2xl border border-gray-200 bg-white p-4 sm:p-5 shadow-sm"
      >
        <div>
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Wallet className="h-4 w-4" />
            Available balance
          </div>
          <div className="mt-2 text-3xl font-semibold tracking-tight text-gray-900">
            <span data-testid="available-balance-figure">
              {walletState === "reading" ||
              walletState === "paused" ||
              availableMinor === undefined
                ? "—"
                : `${formatEgp(availableMinor / 100)}${walletIsStale ? " as of the last read" : ""}`}
            </span>
          </div>
          {/* The dash above says only that there is no number, and it said it for three different
              facts: a read still in flight, a read paused with nothing behind it, and a read that
              answered and found nothing. The card was the one block on this page that left the
              reader to infer which, from the dash alone and from the neighbours that do name their
              state - so the state is named here, in a line rather than in the figure, because the
              figure's own type is the number's and a word set at that size changes the card's
              height at 390. Each arm is a different sentence: a settled absence is not a read that
              has not happened, and neither is the amount line's "Reading your balance…" repeated.

              Four arms, not three, and the fourth is the one this line used to get wrong. An answer
              that carries no `availableMinor` is not a balance of nothing: it is an answer with no
              figure in it, and `Number(undefined)` made it NaN, which the old guard read as "nothing
              is available to withdraw" - a statement about the seller's money drawn from a field
              nobody sent. The absence of a figure is a fact about the read, so it says that and
              nothing about the balance. The words "Nothing is available to withdraw" belonged to a
              settled zero, which is a figure the card can print, and a zero still prints as
              "0.00 EGP" with no line under it. */}
          {walletState === "reading" ? (
            <p className="mt-1 text-sm text-gray-500">Your balance is still being read.</p>
          ) : walletState === "paused" ? (
            <p className="mt-1 text-sm text-gray-500">
              Your balance has not been read yet. It is read again when the connection comes back.
            </p>
          ) : availableMinor === undefined || !Number.isFinite(availableMinor) ? (
            // Answered, but with no figure. Not the zero arm: nothing here read the balance, so
            // nothing here may say what it is - and nothing here re-reads it either. The wallet
            // query carries `retry: false`, this app's client turns off refetch on focus and on
            // mount, and the only refetch calls on this page follow a refusal or an action, so the
            // sentence sends the reader to the one thing that does read again: a reload.
            <p className="mt-1 text-sm text-gray-500">
              Your balance could not be read. Reload the page to read it again.
            </p>
          ) : null}
          {owedMinor > 0 ? (
            <p className="mt-2 text-sm leading-relaxed text-amber-700">
              {shortfallSentenceOf({ owedMinor, heldMinor, reservedMinor: refundReservedMinor })}
            </p>
          ) : null}
          {owedMinor > 0 ? null : refundReservedMinor > 0 ? (
            <p className="mt-2 text-sm leading-relaxed text-gray-600">
              {heldMinor > 0
                ? `${formatEgp((refundReservedMinor) / 100)} of your earnings is going back to buyers in refunds that have not finished processing, and ${formatEgp((heldMinor) / 100)} is on hold for an open case on one of your orders. Neither is part of the figure above.`
                : `${formatEgp((refundReservedMinor) / 100)} of your earnings is going back to buyers in refunds that have not finished processing. It is not part of the figure above.`}
            </p>
          ) : availableClause && !wallet.isPending ? (
            // The clause explains the figure by naming the bucket it does not include. With the read
            // in flight there is no figure and no buckets, and explainAvailable answers
            // `pendingReleaseUnread` for an absent pending-release amount - so the card said the amount
            // "could not be read just now" about a read that had not answered yet. Suppressed by the
            // query's status rather than by the emptiness of its data, like the three arms beside it.
            // It prints nothing rather than a waiting sentence: the figure above already shows its
            // dash, and "Reading your balance…" is what the amount line in the next card says, so a
            // second copy here would be one sentence twice in one card.
            <p className="mt-2 text-sm leading-relaxed text-gray-600">
              {availableClauseOf(
                availableClause.bucket,
                "amountMinor" in availableClause
                  ? formatEgp((availableClause.amountMinor) / 100)
                  : "",
              )}
            </p>
          ) : null}
          {wallet.data?.caveat ? (
            <p className="mt-3 flex gap-2 text-xs leading-relaxed text-gray-500">
              <Info className="mt-0.5 h-4 w-4 flex-none text-gray-400" />
              {wallet.data.caveat}
            </p>
          ) : null}
        </div>
        <div className="mt-4 border-t border-gray-100 pt-4">
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Clock3 className="h-4 w-4" />
            Waiting on us
          </div>
          {wallet.isPending ? (
            <div className="mt-2 text-xl font-semibold tracking-tight text-gray-900">—</div>
          ) : waits.length === 0 ? (
            <p className="mt-2 text-sm leading-relaxed text-gray-600">
              Nothing of yours is waiting on us.
            </p>
          ) : (
            <dl className="mt-2 grid grid-cols-1 gap-4 min-[360px]:grid-cols-2">
              {waits.map((wait) => (
                <div key={wait.key}>
                  <dt className="text-xs text-gray-500">{wait.label}</dt>
                  <dd className="text-xl font-semibold tracking-tight text-gray-900">
                    {formatEgp(wait.amountMinor / 100)}
                  </dd>
                  <dd className="mt-0.5 text-xs leading-relaxed text-gray-500">{wait.caption}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>

      <div className="mt-4 rounded-2xl border border-gray-200 bg-white p-4 sm:p-5 shadow-sm">
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <Receipt className="h-4 w-4" />
          Money movements
        </div>
        {wallet.isPending ? (
          // The arm the balance block above has had all along, and this one did not: the
          // statement is empty while the read that fills it has not answered, so the empty
          // sentence below was a claim about the seller's money made without the data that
          // would settle it. Chosen by the query's status, never by the emptiness of its data -
          // an empty list means "nothing moved" only once the read has come back.
          <p className="mt-3 text-sm leading-relaxed text-gray-600">Reading your money movements…</p>
        ) : statementRows.length === 0 ? (
          <p className="mt-3 text-sm leading-relaxed text-gray-600">
            Nothing has moved yet. An order shows up here once its money is yours, and a payout
            once it has left.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-gray-100">
            {statementRows.map((row, index) => {
              const note = statementNoteOf(row);
              return (
                <li
                  key={`${String(row.at ?? "")}-${String(row.orderId ?? "")}-${index}`}
                  className="flex items-baseline justify-between gap-4 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm text-gray-900">{statementLabelOf(row.type)}</p>
                    <p className="mt-0.5 text-xs text-gray-500">
                      {pageDayOf(row.at)}
                      {note ? ` · ${note}` : ""}
                    </p>
                  </div>
                  <span className={`flex-none text-sm font-medium ${statementToneOf(row)}`}>
                    {statementAmountOf(row, currency)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-3 text-xs text-gray-500">
          The last 50 movements behind the figures above, newest first.
        </p>
      </div>

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white p-4 sm:p-6 shadow-sm">
        <div className="flex items-center gap-2">
          <Banknote className="h-5 w-5 text-gray-400" />
          <h2 className="text-base font-semibold text-gray-900">Ask for money</h2>
        </div>

        {!open && wallet.isSuccess ? (
          // Gated on the wallet having landed, not only on the gate: before it does, the figure
          // above is drawn as an em dash, and a money panel should not state a rule beside a
          // placeholder that is not a number yet.
          <div className="mt-4 flex items-start gap-3 rounded-xl bg-gray-50 p-4 text-sm text-gray-600 ring-1 ring-gray-200">
            <Lock className="mt-0.5 h-4 w-4 flex-none text-gray-400" />
            {/* This panel's own sentence, not the route's refusal. It said "the button below turns
                on the day payouts open" and there is no such day: the gate is a constant with
                nothing in the tree that turns it on. The refusal's own words belong in the
                refusal - see CLOSED_PANEL_SENTENCE for why they cannot stand here. */}
            <p>{CLOSED_PANEL_SENTENCE}</p>
          </div>
        ) : null}

        {/* One column until lg. At sm the card is about 440 wide, so two columns left the picker
            half of it and a destination read "Vodafone Cash - 56" with the last two digits gone -
            the picker is the field that has to fit a name and a mask. The account name sits under
            it until there is room for both, and from lg the pair is side by side as before.

            From xl the two tracks are sized rather than halved. The pair's track is `auto`, so it
            is the width of the pair's own content and cannot be a number that was right once: the
            two equal tracks it replaces gave the pair 443px at 1280 for a 441px pair - two pixels
            of slack - so any longer label or destination name wrapped the archive control onto a
            line of its own. The amount's track is minmax(240px, 1fr), and 240 is the amount
            field's floor on the field's own contents rather than on this row's arithmetic:
            "1,000,000.00" is twelve characters at 14px, about 96, plus the input's 24 of padding
            and "EGP" with its 24, about 54 - roughly 174 - and 240 keeps the caret and a
            half-typed entry visible at the end of a seven-figure number.

            The failure mode is bounded and it is a shape this page already has: an auto track's
            minimum is its widest single control, not the sum of them, so when the card cannot give
            the pair its full width the pair's flex row wraps inside its own column - the stacking
            the 1024 layout shows, one level in. The amount never goes below 240, and nothing
            overflows the card. */}
        <div
          data-testid="payout-destination-grid"
          className="mt-5 grid gap-4 lg:grid-cols-2 xl:grid-cols-[minmax(240px,1fr)_auto]"
        >
          {/* One cell for the picker and every line about it: a state span that is a grid item
              takes a cell of its own and pushes the links and the amount one place along. */}
          <div className="block lg:col-span-2">
            <label className="block">
              <span className="text-sm font-medium text-gray-700">
              Where to send it
              {listIsMixed ? (
                <span className="font-normal text-gray-500">
                  {" "}· {cannotBePaidDestinations} of {liveDestinations.length} cannot be paid yet
                </span>
              ) : null}
            </span>
            <select
              ref={pickerRef}
              className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 shadow-sm focus:border-gray-900 focus:outline-none"
              value={selected}
              onChange={(event) => setDestinationId(event.target.value)}
              disabled={!open || liveDestinations.length === 0}
            >
              {liveDestinations.length === 0 ? (
                <option value="">
                  {destinations.isPending
                    ? // Same rule as the movements block: the picker's only option used to name a
                      // state of the seller's shop while the read that would settle it was still
                      // in flight, and "Add a payout destination first" is an instruction to go and
                      // do something on the strength of an answer that had not arrived.
                      "Checking your payout destinations…"
                    : savedDestinations.length === 0
                    ? hasArchivedDestination
                      ? // 28 characters, inside the 32 this box was measured at: the same select
                        // sets "No destination can receive money" (32) at 240px in a text box
                        // that measures 300 at 390 and 270 at 360, so this arm is measured against
                        // that budget rather than written to fit an idea. The wrapping line under the field carries the
                        // requests sentence, because two lines under one picker is a lot of text
                        // for a state where the seller has one thing to do.
                        "Your destination is archived"
                      : "Add a payout destination first"
                    : // Short enough to survive a native select at 390: the option is the one
                      // place on this screen that cannot wrap, and the long form was clipped
                      // mid-word. Why a rail cannot receive money is stated in the amber block
                      // above, which does wrap.
                      // Measured: the select's text box is 300 wide at 390 and 270 at 360, "No
                      // destination can receive money right now" sets 310px and clipped mid-word,
                      // and this sets 240px. The words are the ruling's, minus the tail it could
                      // not fit.
                      "No destination can receive money"}
                </option>
              ) : null}
              {/* The identity only: the two states are the amber lines under the field, and
                  the half-width column ellipsised them mid-word ("... cannot be paid yet · not
                  check") at both 1024 and 1440. Any suffix returns at some width - so the state
                  rides on optgroup headings, which a select draws as rows of their own and cannot
                  clip, and only on a mixed list: when every row can be paid, or none can, there is
                  nothing to separate. */}
              {listIsMixed ? (
                <>
                  <optgroup label="Can be paid now">
                    {payableDestinations.map((row) => (
                      <option key={row.id} value={row.id}>
                        {optionLabelOf(row)}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Cannot be paid yet">
                    {blockedDestinations.map((row) => (
                      <option key={row.id} value={row.id}>
                        {optionLabelOf(row)}
                      </option>
                    ))}
                  </optgroup>
                </>
              ) : (
                liveDestinations.map((row) => (
                  <option key={row.id} value={row.id}>
                    {optionLabelOf(row)}
                  </option>
                ))
              )}
            </select>
          </label>
          {/* Only in the archived empty state, and only with a request in hand: the second clause
              points at the request list below, so with an empty list it would point at nothing.
              Muted rather than amber - this says where money already asked for stands, and amber on
              this page is the warning treatment. */}
          {savedDestinations.length === 0 && hasArchivedDestination && (requests.data ?? []).length > 0 ? (
            <span className="mt-1 block text-xs text-gray-500">
              Requests you already made keep the destination they were made to, and each one below
              shows where it stands.
            </span>
          ) : null}
          {/* The account name the money would go to, and the wait when nobody has checked it
                yet. Stated here, before the request is made, because the alternative is the
                seller finding out when an admin cannot approve it. */}
            {selectedDestination?.holderName ? (
              <span className="mt-1 block text-xs text-gray-500">
                Account name: {selectedDestination.holderName}
              </span>
            ) : null}
            {/* Only with a destination in hand: the wait is a sentence about an account, and
                with nothing selected there is no account to describe. Left ungated it printed
                "this account has not been checked yet" over a select that said no destination
                could receive money, which asserts an account the seller does not have.

                Not gated on `open`, though: the state of the account is a fact about the
                account, not about whether withdrawals are open today. While the panel is
                closed this was the only line that said an address had not been checked, and
                gating it here meant a seller read "Vodafone Cash · •••• 2222" and nothing
                else - the suffix that used to say it was removed from the option because it
                was ellipsised. */}
            {selectedDestination && waitIsWhatHoldsTheMoney && destinationWait ? (
              <span className="mt-1 block text-xs text-amber-700">{destinationWait}</span>
            ) : null}
            {/* A destination added or changed today cannot be paid yet, and the seller reads
                that here rather than as a 400 after typing an amount. The wait is the request
                route's own sentence, and the hour it opens is printed beside it: "cannot be
                paid yet" with no time is a fact the seller can do nothing with.

                Ungated on `open` for the same reason as the line above: the cooling clock runs
                whether or not the panel is open, and a seller waiting for it is exactly who
                needs to read when it ends. */}
            {selectedDestination && selectedCooling ? (
              <span className="mt-1 block text-xs text-amber-700">{selectedCooling}</span>
            ) : null}
            {/* A rail we have no account on yet: offered, because the address is kept for the
                day it opens, and never dressed as ready. The reason is the endpoint's own
                sentence, and the second half is the way out of it - a destination that can be
                paid today, or waiting. Without it the seller chooses this one, types an
                amount, and meets the refusal as a 409 from a screen that never said so. */}
            {selectedCannotBePaid ? (
              <span className="mt-1 block text-xs text-amber-700">
                {selectedDestination?.capability?.reason ?? "This destination cannot be paid yet."}{" "}
                {anotherCanBePaid
                  ? "Choose a destination that can be paid today, or wait until this one opens."
                  : "None of your saved destinations can be paid yet; each address is kept for when its rail opens."}
              </span>
            ) : null}
            {/* When the money is final on the chosen rail, and where that number comes from.
                A window is a promise, so the source is printed beside it rather than left in
                the module that states it: a seller choosing where their money goes is entitled
                to read the same page the number was read from. The sentence is printed even
                when there is no window, because the alternative - silence - reads as a screen
                that forgot to say, and the endpoint already composed the honest answer. */}
            {selectedSettlement ? (
              <span className="mt-1 block text-xs text-gray-600">{selectedSettlement}</span>
            ) : null}
            {selectedSettlementSource ? (
              <span className="mt-0.5 block text-xs text-gray-500">
                Source: {selectedSettlementSource}
              </span>
            ) : null}
          </div>
          {addingDestination ? (
            <div className="sm:col-span-2 rounded-xl border border-gray-200 bg-gray-50 p-4">
              <PayoutDestinationForm
                onCancel={() => setAddingDestination(false)}
                onSaved={() => {
                  // Re-read rather than render the 201 body: a create asking to be the default
                  // can be cleared by a concurrent one, so the body is stale on arrival.
                  queryClient.invalidateQueries({ queryKey: ["seller-payout-destinations"] });
                  queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
                  setAddingDestination(false);
                  toast.success("Destination saved. It can be paid after the waiting period.");
                }}
              />
            </div>
          ) : null}

          <label className="block">
            <span className="text-sm font-medium text-gray-700">How much</span>
            <div className="mt-1 flex items-center rounded-xl border border-gray-300 bg-white shadow-sm focus-within:border-gray-900">
              <input
                className="w-full rounded-xl px-3 py-2.5 text-sm text-gray-900 focus:outline-none disabled:cursor-not-allowed disabled:bg-gray-50 disabled:text-gray-400"
                inputMode="decimal"
                placeholder="0.00"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                // The picker above says there is nowhere to send the money, and the button below is
                // dead on the same fact. A field that still takes a figure is then the only control
                // in the card that responds, so it invites a request this card cannot make. The same
                // condition as the picker's empty arm, so the two cannot disagree about whether
                // there is anywhere to send money.
                disabled={!open || liveDestinations.length === 0}
              />
              <span className="px-3 text-sm text-gray-500">{currency}</span>
            </div>
            <span className={`mt-1 block text-xs ${tooMuch || belowMinimum ? "text-rose-600" : "text-gray-500"}`}>
              {wallet.isPending
                ? // In flight is not failed, and it is not closed either. The block says what it is
                  // doing; the sentences below are kept for the states they name. On master this line
                  // printed "You can enter an amount once withdrawals open." while the read that
                  // would settle the gate had not answered - the gate stated as closed by a read that
                  // had not come back.
                  "Reading your balance…"
                : !open
                ? "You can enter an amount once withdrawals open."
                : liveDestinations.length === 0
                  ? // No destination can receive money, so nothing is quoted: not a ceiling, and not
                    // a zero either. The sentence this replaces told a seller to "choose where the
                    // money should go" over a picker whose only option is the empty one, and said
                    // "right now" about a state that lasts until they add a rail. That option has two
                    // arms - "Add a payout destination first" when nothing is saved, above, and "No
                    // destination can receive money" when every saved destination is retired - and
                    // this line is suppressed over both, because neither can send anything. The
                    // amount the headline prints is the balance; this line is the offer, and there
                    // is no offer to make.
                    null
                  : ceiling.binding === "cooling"
                  ? // The reason and the hour are already stated under the destination field, in
                    // the request route's own words. Repeating that paragraph here would print the
                    // same refusal twice on one screen; what belongs beside the amount is that
                    // there is nothing to ask for on this destination yet.
                    "Nothing can be asked for on this destination yet."
                  : ceiling.ceilingMinor <= 0
                    ? ceiling.sentence
                    : belowMinimum
                    ? minimumSentence
                    : tooMuch
                    ? ceiling.refusal
                    : // The floor is said before it is refused: a seller who types 100.00 on a
                      // channel whose smallest payout is 112.00 should have read that figure
                      // somewhere on the screen rather than learning it from a dead button.
                      // The floor is only appended when the module has one. A rail the wallet
                      // rules do not price returns `minimumMinor: 0`, and the append printed "The
                      // smallest payout on this channel is 0.00 EGP" - a limit the server does not
                      // have, since the request route skips the per-channel minimum for exactly
                      // that rail.
                      ceiling.minimumMinor > 0
                        ? `${ceiling.sentence} ${minimumSentence}`
                        : ceiling.sentence}
            </span>
          </label>
          {/* The two destination controls share one cell, under the picker and beside the
              amount: a link in a grid cell of its own put the pair on separate rows and
              pushed the amount into the right column, which is the same fault one level
              down from the state lines. */}
          {/* From lg the card is two columns and the right one is 315 wide at 1024: the two
              controls measure 350 together with their gap, so they wrapped and stacked. They
              take the whole row under the amount until xl, where the right cell is wide enough
              for them to sit side by side again. */}
          <div className="flex flex-wrap items-center gap-4 lg:col-span-2 xl:col-span-1">
            {!addingDestination ? (
                <button
                  type="button"
                  onClick={() => setAddingDestination(true)}
                  className="mt-2 block w-fit text-left text-sm font-medium text-gray-900 underline"
                >
                  {/* One label in every state, because the label was counting the seller's
                      destinations off a read that may not have answered. While that read was in
                      flight the list was empty for a reason that is not "you have none", so a
                      seller with three destinations read the wording written for a seller with
                      none - directly beside a picker that said "Checking your payout
                      destinations…" and an amount field that was disabled for the same
                      unarrived fact. The count is not this control's to make.
                      It drops the count rather than gaining a waiting arm: a third wording for
                      one action is one sentence too many, and hiding the button until the read
                      lands would take the card's only working control away for the length of a
                      slow or retrying read - a seller who cannot add a rail because a different
                      read is slow has the worse problem. "Add a payout destination" is true of
                      an account with none and of an account with three; which of those it is,
                      the picker beside it already lists. */}
                  Add a payout destination
                </button>
              ) : null}
            {/* Archiving lives beside the picker, because that is where the seller sees the row
                they are choosing. It is a two-step control: the confirmation names the rail and
                says what archiving does not do, so the 409 about an unfinished withdrawal is not
                the first time the seller hears about one.
                Keyed by the row, because the confirmation and any refusal it is showing belong to
                the destination it names: changing the picker closes the panel rather than
                carrying an open confirmation - and a refusal about another row's unfinished
                withdrawal - onto a destination that has neither. */}
            {selectedDestination && !addingDestination ? (
              <PayoutDestinationArchive
                key={selectedDestination.id}
                destinationId={selectedDestination.id}
                // Not the picker's fitted string, for the reason the other archive control above
                // gives: this is the step that cannot be undone, and the cut the select needs is a
                // cost with no benefit in a paragraph that wraps.
                label={destinationIdentityFullOf(selectedDestination)}
                railName={destinationNameOf(selectedDestination.type)}
                // The last one that can receive money: no other live row is left in the server's
                // own list. Every other row on this page is either the one being archived or one
                // that is already out of the list. The second arm is every shape where the rows
                // left cannot be paid yet - a rail waiting on its account, or one inside its
                // cooling window. It is cannotBePaidNow, the predicate the count on the field's
                // own label above this picker counts, so the two cannot disagree about whether a
                // rail can be paid. That line is gray, not amber: the amber sentences are the ones
                // under the field, and they appear only for the row that is selected.
                leftBehind={
                  otherLiveDestinations.length === 0
                    ? "none"
                    : otherLiveDestinations.every((other) => cannotBePaidNow(other))
                      ? "unpayable"
                      : null
                }
                onArchived={() => {
                  // Same rule as the create form: re-read rather than render the 200 body.
                  queryClient.invalidateQueries({ queryKey: ["seller-payout-destinations"] });
                  queryClient.invalidateQueries({ queryKey: SELLER_WALLET_QUERY_KEY });
                  setDestinationId("");
                  toast.success(
  "Destination archived. No new withdrawal can use it.",
);
                }}
              />
            ) : null}
          </div>
        </div>

        <div className="mt-5 flex items-center justify-end">
          <button
            type="button"
            className="inline-flex items-center gap-2 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-40"
            disabled={!open || !selected || selectedCannotBePaid || amountMinor <= 0 || tooMuch || belowMinimum || ceiling.ceilingMinor <= 0 || ask.isPending}
            onClick={() => ask.mutate()}
          >
            <ArrowUpRight className="h-4 w-4" />
            {ask.isPending ? "Sending…" : "Request withdrawal"}
          </button>
        </div>
      </div>

      <div className="mt-6 rounded-2xl border border-gray-200 bg-white shadow-sm">
        <div className="flex items-center justify-between px-4 py-4 md:px-6">
          <h2 className="text-base font-semibold text-gray-900">Your requests</h2>
          <span className="text-xs text-gray-500">Newest first</span>
        </div>
        <div className="md:overflow-x-auto">
          <table className="block w-full text-sm md:table">
            <thead className="hidden md:table-header-group">
              <tr className="border-y border-gray-100 bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="px-6 py-3 font-medium">Asked</th>
                <th className="px-6 py-3 font-medium">Amount</th>
                <th className="px-6 py-3 font-medium">To</th>
                <th className="px-6 py-3 font-medium">Status</th>
                <th className="px-6 py-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="block md:table-row-group">
              {requestsState === "reading" ? (
                <tr>
                  <td className="block px-4 py-6 text-gray-500 md:table-cell md:px-6" colSpan={5}>
                    Loading your requests…
                  </td>
                </tr>
              ) : null}
              {requestsState === "paused" ? (
                <tr>
                  <td className="block px-4 py-10 text-center text-gray-500 md:table-cell md:px-6" colSpan={5}>
                    Your requests have not been read yet. Nothing has gone wrong with them: the
                    request is waiting for a connection, and the list will appear when one returns.
                  </td>
                </tr>
              ) : null}
              {requestsState === "empty" ? (
                <tr>
                  <td className="block px-4 py-10 text-center text-gray-500 md:table-cell md:px-6" colSpan={5}>
                    Nothing yet. The first request you send shows up here.
                  </td>
                </tr>
              ) : null}
              {(requests.data ?? []).map((row) => {
                // An approved request whose pay attempt was refused is not the same
                // thing as an approval waiting to be sent, and the chip is what a seller
                // reads first. It says what happened rather than what the status field
                // still says, because the request keeps its approved status.
                // A row the rail settled short is not a row still waiting on anything: the
                // money moved and less arrived than was asked for. The status field says
                // "paid" either way, and the word "Paid" over a figure smaller than the one
                // requested is the reading that made a short settlement look like a hold. The
                // label says which of the two it is; "short" is the word the balance card
                // above already uses for the same fact, so the row and the card agree.
                //
                // The class is the shipped emerald from STATUS.paid, not a new one and not
                // amber: "Waiting" is amber in this column and means nobody has decided yet.
                // A settled-short payout is decided and the money moved, so painting it the
                // waiting colour would put two opposite meanings on one signal the seller
                // scans for. The amount cell carries the figures; this carries the outcome.
                // "Did not pay" is decided and came back from the rail, which is the opposite
                // of what amber says in this column: "Waiting" is amber and means nobody has
                // decided yet. It shipped in exactly that amber, so the column carried two
                // opposite meanings in the one place a seller looks first. It wears the shipped
                // failed treatment instead - the same fact under the name the row's own status
                // already uses - so no fourth colour enters the page.
                const chip =
                  row.status === "approved" && row.payRefusedAt
                    ? {
                        label: "Did not pay",
                        className: STATUS.failed.className,
                      }
                    : row.status === "paid" &&
                        row.settledMinor != null &&
                        row.settledMinor < row.amountMinor
                      ? { label: "Paid short", className: STATUS.paid.className }
                      : (STATUS[row.status] ?? {
                          label: row.status,
                          className: "bg-gray-100 text-gray-600 ring-gray-200",
                        });
                // What this row tells the seller about when the money lands. Only an approval that
                // has been neither paid nor refused carries one: a paid row says what arrived and a
                // refused row says why it did not, and a promise beside either would be a second
                // answer to a question already answered.
                const promise =
                  row.status === "approved" && !row.payRefusedAt ? promiseLine(row, today) : null;
                return (
                  <React.Fragment key={row.id}>
                  <tr className="flex flex-col border-b border-gray-50 px-4 py-4 last:border-0 md:table-row md:px-0 md:py-0">
                    <td className="block px-0 py-1 text-gray-600 md:table-cell md:px-6 md:py-4">
                      <span className="block text-xs uppercase tracking-wide text-gray-400 md:hidden">
                        Asked
                      </span>
                      {when(row.requestedAt)}
                    </td>
                    <td className="order-first block px-0 py-1 font-medium text-gray-900 md:order-none md:table-cell md:px-6 md:py-4">
                      <span className="block text-xs uppercase tracking-wide text-gray-400 md:hidden">
                        Amount
                      </span>
                      {/* A paid row prints what arrived. When the rail settled a different
                          figure from the one asked for, the requested figure sits beside it
                          rather than in its place: the seller's statement is on this page, and
                          the row above it may not disagree with it. */}
                      {row.status === "paid" &&
                      row.settledMinor != null &&
                      row.settledMinor !== row.amountMinor ? (
                        <>
                          {formatEgp((row.settledMinor) / 100)}
                          <span
                            data-testid="row-subline"
                            className="mt-0.5 block text-xs font-normal text-gray-500"
                          >
                            {/* "requested", not "paid": with the verb on the larger figure the
                                fast read is that 450 was paid, and the number above says 400.
                                The row can see only its own two amounts, so it says that and no
                                more - the balance is the card above's to state, because that
                                card is the only thing here that can read it.

                                Which sentence it says follows the direction, not just the
                                difference. Subtracting the settled figure from the requested one
                                and printing the result said a negative amount was not paid out
                                when the rail sent more than was asked for: a settlement of
                                305.00 against 300.00 read "-5.00 EGP was not paid out", because
                                formatEgp keeps the sign. Which way a row differs is decided at
                                render, as a defence rather than a fix: the pay arm of
                                seller-withdrawal-decision.ts refuses a missing settled figure
                                (:252-261, 400) and a figure above the request (:262-268, 409),
                                and the wallet-balance guard at withdrawal-decide.ts:147 runs
                                after that cap, so every row that path can write lands below or
                                exactly on the request. The direction split is here so the rule is
                                stated where a later edit can see it and cannot widen, and so a row
                                arriving from a manual correction, a future writer or a restored
                                backup cannot print a negative sentence. */}
                            of {formatEgp((row.amountMinor) / 100)} requested ·{" "}
                            {row.settledMinor < row.amountMinor ? (
                              // The amber sits on the remainder alone. It is the figure the
                              // seller is looking for - what did not arrive - and the requested
                              // amount before it is context, not news, so it stays in the gray
                              // the rest of the sub-line uses. The amber clears AA on white at
                              // 5.02:1; the settled figure above it is gray-900, a different
                              // colour at a different ratio.
                              <span data-testid="chip-remainder" className="font-medium text-amber-700">
                                {formatEgp((row.amountMinor - row.settledMinor) / 100)} was not
                                paid out
                              </span>
                            ) : (
                              <>{formatEgp((row.settledMinor - row.amountMinor) / 100)} more than you asked for</>
                            )}
                          </span>
                        </>
                      ) : (
                        formatEgp((row.amountMinor) / 100)
                      )}
                    </td>
                    <td className="block px-0 py-1 text-gray-600 md:table-cell md:px-6 md:py-4">
                      <span className="block text-xs uppercase tracking-wide text-gray-400 md:hidden">
                        To
                      </span>
                      {/* The rail and the account, the way the picker names them. The row
                          stores the masked account and the type it was sent to, so a seller
                          reading their own history can tell which destination took the money -
                          "•••• 5678" alone names nothing. A type this build no longer knows
                          still reads as words through destinationNameOf, and the stored masked
                          value is kept beside it, because that is the only truth left for a
                          rail the product has retired. */}
                      {row.methodType
                        ? `${destinationNameOf(row.methodType)} · ${requestMaskWithoutRail(row.methodType, row.methodMasked) || "—"}`
                        : (row.methodMasked ?? "—")}
                    </td>
                    <td className="block px-0 py-1 md:table-cell md:px-6 md:py-4">
                      <span className="block text-xs uppercase tracking-wide text-gray-400 md:hidden">
                        Status
                      </span>
                      <span
                        data-testid="settlement-chip"
                        className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${chip.className}`}
                        // The note is the seller's own copy of a decision that went against
                        // them, printed under the chip for a declined or a failed row. On a
                        // paid row it is the admin's account of how the money moved - written
                        // for the record, and required on a retired rail - so it is not the
                        // seller's to read on hover.
                        title={
                          row.status === "declined" || row.status === "failed"
                            ? (row.decisionNote ?? undefined)
                            : undefined
                        }
                      >
                        {chip.label}
                      </span>
                      {row.status === "declined" && row.decisionNote ? (
                        <p className="mt-1 max-w-xs text-xs text-gray-500">{row.decisionNote}</p>
                      ) : null}
                      {row.status === "failed" ? (
                        <p className="mt-1 max-w-xs text-xs text-gray-500">
                          {row.decisionNote ?? "The bank sent the transfer back."}
                        </p>
                      ) : null}
                      {promise ? (
                        <p
                          className={`mt-1 max-w-xs text-xs ${
                            promise.overdue ? "font-medium text-amber-700" : "text-gray-500"
                          }`}
                        >
                          {promise.text}
                        </p>
                      ) : null}
                      {/* What a paid seller needs to match the money to their own wallet or
                          bank: when it went and the rail's reference. The endpoint has sent
                          both all along and nothing showed them, so "Paid" was a word with
                          nothing behind it. */}
                      {row.status === "paid" && (row.settledAt || row.payoutReference) ? (
                        <p className="mt-1 max-w-xs text-xs text-gray-500">
                          {[
                            // The pill beside this already says Paid, so the line starts at the
                            // date - and it reads the day through pageDayOf, the same reader the
                            // movements card uses, so one payout cannot show two different days.
                            row.settledAt ? pageDayOf(row.settledAt) : null,
                            row.payoutReference ? `Reference ${row.payoutReference}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      ) : null}
                    </td>
                    {/* A labelled line whose whole content is a dash is clutter on a phone and
                        invites the question of what is missing, so at narrow width the cell only
                        exists when there is something to press. The desktop column keeps its dash:
                        a table cell has to be filled, a stacked line does not. */}
                    <td
                      className={`${
                        row.status === "pending" ? "block" : "hidden"
                      } px-0 py-1 md:table-cell md:px-6 md:py-4 md:text-right`}
                    >
                      <span className="block text-xs uppercase tracking-wide text-gray-400 md:hidden">
                        Action
                      </span>
                      {row.status === "pending" ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-600 ring-1 ring-gray-200 transition hover:bg-gray-50 disabled:opacity-40"
                          onClick={() => cancel.mutate({ id: row.id, amountMinor: Number(row.amountMinor ?? 0) })}
                          disabled={cancel.isPending}
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      ) : (
                        <span className="hidden text-xs text-gray-400 md:inline">—</span>
                      )}
                    </td>
                  </tr>
                  {row.status === "approved" && row.payRefusedAt ? (
                    // The sentence gets its own full-width row: inside the status cell it
                    // squeezed the amount column until "4,500.00 EGP" wrapped to two lines,
                    // which is the crowding this is supposed to avoid.
                    <tr className="block border-b border-gray-50 px-4 pb-3 last:border-0 md:table-row md:px-0 md:pb-0">
                      <td colSpan={5} className="block px-0 text-xs leading-relaxed text-amber-700 md:table-cell md:px-6 md:pb-4">
                        <span className="block max-w-2xl">
                          The wallet did not hold enough to cover this payout when we tried to
                          send it. It stays approved and the amount stays set aside, and it can
                          be paid once the balance covers it.
                        </span>
                      </td>
                    </tr>
                  ) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default WithdrawalsPage;
