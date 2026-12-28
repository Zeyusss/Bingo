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
  /**
   * What the refund itself was for, in minor units, when the writer knew it.
   *
   * `amountMinor` is what this movement moved ON THE ORDER, which is capped by the room the order
   * had left: a raise against a 100.00 capacity for a 150.00 refund moves 10000. The failure names
   * the refund's own amount, 15000, and a release that compares the two finds nothing - the entry is
   * not ambiguous, only differently labelled, and the money stays counted with the tombstone
   * stopping it ever raising again. So the entry carries both figures, and the release matches the
   * failure's amount against this one.
   *
   * Absent on every entry written before this field existed, and on the writers that hold the
   * refund's ids without its figure. Those entries keep the amount arm, which is right for a refund
   * that fit inside the room and cannot release one that did not.
   */
  refundMinor?: number | null;
  /** The figure the marker stood at once this movement landed. */
  landedMinor: number;
  /**
   * The payment this movement was counted against, when the writer knew it and the entry has no
   * refund id. It is what a release checks an id-less entry against: the amount alone cannot
   * separate two refunds of the same figure, and the failure's own refund object names the payment
   * it belongs to, so the match becomes payment plus amount rather than amount alone.
   */
  paymentIntentId: string | null;
  /**
   * The drift episode this movement counted, when the writer that recorded it was the clear that
   * attributed a drifted payment's refund. It is the identity the clear's guard reads to refuse the
   * same episode twice, and it has to travel with the movement for the same reason the amount does:
   * a release that takes the money back off the marker must take this name with it, or the identity
   * outlives the money it named and the next clear of the same episode is refused for ever.
   *
   * Absent on every movement that counted money no drift was involved in, which is most of them.
   */
  driftKey?: string | null;
};

/** The entry a writer records for the money it just moved. */
/**
 * What a stored `refundMinor` names, or null when it names nothing.
 *
 * A movement names the refund it was for only when that figure is a positive whole number of minor
 * units: the rule `settledRefundMovement` writes an entry under, since a refund of nothing is not a
 * refund and a fraction of a minor unit is not a figure. Every reader of the field asks here rather
 * than restating the rule - the rule was written out at the builder, at the candidate list and at the
 * release's own normalisation, and three copies of one expression agree until the edit that changes
 * one of them.
 *
 * A value that is not a figure is not a name. An entry carrying 0, a negative or a non-integer is
 * read as one written before the field existed: it matches on what it moved, which is the direction
 * that can still release the money rather than the one that leaves it counted.
 */
const namedRefundMinor = (refundMinor: unknown): number | null => {
  const value = Number(refundMinor);
  return Number.isInteger(value) && value > 0 ? value : null;
};

/** The field as a spread, so every place that writes it writes the same rule. */
const refundMinorField = (refundMinor: unknown): { refundMinor?: number } => {
  const named = namedRefundMinor(refundMinor);
  return named === null ? {} : { refundMinor: named };
};

