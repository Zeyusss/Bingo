// The words a case is described in, in one place.
//
// Two screens read the same case: the queue at /dashboard/cases and the panel on the
// order page. A state, a type or a clock that reads "Waiting on the seller" on one
// screen and "awaiting seller" on the other is the same fact spelled two ways, and an
// admin who works both screens has to translate. So the maps live here, and neither
// screen carries its own copy.

import type { OrderEventActor } from "@packages/utils/order-state";
import { formatEgp } from "@packages/utils/currency";

/**
 * The two states a case that is not decided yet can be in. A case that is decided or
 * closed is not work, and the queue asks the route for exactly these.
 */
export const UNDECIDED_CASE_STATES = ["open", "awaiting_seller"] as const;

/**
 * Whether a row is a case the queue should draw.
 *
 * The route already answers only these two states, and the request asks for them by
 * name. This is the second gate, because the request and the answer are two facts: a
 * case decided between the page being served and being read would still arrive, and a
 * row that says "decided" in a list headed "undecided" costs an admin a second look.
 */
export const isUndecidedCase = (row: {
  status?: string | null;
  decidedAt?: string | null;
}): boolean =>
  !row.decidedAt &&
  (UNDECIDED_CASE_STATES as readonly string[]).includes(String(row.status ?? ""));

/** The case state in words a person working the queue reads, not the database's. */
export const caseStateWord = (status?: string | null): string => {
  if (status === "open") return "Open, with the admin";
  if (status === "awaiting_seller") return "Waiting on the seller";
  if (status === "decided") return "Decided";
  if (status === "closed") return "Closed";
  if (!status) return "No state recorded";
  return status.replace(/_/g, " ");
};

/** What the buyer says went wrong. */
export const caseTypeWord = (type?: string | null): string => {
  if (type === "not_received") return "Never arrived";
  if (type === "damaged") return "Arrived damaged";
  if (type === "not_as_described") return "Not as described";
  if (type === "other") return "Something else";
  return type ? type.replace(/_/g, " ") : "Not recorded";
};

/** A span in the words the queue uses, for a time that has not come yet. */
export const dueIn = (stamp?: string | null): string => {
  if (!stamp) return "none";
  const at = new Date(stamp).getTime();
  if (!Number.isFinite(at)) return "none";
  const minutes = Math.max(1, Math.floor((at - Date.now()) / 60_000));
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  // The same family the rest of the queue prints: "2 d 11 h", and "8 d" once the
  // days are all that matter. "1 d" for a deadline 23 hours away drops the half of
  // it a person is deciding whether to chase today.
  const days = Math.floor(hours / 24);
  if (days >= 7) return `${days} d`;
  const rest = hours - days * 24;
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
};

/** "3 days ago", "just now": how long ago a stamp was. */
export const ago = (stamp?: string | null): string => {
  if (!stamp) return "not recorded";
  const at = new Date(stamp).getTime();
  if (!Number.isFinite(at)) return "not recorded";
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
};

/**
 * Whether the seller has answered, which is the fact that says whose turn it is.
 *
 * `sellerMessagedAt` is deliberately not an answer: a message moves nothing, so a row
 * that said "answered" over it would tell an admin the seller's clock had stopped when
 * it is still running (prisma/schema.prisma, order_cases).
 */
export const sellerAnsweredCell = (row: {
  sellerAnsweredAt?: string | null;
  sellerMessagedAt?: string | null;
}): string => {
  if (row.sellerAnsweredAt) return `Answered ${ago(row.sellerAnsweredAt)}`;
  if (row.sellerMessagedAt) return `Wrote in ${ago(row.sellerMessagedAt)}, no answer`;
  // Not "Not yet": under a column headed Seller that reads as "there is no seller".
  // The cell answers one question, and it is whether the seller has answered.
  return "No answer yet";
};

/**
 * The freeze, when there is something worth saying about it.
 *
 * Empty on an ordinary row. A case whose order is frozen, and a case whose order carries
 * no mark at all, both have nothing here a person needs: the money side of a case is the
 * order's, and a column that said "frozen" on every row is a column nobody reads.
 *
 * The one state that earns a sentence is a case that can never take its mark because the
 * order's mark names another case. "Held by case <id>" and not "by another open case": the
 * mark is transiently stale after a reconcile repairs it, so the sentence may not claim
 * the holding case is open - a sentence that cannot be wrong beats one that is checked. It cannot be decided (the sweep's decide page asks
 * for the case's own freeze), it holds no mark so nothing releases it, and until this
 * cell existed no screen and no log said so - a money path that quietly does nothing.
 */
