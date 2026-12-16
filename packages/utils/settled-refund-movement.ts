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
 * Two rules, in order, and the second is the one that keeps this honest:
 *
 *  1. an entry carrying this refund's own id, because the provider named it;
 *  2. otherwise the entries carrying no id whose amount is the amount the failure names - and only
 *     when there is exactly one.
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
}): { entry: SettledRefundMovement; index: number; matchedBy: "id" | "payment" } | null => {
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
  const namedIndex = entries.findIndex((entry) => entry.refundId === input.refundId);
  if (namedIndex >= 0) return { entry: entries[namedIndex], index: namedIndex, matchedBy: "id" };

  // An id-less entry is matched on the payment AND the amount, never the amount alone: two refunds
  // of the same figure are ordinary, and a release that took the one entry carrying that figure
  // would free money that settled and tombstone the refund that failed. An entry with no payment
  // recorded cannot be checked, so it is refused - the money stays counted, which is the quiet
  // direction, and the tombstone still stops that refund raising again. The refusal is reported as
  // its own answer rather than as an empty path: see movementCandidatesByAmount below, which is what
  // the arm uses to say "a movement may be this failure's and cannot be identified".
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const payment = typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0
    ? input.paymentIntentId
    : null;
  if (!payment) return null;
  const byPaymentAndAmount = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry }) =>
        entry.refundId === null && entry.amountMinor === amount && entry.paymentIntentId === payment,
    );
  if (byPaymentAndAmount.length === 1) return { ...byPaymentAndAmount[0], matchedBy: "payment" };
  return null;
};
