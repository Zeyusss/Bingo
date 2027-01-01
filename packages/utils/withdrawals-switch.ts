/**
 * Whether sellers can ask for their money.
 *
 * ONE SWITCH, ONE READ. The seller's wallet payload (`wallet.ts`), the admin console's withdrawals
 * payload (`withdrawals.ts`) and the request route's refusal all ask this function, so the screen and
 * the endpoint cannot disagree about whether the door is open. That was the promise of the constant
 * this replaces, made in its own comment one line above a hardcoded `false`.
 *
 * WHY IT IS CONFIGURATION. Zeyad's decision on 31 December was to open withdrawals and fix what sits
 * behind the flag. A constant made that a code change and a deploy, with no way back except another
 * one; the variable is read at call time, so a deployment can close the door again without a patch.
 *
 * THE DEFAULT IS OPEN, AND THAT IS HIS DECISION RATHER THAN A SAFETY ARGUMENT. Misreading this switch
 * as open moves money, so open is the riskier of the two states - it is right here because the
 * decision was to open, not because it is the safe direction to be wrong in.
 *
 * WHO SETS IT, AND WHAT A TYPO DOES. Whoever owns the deployment sets `WITHDRAWALS_OPEN` in the
 * environment. Unset or empty is OPEN - the absence of a decision is not a decision against the one
 * that was made. Any spelling of true (`true`, `1`, `on`, `yes`, any case) is open. Every other value
 * that is set is CLOSED: `false`, `0`, `off` and `no` as the four spellings a person would reach for,
 * and anything else too - a typo such as `fales`, or `nope` - because a value somebody set is somebody
 * trying to decide, and the reason to touch this variable in a hurry is nearly always to close. A
 * wrong closed withholds money, is visible on the screen and is fixed by editing one value; a wrong
 * open pays out, and a log line does not bring it back. An unrecognised value is logged once per
 * process so the typo is found rather than guessed at.
 *
 * A caller that must force one state - a case, an admin tool - passes the value; nothing here reads
 * the environment a second time.
 */

const OPEN = new Set(["true", "1", "on", "yes"]);
const CLOSED = new Set(["false", "0", "off", "no"]);

let warnedUnrecognised = false;

/**
 * The switch, read now.
 *
 * A function rather than a constant on purpose: a constant is frozen at import, which is what made
 * the old one a deploy. Nothing here is cached, so a value changed in the environment of a running
 * process is answered by the next call.
 */
export const withdrawalsOpen = (raw: string | undefined = process.env.WITHDRAWALS_OPEN): boolean => {
  const value = String(raw ?? "").trim().toLowerCase();
  // Unset is the decision: open.
  if (value === "") return true;
  if (OPEN.has(value)) return true;
  if (!CLOSED.has(value) && !warnedUnrecognised) {
    warnedUnrecognised = true;
    // Once, not per request: this runs on every wallet read, and a warning per read is a warning
    // nobody can read. The value is printed so the typo can be corrected from the log alone.
    console.warn(
      `WITHDRAWALS_OPEN="${String(raw)}" is not a value this switch recognises, so withdrawals are closed. ` +
        `Open them with true, 1, on or yes, or unset the variable.`,
    );
  }
  // Everything else closes it: the four spellings above, and any value somebody set that this
  // switch cannot read as an opening.
  return false;
};
