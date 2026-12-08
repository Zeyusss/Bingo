// The decision behind the ledger idempotency pre-check, kept out of the runner so a spec can
// call it. The runner does the reading; this says what the reading means.
//
// The unique index on ledger_entries(idempotencyKey) refuses a second row under one key.
// MongoDB indexes a missing field as null, so rows written before the field existed all share
// one value as far as the index is concerned - but only two or more of them collide. One row
// with no key is a row to fix, not a build that fails, and telling an operator otherwise sends
// them to a runbook whose next sentence warns that deleting a row can lose the record of money
// that really moved.
const CLEAN = "clean";
const WARN = "warn";
const BLOCK = "block";

const ledgerPrecheckVerdict = ({ duplicatedKeys = 0, unkeyedRows = 0 } = {}) => {
  if (duplicatedKeys > 0 || unkeyedRows > 1) return BLOCK;
  if (unkeyedRows === 1) return WARN;
  return CLEAN;
};

module.exports = { ledgerPrecheckVerdict, CLEAN, WARN, BLOCK };
