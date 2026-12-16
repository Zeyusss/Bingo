/**
 * One movement of settled money, and the rule that decides which movement a failed refund releases.
 *
 * The marker counts money; the list beside it has to say which money, and a string cannot. The
 * provider's id says it when the writer held one, and `orders.refundSettledIds` keeps those. When
 * the writer held none, the movement has no name the provider will ever use, and every attempt to
 * invent one out of a figure failed the same way: two movements standing on one order, and an
 * invented key can only ever name the last one - so a failure of the earlier movement releases the
 * later one's name and leaves the dead money counted, while the marker reads right because the
 * figure it takes off is the amount.
 *
 * So the entry carries the three facts a release needs, and the release matches on what the failure
 * itself brings: the provider's id when there is one, and otherwise the amount the failure names,
 * refused unless exactly one entry carries it.
 */
export type SettledRefundMovement = {
  /** The provider's refund, when the writer held it. Null for a movement counted from a figure. */
  refundId: string | null;
  /** What this movement moved, in minor units - the amount a failure of it takes back off. */
  amountMinor: number;
  /** The figure the marker stood at once this movement landed. */
  landedMinor: number;
  /**
   * The payment this movement was counted against, when the writer knew it and the entry has no
   * refund id. It is what a release checks an id-less entry against: the amount alone cannot
   * separate two refunds of the same figure, and the failure's own refund object names the payment
   * it belongs to, so the match becomes payment plus amount rather than amount alone.
   */
  paymentIntentId: string | null;
};

/** The entry a writer records for the money it just moved. */
export const settledRefundMovement = (input: {
  refundId?: string | null;
  amountMinor: number;
  landedMinor: number;
  paymentIntentId?: string | null;
}): SettledRefundMovement => ({
  refundId: typeof input.refundId === "string" && input.refundId.length > 0 ? input.refundId : null,
  amountMinor: Math.max(0, Math.round(Number(input.amountMinor))),
  landedMinor: Math.max(0, Math.round(Number(input.landedMinor))),
  paymentIntentId:
    typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0
      ? input.paymentIntentId
      : null,
});

/**
 * The id-less movements a failure's amount could be talking about, for the refusal that names them.
 *
 * Not a matcher: it decides nothing. An entry with no provider id cannot be proven to be the failed
 * refund, so the release refuses and this is what it reports - the amount, the payments, and how
 * many entries there are - so the person who releases the row by hand knows which entries stand.
 */
export const movementCandidatesByAmount = (input: {
  movements?: (Partial<SettledRefundMovement> | null | undefined)[] | null;
  amountMinor: number;
}): { amountMinor: number; landedMinor: number; paymentIntentId: string | null }[] => {
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  return (input.movements ?? [])
    .filter((entry) => entry && (entry.refundId ?? null) === null)
    .filter((entry) => Math.max(0, Math.round(Number(entry?.amountMinor ?? 0))) === amount)
    .map((entry) => ({
      amountMinor: amount,
      landedMinor: Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
      paymentIntentId:
        typeof entry?.paymentIntentId === "string" && entry.paymentIntentId.length > 0
          ? entry.paymentIntentId
          : null,
    }));
};

/**
 * The movement a failed refund releases, or null when it cannot be identified.
 *
 * A candidate entry qualifies when its refund id matches the failure's, or when it is id-less,
 * carries the failing amount, and - if the entry and the failure both name a payment - the two
 * payments are equal. Exactly one candidate releases; zero or several refuse.
 *
 * The payment is a veto and not a precondition, and the difference is the whole point: a payment can
 * only ever EXCLUDE a candidate, never prove one. Two entries that both name the failing refund's
 * payment are still ambiguous between themselves, so uniqueness does the releasing and the payment
 * does the excluding. Written as a precondition it became a gate that two of the three writers of a
 * movement can never pass - the clear route and the settle helper record no payment on the entry, so
 * their movements could never be released however plainly the failure named its payment. What the
 * veto keeps is everything the payment was added for: an entry naming a different payment is never
 * released for this refund.
 *
 * Zero or several is a refusal. Two refunds of the same amount on one payment are ordinary, so the
 * amount alone does not identify a movement, and a release that took the best-looking entry would
 * pull a live movement's name while leaving the dead one counted - the fault this whole shape
 * exists to stop, one layer down. A refusal leaves the money counted, which is the quiet
 * direction, and the tombstone still stops that refund raising again.
 */
export const movementReleasedByFailure = (input: {
  movements?: (Partial<SettledRefundMovement> | null | undefined)[] | null;
  refundId: string;
  amountMinor: number;
  /** The payment the failing refund belongs to, from the failure's own refund object. */
  paymentIntentId?: string | null;
}): { entry: SettledRefundMovement; index: number; matchedBy: "id" | "payment" | "amount" } | null => {
  const entries: SettledRefundMovement[] = (input.movements ?? []).map((entry) => ({
    refundId:
      entry && typeof entry.refundId === "string" && entry.refundId.length > 0 ? entry.refundId : null,
    amountMinor: Math.max(0, Math.round(Number(entry?.amountMinor ?? 0))),
    landedMinor: Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
    paymentIntentId:
      entry && typeof entry.paymentIntentId === "string" && entry.paymentIntentId.length > 0
        ? entry.paymentIntentId
        : null,
  }));
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const payment = typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0
    ? input.paymentIntentId
    : null;

  // One rule for both kinds of entry, so the id arm cannot quietly release the first of two entries
  // that carry the same id either: the provider naming a refund twice is a row disagreeing with
  // itself, and taking one of the two is the same fault the amount arm exists to avoid.
  const candidates = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => {
      const sameRefund = entry.refundId !== null && entry.refundId === input.refundId;
      const idlessAtThisAmount = entry.refundId === null && entry.amountMinor === amount;
      if (!sameRefund && !idlessAtThisAmount) return false;
      // The veto: both sides naming a payment means they have to agree. A side that names none
      // cannot disagree, which is what keeps a movement from a writer that records no payment
      // releasable at all.
      if (payment && entry.paymentIntentId && entry.paymentIntentId !== payment) return false;
      return true;
    });

  if (candidates.length !== 1) return null;
  const [only] = candidates;
  return {
    ...only,
    matchedBy:
      only.entry.refundId === input.refundId
        ? "id"
        : payment && only.entry.paymentIntentId === payment
          ? "payment"
          : "amount",
  };
};
