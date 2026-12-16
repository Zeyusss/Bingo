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
};

/** The entry a writer records for the money it just moved. */
export const settledRefundMovement = (input: {
  refundId?: string | null;
  amountMinor: number;
  landedMinor: number;
}): SettledRefundMovement => ({
  refundId: typeof input.refundId === "string" && input.refundId.length > 0 ? input.refundId : null,
  amountMinor: Math.max(0, Math.round(Number(input.amountMinor))),
  landedMinor: Math.max(0, Math.round(Number(input.landedMinor))),
});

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
}): { entry: SettledRefundMovement; index: number; matchedBy: "id" | "amount" } | null => {
  const entries: SettledRefundMovement[] = (input.movements ?? []).map((entry) => ({
    refundId:
      entry && typeof entry.refundId === "string" && entry.refundId.length > 0 ? entry.refundId : null,
    amountMinor: Math.max(0, Math.round(Number(entry?.amountMinor ?? 0))),
    landedMinor: Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
  }));
  const namedIndex = entries.findIndex((entry) => entry.refundId === input.refundId);
  if (namedIndex >= 0) return { entry: entries[namedIndex], index: namedIndex, matchedBy: "id" };

  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const byAmount = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.refundId === null && entry.amountMinor === amount);
  if (byAmount.length === 1) return { ...byAmount[0], matchedBy: "amount" };
  return null;
};

/**
 * The movement an entry from before the movements column can be released as, or null.
 *
 * For the hours between #1943 and #1947 the account was strings: `charge:<payment>:<figure>` or
 * `order:<order>:<figure>`. A string carries a figure and no amount, and a failure brings an id and
 * an amount, so there is exactly one shape where the two can be matched without a guess: nothing
 * else on the row can have counted money. That is - a single derived string, no provider id beside
 * it, no movement recorded, its figure equal to the marker the row still carries, and a failure
 * whose amount is that same figure. Then the movement it counted is the whole marker, and its
 * amount is read rather than assumed.
 *
 * Every other shape refuses. Two derived strings on one row is the case that took this arm out
 * before: a figure can only ever name the last of them, so a release would take the wrong entry's
 * name. A string beside a provider id is a row where something else may have counted money, so the
 * string's amount is unknown to anyone.
 */
export const oldDerivedEntryReleasedByFailure = (input: {
  settledIds?: (string | null | undefined)[] | null;
  movements?: unknown[] | null;
  markerMinor: number;
  amountMinor: number;
}): { entry: SettledRefundMovement; matchedBy: "derived-string" } | null => {
  const ids = (input.settledIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  const movements = (input.movements ?? []).filter(Boolean);
  if (movements.length > 0 || ids.length !== 1) return null;
  const parsed = /^(?:charge|order):[^:]+:(\d+)$/.exec(ids[0]);
  if (!parsed) return null;
  const marker = Math.max(0, Math.round(Number(input.markerMinor ?? 0)));
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const figure = Math.round(Number(parsed[1]));
  if (marker <= 0 || figure !== marker || amount !== marker) return null;
  return { entry: { refundId: null, amountMinor: marker, landedMinor: marker }, matchedBy: "derived-string" };
};