export const caseFreezeCell = (row: { heldByAnotherCaseId?: string | null }): string =>
  row.heldByAnotherCaseId ? `Held by case ${row.heldByAnotherCaseId}` : "";

/**
 * The seller's clock, in the words that say whose turn it is: a deadline still to
 * come, one that has already run out, or no request sent at all.
 */
export const sellerClockCell = (row: {
  adminRequestAt?: string | null;
  adminRequestDueAt?: string | null;
}): string => {
  if (!row.adminRequestDueAt) {
    return row.adminRequestAt ? "Requested, no deadline recorded" : "No request sent yet";
  }
  const due = new Date(row.adminRequestDueAt).getTime();
  if (!Number.isFinite(due)) return "No deadline recorded";
  return due > Date.now()
    ? `Seller has ${dueIn(row.adminRequestDueAt)} left`
    : `Ran out ${ago(row.adminRequestDueAt)}`;
};

/**
 * One line of the case's own log, in words.
 *
 * The kinds are the ones prisma/schema.prisma lists for case_events. An unrecognised
 * kind prints itself with its underscores opened out rather than as a blank: a log
 * entry nobody has written copy for yet is still a thing that happened, and hiding it
 * would leave a case with a gap in its history and no sign of one.
 */
export const eventWords = (
  kind?: string | null,
  event?: RefundAttributedEvent | null,
): string => {
  switch (kind) {
    case "opened":
      return "Case opened";
    case "admin_requested":
      return "The admin asked the seller for an answer";
    case "seller_answered":
      return "The seller answered";
    case "decision":
      return "Decision recorded";
    case "auto_decision":
      return "Decided by the automatic sweep";
    case "escalated":
      return "Handed to an admin";
    case "refund_issued":
      return "Refund sent to the payment provider";
    case "refund_failed":
      return "The refund failed at the payment provider";
    case "refund_unverified":
      // The provider never answered - a timeout, a lost connection, an error - so nothing here
      // may say the refund failed. The order service writes this kind for exactly that case.
      return "The provider could not be read, so whether the refund went through is unknown";
    case "refund_attributed":
      // One action name carries both directions, so the kind alone cannot say which
      // happened: a set writes the figure where the row recorded none, and a clear
      // writes the figure to nothing. The metadata says which, and an event written
      // before the metadata existed says neither, so it keeps the neutral sentence
      // rather than being guessed into a direction.
      return refundAttributedWords(event);
    case "refund_over_total":
      return "A refund would have gone over the order total";
    case "refund_settled":
      return "Refund settled";
    case "reservation_release_skipped":
      return "The stock release was skipped";
    case "reopened":
      return "Case reopened";
    case "closed":
      return "Case closed";
    case "reassigned":
      return "Handed to another admin";
    case "release_recorded":
      return "The funds release was recorded";
    case "completion_refused":
      return "The order could not be completed";
    // The buyer's own sentence on a case they already had. It is not a status change and
    // nothing acts on it automatically, so the line says who wrote it and nothing more -
    // an operator reads the note itself for what it says.
    case "buyer_note":
      return "The buyer added a note";
    default:
      return kind ? kind.replace(/_/g, " ") : "An entry with no kind";
  }
};

/**
 * What a `refund_attributed` entry says, which the kind cannot answer on its own.
 *
 * The set route and the clear route write the same kind, because a reader asking who
 * changed this order's owed figure wants one series rather than two it has to know
 * about. The direction is in the payload: a set writes `from: null` to a figure, a
 * clear writes the figure to `to: null`, and nothing writes a figure to zero. An
 * event with no metadata at all was written before the payload existed, and it must
 * not render as either direction - a pre-metadata set would otherwise read as a
 * withdrawal of money that was in fact recorded.
 */
export type RefundAttributedEvent = {
  amountMinor?: number | null;
  metadata?: unknown;
};

