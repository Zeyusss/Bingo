// What a person found when they worked a queue row, in one place.
//
// Row 1193. The decision is a closed set rather than free text, because the point of the
// record is that the next reader - and any count later - can tell one finding from another
// without parsing prose. The note beside it carries the reasoning; this carries the fact.
//
// The axis is what happened to the money, not what an admin thinks should happen next: a
// screen that recorded intentions would need a second column for the fact, and the fact is
// the thing a reviewer and an audit can check.
export const WORK_ITEM_DECISIONS = [
  // The provider shows the payment went through. What to do about the order is the order's
  // own route's decision, not this record's.
  "payment_taken",
  // The provider shows nothing was ever taken, so there is nothing to refund.
  "no_payment_taken",
  // The money went back to the buyer, here or by hand at the provider.
  "payment_refunded",
  // The payment still cannot be established. A decision, with a name and a time on it, and
  // never a default: a queue where most rows leave as this one has failed quietly, which is
  // why the record is countable.
  "still_unknown",
] as const;

export type WorkItemDecision = (typeof WORK_ITEM_DECISIONS)[number];

// The sentence the record reads as. Each says what happened to the money.
export const WORK_ITEM_DECISION_SENTENCE: Record<WorkItemDecision, string> = {
  payment_taken: "the payment went through",
  no_payment_taken: "nothing was ever taken",
  payment_refunded: "the money went back to the buyer",
  still_unknown: "the payment still cannot be established",
};

// The label a button carries. Short because it sits on one, and the sentence above is what
// the row shows once it is recorded.
export const WORK_ITEM_DECISION_LABEL: Record<WorkItemDecision, string> = {
  payment_taken: "Payment went through",
  no_payment_taken: "Nothing was taken",
  payment_refunded: "Refunded to the buyer",
  still_unknown: "Still cannot tell",
};

export const decisionSentence = (decision: WorkItemDecision): string =>
  WORK_ITEM_DECISION_SENTENCE[decision];

export const decisionLabel = (decision: WorkItemDecision): string =>
  WORK_ITEM_DECISION_LABEL[decision];

export const isWorkItemDecision = (value: unknown): value is WorkItemDecision =>
  typeof value === "string" && (WORK_ITEM_DECISIONS as readonly string[]).includes(value);
