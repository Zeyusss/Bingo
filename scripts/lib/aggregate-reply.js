// A reply without a batch is a read that did not happen, and an empty batch is the answer "nothing
// here". A check that returns `?? []` makes the two the same value, so the run prints a clean
// verdict over a database it never read: that is how check-objectid-columns.mjs came to end on
// "every column holds ObjectIds" after an aggregate it could not parse, and how the two index-create
// scripts came to report "nothing blocking" over rows they never saw (#2105 removed the second pair).
//
// The shape is the same everywhere: `$runCommandRaw` answers `{ ok: 1, cursor: { firstBatch: [...] } }`,
// and anything else is a failure rather than an empty result. Read through this and the distinction
// cannot be collapsed by accident; read through `?? []` and it can, which is why the sentence in the
// caller's comment is not enough on its own.
const firstBatch = (answer) => {
  const batch = answer?.cursor?.firstBatch;
  if (answer?.ok !== 1 || !Array.isArray(batch)) {
    throw new Error("the aggregate answered without a batch of rows");
  }
  return batch;
};

/** The single number an aggregate returned, refusing to read an absent row as the number zero. */
const singleCount = (answer) => {
  const batch = firstBatch(answer);
  return batch.length === 0 ? 0 : Number(batch[0]?.n ?? 0);
};

module.exports = { firstBatch, singleCount };
