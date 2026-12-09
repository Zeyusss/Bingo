/**
 * The destinations we no longer offer, and what a seller who already saved one reads.
 *
 * In a third module, with no imports of its own, because both tables need it and they cannot import
 * each other: the window table lives in seller-withdrawal.ts and the destination tables in
 * seller-payout-destinations.ts, and that pair is already one-way (the destination side reads the
 * window side). Putting this in either one makes the cycle two-way, and the symptom is a value that
 * is undefined at module load - which is how this module came to exist. Do not fold it back in.
 *
 * `stripe_connect` is retired rather than deleted: seller-side Stripe was killed on 2026-12-08, so a
 * rail that pays a seller into their own Stripe account is not a destination this marketplace
 * offers. It stays in DESTINATION_TYPES and in both tables so a stored row still type-checks and no
 * reader can answer `undefined` for it, and it leaves the offer instead. A seller who connected an
 * account sees the row, disabled, with the sentence below - not hidden, so the choice does not look
 * like it vanished, and not deleted, because the account is theirs and the row is the record that
 * they connected it.
 */
export const RETIRED_DESTINATION_TYPES = ["stripe_connect"] as const;

export type RetiredDestinationType = (typeof RETIRED_DESTINATION_TYPES)[number];

export const isRetiredDestination = (type: unknown): boolean =>
  typeof type === "string" && (RETIRED_DESTINATION_TYPES as readonly string[]).includes(type);

// The balance clause is the half that was missing, and it is the half a seller with money
// already earned needs. `payoutCapabilityRefusal` refuses a withdrawal attempt on a retired
// destination, so a seller whose balance sits on one cannot take it out themselves: saying
// only "choose another destination" leaves them to assume the money is gone, and it is a
// person who has to move it. That is a support case, and the sentence says so.
export const RETIRED_DESTINATION_SENTENCE =
  "Stripe isn't available for seller payouts here, so this account can't receive your money. If you have a balance waiting on it, a person has to move that money for you - contact support. Choose another destination to get paid.";
