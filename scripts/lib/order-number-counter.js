// The counter raise, as a decision a case can drive without a database.
//
// A refused update does not throw: Mongo answers ok: 1 with a writeErrors entry and a count of
// zero, so a script that logs "raised" straight after the call reports a raise that never
// happened - over exactly the state that refuses every checkout. Two facts have to be read, and
// neither is enough alone. The refusal says the server rejected the write. The count says
// whether the claim matched, and a zero is not a failure on its own: the filter carries
// `seq: { $lt: highest }`, so a counter another run already raised matches nothing. That is why
// the caller reads the counter back before a miss is called a miss, and why the decision lives
// here rather than in a chain of conditions inside the script.

/** The server's refusal on a raw update reply, or null when it refused nothing. */
const refusalOf = (reply) => {
  const errors = reply?.writeErrors;
  return Array.isArray(errors) && errors.length > 0 ? errors[0] : null;
};

/**
 * What the raise left behind, from the count and the row read back after a miss.
 *
 *   raised          this call moved the counter to the high-water.
 *   already-raised  the claim matched nothing and the counter is at or above the high-water,
 *                   which is another run having raised it between the read and the write.
 *   not-landed      the counter is below the high-water, or could not be read back at all. A
 *                   read that did not happen is not a raise: the same rule the rest of the tree
 *                   states about a reply without a batch.
 */
const raiseOutcome = ({ moved, highest, readBackSeq }) => {
  if (Number(moved) === 1) return { outcome: "raised", seq: Number(highest) };
  const seq = Number(readBackSeq);
  if (!Number.isSafeInteger(seq) || seq < Number(highest)) return { outcome: "not-landed", seq: null };
  return { outcome: "already-raised", seq };
};

/**
 * Whether a counter sits below the highest number already on an order.
 *
 * The outage the counter exists to avoid: the first checkout proposes a number an order carries,
 * the index refuses it, the increment rolls back, and every attempt after that stays stuck. A
 * counter whose value cannot be read is behind for the same reason - it cannot be compared, so
 * the run cannot say it is ahead.
 */
const counterIsBehind = (seq, highest) => {
  if (highest === null || highest === undefined) return false;
  const value = Number(seq);
  if (!Number.isSafeInteger(value)) return true;
  return value < Number(highest);
};

module.exports = { refusalOf, raiseOutcome, counterIsBehind };