export const settledRefundMovement = (input: {
  refundId?: string | null;
  amountMinor: number;
  /** What the refund itself was for, when the writer knows it. See the field's own note. */
  refundMinor?: number | null;
  landedMinor: number;
  paymentIntentId?: string | null;
  /** The drift episode this money counted, when the clear that recorded it had one. */
  driftKey?: string | null;
}): SettledRefundMovement => ({
  refundId: typeof input.refundId === "string" && input.refundId.length > 0 ? input.refundId : null,
  amountMinor: Math.max(0, Math.round(Number(input.amountMinor))),
  // Carried only when the writer had a positive whole figure, so an entry cannot be read as naming
  // a refund of nothing - the same rule the drift key is carried under, asked once (namedRefundMinor).
  ...refundMinorField(input.refundMinor),
  landedMinor: Math.max(0, Math.round(Number(input.landedMinor))),
  paymentIntentId:
    typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0
      ? input.paymentIntentId
      : null,
  // Carried only when the writer had one, so an entry that never counted a drift cannot be read as
  // counting an empty one.
  ...(typeof input.driftKey === "string" && input.driftKey.length > 0 ? { driftKey: input.driftKey } : {}),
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
  /**
   * WHICH FIGURE the caller is matching, named at the call rather than inferred here.
   *
   * Two callers ask this question with different numbers. The release brings the failing refund's
   * own amount, and an entry answers it with `refundMinor` when it names one - falling back to what
   * it moved for the entries written before that field existed. The counting claim brings what the
   * movement moved, and an entry answers that with `amountMinor`, which is what it has always meant.
   *
   * Inferred inside this helper, the claim got a preference it never asked for: for an entry
   * carrying both figures - `amountMinor: 10000`, `refundMinor: 15000` - the claim asked with 10000
   * compared it against 15000, found nothing, and stopped suppressing money the row already counts.
   * The preference was right for one caller and wrong for the other, so it is a parameter now.
   */
  match: "refund" | "moved";
}): { amountMinor: number; landedMinor: number; paymentIntentId: string | null }[] => {
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  return (input.movements ?? [])
    .filter((entry) => entry && (entry.refundId ?? null) === null)
    .filter((entry) => {
      const moved = Math.max(0, Math.round(Number(entry?.amountMinor ?? 0)));
      if (input.match === "moved") return moved === amount;
      // The refund's own figure when the entry names one, and what it moved when it does not -
      // the entries written before the field existed, and the entries whose value is not a figure.
      const named = namedRefundMinor(entry?.refundMinor);
      return (named ?? moved) === amount;
    })
    .map((entry) => ({
      amountMinor: Math.max(0, Math.round(Number(entry?.amountMinor ?? 0))),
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
    // Read through with the same rule the builder writes it under, asked once: a positive whole
    // figure, or the entry does not name one and the release falls back to what it moved.
    ...refundMinorField((entry as { refundMinor?: unknown } | null | undefined)?.refundMinor),
    landedMinor: Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
    paymentIntentId:
      entry && typeof entry.paymentIntentId === "string" && entry.paymentIntentId.length > 0
        ? entry.paymentIntentId
        : null,
    // Kept through the normalisation: the release is what has to drop it from the order, and an
    // entry read here without it would release the money and leave the identity behind.
    ...(entry && typeof (entry as any).driftKey === "string" && (entry as any).driftKey.length > 0
      ? { driftKey: (entry as any).driftKey }
      : {}),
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
      // An id-less entry is this refund's when it names the refund's own figure, and by what it
      // moved only when it names no figure at all - the entries written before the field existed.
      // Matching on `amountMinor` first would keep the defect for every entry that carries both:
      // a 150.00 refund raised against 100.00 of room records 10000 moved and 15000 owed, and only
      // the second of those is the number the failure brings.
      const namedRefund = namedRefundMinor(entry.refundMinor);
      const idlessAtThisAmount =
        entry.refundId === null && (namedRefund === null ? entry.amountMinor === amount : namedRefund === amount);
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

/**
 * Whether a movement already counted on the row is the movement this provider refund is about.
 *
 * The three counting arms - the `charge.refunded` claim, `recordRefundedMinor` and
 * `raiseRefundedMinorToTotal` - decided this from the two id lists alone, and an id-less movement is
 * in neither list: `clearUnattributedRefund` records that money as a movement with a null refund id
 * and puts its drift key in `refundAttributedDriftKeys`, which names an episode rather than a
 * refund. So a provider refund of money already counted found no id to match, was counted a second
 * time, and the figure rose for money that moved once.
 *
 * The rule is the release arm's, inverted in the direction the money points. There, an
 * unidentifiable movement refuses to subtract, because subtracting money you cannot identify is the
 * quiet way to lose it. Here, refusing means not recording money that moved, which is the worse
 * direction - so the claim that the money is already counted is the thing that needs proof.
 *
 * The proof is one entry carrying the provider's id, or - for an entry with no id - the amount AND
 * the payment AND that the amount is the order's whole total. Each of those three is doing work:
 *
 *   the id      names the refund itself; nothing else can match it.
 *   the payment excludes the ordinary coincidence of two orders for one figure with one refunded.
 *   the total   is what makes the amount unique ON THIS ORDER. Two refunds of the same amount on one
 *               payment are indistinguishable by payment and amount, so the second would be
 *               suppressed and its money never recorded - silently, in the worse direction. A refund
 *               of the whole total cannot have a twin: two movements each equal to the total would
 *               exceed it. So an amount below the total never suppresses, however well it matches,
 *               and says so in its own arm for a person to reconcile.
 *
 * A caller that brings no payment cannot judge either, and neither can a caller whose only candidate
 * names no payment. Both are reported as unproven rather than as none: "I found nothing" and "I
 * could not look" are different facts, and a caller reading `none` would conclude the row holds no
 * movement when the truth is that nobody checked. Absence is payment-independent - if no entry of
 * the amount stands on the row, none of them can be this refund's - so `none` is proven whichever
 * payment the caller holds.
 *
 * Two entries carrying the same provider id are one movement seen twice, not two movements, so
 * candidates are deduped by id before the arms are decided: counting them as several would make the
 * caller record money the row already holds.
 *
 * Every arm is returned, not only the uncertain ones, because the fault this shape exists to stop is
 * money that moved while the log said nothing about it.
 */
export type CountedMovementClaim =
  | { arm: "one"; entry: SettledRefundMovement; matchedBy: "id" | "payment" }
  | { arm: "none" }
  | {
      arm: "several";
      candidates: { amountMinor: number; landedMinor: number; paymentIntentId: string | null }[];
    }
  | {
      /**
       * A movement of this amount stands on the row and this caller cannot prove it is this
       * refund's. Never a suppression, and never reported as an absence.
       */
      arm: "unproven";
      why: "no_payment" | "entry_names_no_payment" | "amount_below_total" | "marker_below_entry";
      candidates: { amountMinor: number; landedMinor: number; paymentIntentId: string | null }[];
    };

const candidateShape = (entry: Partial<SettledRefundMovement> | null | undefined) => ({
  amountMinor: Math.max(0, Math.round(Number(entry?.amountMinor ?? 0))),
  landedMinor: Math.max(0, Math.round(Number(entry?.landedMinor ?? 0))),
  paymentIntentId:
    typeof entry?.paymentIntentId === "string" && entry.paymentIntentId.length > 0
      ? entry.paymentIntentId
      : null,
});

/** One entry per provider id: a row that names the same refund twice counted it once. */
const distinctMovements = (
  movements: (Partial<SettledRefundMovement> | null | undefined)[],
): (Partial<SettledRefundMovement> | null | undefined)[] => {
  const seen = new Set<string>();
  const out: (Partial<SettledRefundMovement> | null | undefined)[] = [];
  for (const entry of movements) {
    const id = typeof entry?.refundId === "string" && entry.refundId.length > 0 ? entry.refundId : null;
    if (id === null) {
      out.push(entry);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  return out;
};

export const countedMovementClaim = (input: {
  movements?: (Partial<SettledRefundMovement> | null | undefined)[] | null;
  refundId?: string | null;
  amountMinor: number;
  /**
   * The order's own total. An amount below it can never suppress, because a second refund of the
   * same amount on the same payment could not be told apart from the first.
   */
  totalMinor: number;
  /**
   * The settled marker the row carries. An entry proves the money is counted only while the marker
   * still covers it: a marker standing below an entry's own landed figure is the record a release left
   * behind, not evidence of money on the row, and suppressing there would leave the marker low and
   * take away the one write that would have corrected it.
   */
  markerMinor: number;
  /** The payment this refund belongs to. Without it an id-less match cannot be proven. */
  paymentIntentId?: string | null;
}): CountedMovementClaim => {
  const refundId =
    typeof input.refundId === "string" && input.refundId.length > 0 ? input.refundId : null;
  const payment =
    typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0
      ? input.paymentIntentId
      : null;
  const amount = Math.max(0, Math.round(Number(input.amountMinor ?? 0)));
  const total = Math.max(0, Math.round(Number(input.totalMinor ?? 0)));
  const movements = distinctMovements(input.movements ?? []);

  // The provider's own id proves it wherever it appears, on any payment.
  if (refundId !== null) {
    const byId = movements.filter((entry) => entry && entry.refundId === refundId);
    if (byId.length === 1) {
      return {
        arm: "one",
        entry: settledRefundMovement({
          refundId,
          amountMinor: Number(byId[0]?.amountMinor ?? 0),
          landedMinor: Number(byId[0]?.landedMinor ?? 0),
          paymentIntentId: byId[0]?.paymentIntentId ?? null,
        }),
        matchedBy: "id",
      };
    }
    if (byId.length > 1) return { arm: "several", candidates: byId.map(candidateShape) };
  }

  // What the movement MOVED, which is what this claim has always matched: a refund larger than the
  // room left moved less than it was for, and the money the row counts is what moved.
  const atAmount = movementCandidatesByAmount({ movements, amountMinor: amount, match: "moved" });
  if (atAmount.length === 0) return { arm: "none" };
  if (!payment) return { arm: "unproven", why: "no_payment", candidates: atAmount };
  const samePayment = atAmount.filter((entry) => entry.paymentIntentId === payment);
  const noPaymentOnEntry = atAmount.filter((entry) => !entry.paymentIntentId);
  const rest = [...samePayment, ...noPaymentOnEntry];
  // Every movement of this amount sits on another payment: none of them can be this refund's.
  if (rest.length === 0) return { arm: "none" };
  // An amount below the total can never be proven unique on this order, however well it matches.
  if (amount < total) return { arm: "unproven", why: "amount_below_total", candidates: rest };
  if (samePayment.length === 1 && noPaymentOnEntry.length === 0) {
    const [only] = samePayment;
    // The marker has to cover the entry for it to be evidence of money still counted on this row.
    const marker = Math.max(0, Math.round(Number(input.markerMinor ?? 0)));
    if (marker < Math.max(0, Math.round(Number(only.landedMinor ?? 0)))) {
      return { arm: "unproven", why: "marker_below_entry", candidates: rest };
    }
    return {
      arm: "one",
      entry: settledRefundMovement({
        refundId: null,
        amountMinor: only.amountMinor,
        landedMinor: only.landedMinor,
        paymentIntentId: only.paymentIntentId,
      }),
      matchedBy: "payment",
    };
  }
  if (rest.length === 1) return { arm: "unproven", why: "entry_names_no_payment", candidates: rest };
  return { arm: "several", candidates: rest };
};
