// A paid session whose completion was refused ends one of three ways, and the
// webhook must not confuse them. "refunded" means the path did its job: the
// money went back, or was already back, or the orders closed with the refund
// queued for the reconciliation job. "held" means a case owns the money and
// nothing moved. "unread" means the provider could not be read before refunding,
// so nothing was sent on a guess and nothing was queued either.
//
// The difference decides whether the Stripe event may be marked processed. A
// session marked processed is a charged card nobody revisits: the redelivery
// that would have come back to it is answered 200 and Stripe stops retrying. So
// only "refunded" acks. Anything else hands its claim back and answers 500,
// which is what makes Stripe redeliver.
export type PaidSessionOutcome = "refunded" | "held" | "unread";

export const paidSessionSettled = (outcome: PaidSessionOutcome): boolean =>
  outcome === "refunded";
