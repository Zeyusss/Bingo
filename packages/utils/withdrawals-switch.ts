/**
 * Whether sellers can ask for their money.
 *
 * ONE SWITCH, ONE ROW. The seller's wallet payload (`wallet.ts`), the admin console's queue
 * (`withdrawals.ts`) and the request route's refusal all read the same column,
 * `site_config.withdrawalsOpen`, through `currentWithdrawalsOpen()` in the order service, so the
 * screen and the endpoint cannot disagree about whether the door is open. That was the promise of
 * the constant this replaces, made in its own comment one line above a hardcoded `false`.
 *
 * WHY IT IS NOT AN ENVIRONMENT VARIABLE ANY MORE. A variable is read from one process's memory,
 * fixed at boot, and identical only because every process was deployed with the same value: a flip
 * meant a redeploy, a restart of every instance, and no record of who did it. Zeyad asked for the
 * switch to be a setting on the admin dashboard, so the value lives where the platform's other money
 * settings live - the row the commission rate and the withdrawal minimum are stored in - and it is
 * read at the moment of each decision by whichever process is answering. This module holds the
 * reading of that value and nothing else; the read itself is `currentWithdrawalsOpen()`.
 *
 * THE DEFAULT IS CLOSED, AND THAT IS HIS DECISION RATHER THAN A SAFETY ARGUMENT. Misreading this
 * switch as open moves money, so open is the riskier of the two states - it is closed here because a
 * fresh deploy with no setting must not pay out, not because closed is the safe direction to be
 * wrong in. Unset is a state of its own (`never-set`), not a spelling of closed: the admin screen
 * says nobody has opened withdrawals yet, which is a different sentence from "somebody closed them".
 *
 * AN UNREADABLE VALUE IS CLOSED, AND IT IS NOT THE DEFAULT. A value that is set and cannot be read
 * as a yes or a no - the string "true" where a boolean belongs, a 1, a null written by a migration
 * that meant something else - is somebody trying to decide and failing. It closes the door and names
 * itself on the admin screen and in the log, because a wrong closed withholds money and is visible
 * and fixed by setting it again, while a wrong open pays out and a log line does not bring it back.
 */

/** What the stored value says. `never-set` and `unreadable` are both closed, and are not the same. */
export type WithdrawalsSwitchState = "open" | "closed" | "never-set" | "unreadable";

/**
 * The state a stored value stands for.
 *
 * Only the two booleans are readable. Null and absent are `never-set`; everything else is
 * `unreadable` and keeps its own name so the screen can print the value it found rather than
 * telling an operator that nobody has set this when somebody set something.
 */
export const withdrawalsSwitchStateOf = (stored: unknown): WithdrawalsSwitchState => {
  if (stored === undefined || stored === null) return "never-set";
  if (stored === true) return "open";
  if (stored === false) return "closed";
  return "unreadable";
};

/**
 * The switch as a boolean: open only when the row says `true`.
 *
 * A function rather than a constant on purpose: a constant is frozen at import, which is what made
 * the old one a deploy. A caller that must force one state - a case, a tool - passes the value; the
 * reading of the row is `currentWithdrawalsOpen()`.
 */
export const withdrawalsOpenFrom = (stored: unknown): boolean =>
  withdrawalsSwitchStateOf(stored) === "open";
