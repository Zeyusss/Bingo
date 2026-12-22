import { formatEgp } from "./currency";

/**
 * The smallest withdrawal a seller may ask for, and the two states a stored value can be in.
 *
 * The default is 100 EGP. It exists because a manual bank transfer is a person typing a figure
 * into a bank: without a floor, a seller can ask for one piastre and somebody has to move it by
 * hand. The floor is what makes the manual rail worth offering at all.
 *
 * **Zero is a setting, and absence is not zero.** This is the one place this module refuses the
 * shape the commission rate uses. A rate has no zero anybody means, so absent and zero both fall
 * to the default. A minimum does: an admin who decides there is no minimum sets 0, and that
 * decision has to survive a read. So `null` (or a field an older deployment never wrote) means
 * "nobody has set one" and answers the default; `0` means "there is no minimum" and answers no
 * refusal at all. Collapsing the two would give an admin who chose no minimum the 100 EGP default
 * back with nothing on screen to explain it - the same defect as a cap where absent and unlimited
 * are one value, so a cap set to zero can never be closed.
 *
 * A stored value that is not a usable number at all - negative, fractional, larger than the band -
 * is a third thing: it is not a decision, it is a bad row. That answers the default and says so
 * in the log, rather than being read as "no minimum" (free money moved by hand) or as a figure
 * nobody meant (a floor of a million pounds refusing every request).
 */
export const PLATFORM_WITHDRAWAL_MINIMUM_MINOR = 10_000;

/** 100,000 EGP. Above this a stored value is a typing mistake, not a decision. */
export const WITHDRAWAL_MINIMUM_MAX_MINOR = 10_000_000;

export const isWithdrawalMinimumMinor = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= WITHDRAWAL_MINIMUM_MAX_MINOR;

/**
 * The refusal, worded once so the request route and any screen that states the floor cannot
 * disagree about it.
 *
 * It names the figure, and it says where the figure came from, because those are the two things a
 * seller needs to decide what to do next: a platform default is not going to change because they
 * asked, and a figure the platform set can be raised by asking support. A bare "below the
 * minimum" on a money screen leaves them with neither.
 */
export const withdrawalMinimumRefusal = (input: {
  minimumMinor: number;
  amountMinor: number;
  configured: boolean;
}): string => {
  const floor = formatEgp(input.minimumMinor / 100);
  const asked = formatEgp(input.amountMinor / 100);
  const source = input.configured
    ? "set in the platform's payment settings"
    : "the platform's default minimum";
  return `The smallest withdrawal is ${floor}, ${source}. You asked for ${asked}.`;
};
