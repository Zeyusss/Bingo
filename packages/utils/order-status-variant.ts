// The badge on the recent-orders widgets prints a word, and the word's colour has to be chosen
// somewhere. Both copies of that choice were a `switch` naming five words - paid, completed,
// pending, cancelled, failed - with `default: return "default"`. That was survivable while the
// badge printed the status column, whose vocabulary is `ORDER_STATUSES`. It stopped being
// survivable when the badge started printing the fold: the fold's vocabulary is the refund
// reader's and the delivery steps' as well, so `pending_payment`, `abandoned`, `Delivered`,
// `Refund issued`, `Refund by hand`, `Payment disputed` and `Refund failed` all fell through to
// the same neutral grey as a word nobody had thought about.
//
// So the colour is decided once, here, from the modules that own the words rather than from a
// list copied into a component: `ORDER_STATUSES`, `DELIVERY_STEPS`, the refund reader's own
// labels and `partialRefundLabel`. A word added to any of those arrives in this map's input by
// itself, and the spec beside this file fails until somebody decides what colour it is.
//
// The last answer is `unknown`, not `default`. A grey chip that means "we have not decided what
// this word is" and a grey chip that means "this word is neutral" look identical on the screen,
// which is how a fall-through hides. `unknown` draws differently (a dashed border), so an
// un-named word is visible as a gap rather than passing for a decision.
import { DELIVERY_STEPS } from "./delivery-status";
import { ORDER_STATUSES } from "./order-status";
// The vocabulary that matters most, and the one the first cut of this module missed: the chip
// prints `statusLabel`, which the service sets from `orderHeadline.label`, which is a key of this
// map. Naming the column's words and the delivery steps while leaving this out coloured five of the
// ten headline words - "Waiting for payment", "Order placed", "Problem reported", "Refunded",
// "Closed without payment" - as undecided, on the very screens this module exists for.
import { ORDER_HEADLINE_LABEL } from "./order-state";
import { REFUND_STATES, refundLabelFor } from "./refund-copy";
import { partialRefundLabel } from "./refund-status";

export type StatusVariant = "success" | "warning" | "error" | "info" | "unknown";

const wordSet = (words: readonly string[]) => new Set(words.map((word) => word.trim().toLowerCase()));

// Money arrived and stands.
const SETTLED = wordSet(["Paid", "completed", "settled"]);

// Waiting on a person or a provider. Every refund state that says "we are working on it" is a
// wait, not a fault: the money is expected to move and nothing has gone wrong yet.
const WAITING = wordSet([
  "Pending",
  "pending_payment",
  "Refund pending",
  "Checking your refund",
  "Refund needs review",
  "Refund owed",
  partialRefundLabel,
  // Nobody has paid yet, and somebody has raised a problem on the order. Neither is a fault in
  // the order's money; both are a reason to look.
  ORDER_HEADLINE_LABEL.awaiting_payment,
  ORDER_HEADLINE_LABEL.problem_reported,
]);

// The order or its money went wrong, or went away without being paid for.
const FAILED = wordSet([
  "Cancelled",
  "failed",
  "Refund failed",
  "Payment disputed",
  "abandoned",
  ORDER_HEADLINE_LABEL.cancelled,
  // The order ended without money ever arriving. Nothing is owed and nothing went wrong with a
  // payment - it is a dead order, which is what the red is for on a queue of orders.
  ORDER_HEADLINE_LABEL.closed_unpaid,
]);

// True statements that are neither good news nor bad: the money went back, the refund is being
// paid by hand, nothing is owed, or the parcel is somewhere on its way.
const NEUTRAL = wordSet([
  "Refund issued",
  "Refund by hand",
  "Refund paid by hand",
  "No refund",
  ...DELIVERY_STEPS,
  // The headline's own progress words, and the money that came back. "Refunded" is not a fault and
  // not a wait: the money moved and nothing is outstanding.
  ORDER_HEADLINE_LABEL.placed,
  ORDER_HEADLINE_LABEL.packed,
  ORDER_HEADLINE_LABEL.shipped,
  ORDER_HEADLINE_LABEL.out_for_delivery,
  ORDER_HEADLINE_LABEL.delivered,
  ORDER_HEADLINE_LABEL.refunded,
]);

export const statusVariantOf = (label: string | null | undefined): StatusVariant => {
  const word = String(label ?? "").trim().toLowerCase();
  if (!word) return "unknown";
  if (SETTLED.has(word)) return "success";
  if (WAITING.has(word)) return "warning";
  if (FAILED.has(word)) return "error";
  if (NEUTRAL.has(word)) return "info";
  return "unknown";
};

/**
 * Every word the badge can be handed, for the spec and for anyone reading this file.
 *
 * Built by asking the owning modules, so it is the vocabulary rather than a copy of it. It is not
 * exhaustive by construction - a label assembled somewhere else still exists - which is why the
 * answer for anything outside it is `unknown` and not a guess.
 */
export const badgeVocabulary = (): string[] => [
  // First, because it is the one the chip actually prints: `statusLabel` is a headline label.
  ...Object.values(ORDER_HEADLINE_LABEL),
  ...ORDER_STATUSES,
  ...DELIVERY_STEPS,
  ...REFUND_STATES.map((state) => refundLabelFor(state)),
  partialRefundLabel,
];
