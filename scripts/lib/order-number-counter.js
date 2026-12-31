// The counter raise, as a decision a case can drive without a database.
//
// A refused update does not throw: Mongo answers ok: 1 with a writeErrors entry and a count of
// zero, so a script that logs "raised" straight after the call reports a raise that never
// happened - over exactly the state that refuses every checkout. Two facts have to be read, and
// neither is enough alone. The refusal says the server rejected the write. The count says
// whether the claim matched, and a zero is not a failure on its own: the filter carries
// `seq: { $lt: highest }`, so a counter another writer already moved matches nothing. That is why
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
 *                   which is another writer having moved it between the read and the write. A
 *                   writer rather than a deploy run: a raise from a second deploy, the backfill's `$set` and
 *                   checkouts' own allocation all move this row, and the helper is handed a count
 *                   and a read-back, so it never learns which of them did it (row 4337).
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

/**
 * The line the deploy reads once the raise has been decided.
 *
 * Two outcomes, two sentences. `raised` is work this run did; `already-raised` is work another
 * writer did between this run's read and its write, and printing one sentence for both told the
 * person reading the deploy that this run raised a counter it found already raised (row 4327).
 * `not-landed` has no line here: the script answers it with an error before this is reached.
 */
const raiseLine = ({ outcome, collection, id, before, landedAt, prefix }) => {
  if (outcome === "raised") {
    return `${collection}/${id} was behind the orders at ${before} and has been raised to ${landedAt}; the next order is ${prefix}-${landedAt + 1}.`;
  }
  if (outcome === "already-raised") {
    // `before` is the counter as THIS run read it, and it is always below `highest` - the raise is
    // only entered when the counter is behind. So the move happened between this
    // run's read and its write, not before the run started: a line saying "was already at
    // <landedAt> before this run" would contradict this run's own read of `before`.
    return `${collection}/${id} read ${before} when this run read it and reads ${landedAt} now, so another writer moved it and this raise moved nothing; the next order is ${prefix}-${landedAt + 1}.`;
  }
  return null;
};

module.exports = { refusalOf, raiseOutcome, counterIsBehind, raiseLine };
