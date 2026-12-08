// The ledger idempotency pre-check has three outcomes and the middle one is the whole point:
// one row with no key does not collide with anything, so the unique index builds and an
// operator told otherwise is sent to a runbook whose next sentence warns that deleting a row
// can lose the record of money that really moved.
const { ledgerPrecheckVerdict } = require("../../scripts/lib/ledger-precheck-decision");

it("says a database with nothing to fix will build", () => {
  expect(ledgerPrecheckVerdict({})).toBe("clean");
  expect(ledgerPrecheckVerdict({ duplicatedKeys: 0, unkeyedRows: 0 })).toBe("clean");
});

it("warns, and does not block, for exactly one row with no key", () => {
  // MongoDB indexes a missing field as null, but one row cannot collide with itself: the
  // index builds, and the row still needs a key before a second one appears.
  expect(ledgerPrecheckVerdict({ unkeyedRows: 1 })).toBe("warn");
});

it("blocks once two rows carry no key, because those two do collide", () => {
  expect(ledgerPrecheckVerdict({ unkeyedRows: 2 })).toBe("block");
  expect(ledgerPrecheckVerdict({ unkeyedRows: 7 })).toBe("block");
});

it("blocks for a key written more than once, whatever else is in the database", () => {
  expect(ledgerPrecheckVerdict({ duplicatedKeys: 1 })).toBe("block");
  expect(ledgerPrecheckVerdict({ duplicatedKeys: 1500, unkeyedRows: 1 })).toBe("block");
});