const owedFigureIn = (
  event?: RefundAttributedEvent | null,
): { from: number | null; to: number | null } | null => {
  const raw = (event?.metadata as { refundOwedMinor?: unknown } | null | undefined)?.refundOwedMinor;
  if (!raw || typeof raw !== "object") return null;
  const { from, to } = raw as { from?: unknown; to?: unknown };
  const usable = (value: unknown): value is number | null =>
    value === null || (typeof value === "number" && Number.isFinite(value));
  const fromValue = from === undefined ? null : from;
  const toValue = to === undefined ? null : to;
  if (!usable(fromValue) || !usable(toValue)) return null;
  return { from: fromValue, to: toValue };
};

/**
 * The figure a set recorded, in minor units, or null when this event is not a set.
 * The panel prints its own amount line for every other kind, and this is what keeps
 * a set from printing the same figure twice.
 */
/**
 * The refund a set event attributes to the order, or null when it attributes none.
 *
 * `amountMinor` is that figure. The metadata's `to` is what the order still owes, a
 * different quantity that only coincides with the refund on a row that owed exactly what
 * was attributed, and that coincidence is what once let an earlier version of this call an
 * owed figure a refund.
 *
 * Zero counts as no refund attributed, not as a refund of nothing. The clear route accepts
 * `amountMinor: 0` on purpose - its own message says "Use 0 if none of it did" - and writes
 * the set shape with it, so a sentence keyed to any number would say "A refund of 0.00 EGP
 * was recorded on this order" directly above that route's note saying none of the refund was
 * attributed. Zero is a number, so a typeof check alone walks straight into that.
 */
const refundAttributedMinor = (event?: RefundAttributedEvent | null): number | null => {
  const amount = event?.amountMinor;
  return typeof amount === "number" && amount > 0 ? amount : null;
};

export const refundAttributedFigure = (event?: RefundAttributedEvent | null): number | null => {
  const figure = owedFigureIn(event);
  if (!figure || figure.from !== null || typeof figure.to !== "number") return null;
  return refundAttributedMinor(event);
};

export const refundAttributedWords = (event?: RefundAttributedEvent | null): string => {
  const figure = owedFigureIn(event);
  if (figure && figure.from === null && typeof figure.to === "number") {
    // The figure named here is the refund the event attributes, never the metadata's `to`,
    // which is what the order still owes: a sentence that calls the owed figure a refund
    // contradicts the event's own note one line below it. A set that attributes nothing -
    // amountMinor absent, or 0 on the clear route's "none of it did" row - names no figure
    // and keeps the neutral sentence.
    const refund = refundAttributedMinor(event);
    return refund !== null
      ? `A refund of ${formatEgp(refund / 100)} was recorded on this order`
      : "A refund was matched to this order";
  }
  if (figure && typeof figure.from === "number" && figure.to === null) {
    return `The ${formatEgp(figure.from / 100)} this order recorded as still owed was withdrawn, and the order no longer records an amount owed`;
  }
  return "A refund was matched to this order";
};

/**
 * Who wrote the entry.
 *
 * A record over the closed set of actors rather than a chain of ifs, because the log
 * has to name every member and the chain did not: `provider` is in `OrderEventActor`
 * and was not in the chain, so every event the payment provider wrote printed as a
 * date, a sentence and nobody. An admin reading "A refund was matched to this order"
 * with no one responsible for it cannot tell the platform's automation from a person,
 * which is the one thing an audit log is for.
 *
 * Typed as a Record so the next actor is a compile error here instead of a blank in
 * the log.
 */
const ACTOR_WORDS: Record<OrderEventActor, string> = {
  buyer: "Buyer",
  seller: "Seller",
  admin: "Admin",
  system: "System",
  provider: "Payment provider",
};

/**
 * The word for an actor the record does not name: an event written without one, or with a
 * token this build does not know. Both are one fact to the admin reading the log - nobody
 * knows who did it - so both read the same way, and the token itself is never printed.
 *
 * The empty string this used to answer left the line as "12 Dec 2026, 11:00Refund settled":
 * the date ran into the sentence with nothing between them, which reads as a broken render
 * rather than as a fact about the record (row 2876). The separator in the panel is drawn
 * only around a word, so the fallback is a word rather than punctuation.
 */
export const ACTOR_NOT_RECORDED = "Actor not recorded";

export const actorWords = (actorType?: string | null): string =>
  actorType && actorType in ACTOR_WORDS
    ? ACTOR_WORDS[actorType as OrderEventActor]
    : ACTOR_NOT_RECORDED;

/** When it happened: a date and a time, because a case's log is read against the clock. */
export const eventWhen = (at?: string | null): string => {
  if (!at) return "";
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return "";
  return when.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};
