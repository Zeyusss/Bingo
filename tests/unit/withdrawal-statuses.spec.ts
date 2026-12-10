// The parser behind the status diagnostic, pinned where it can lie.
//
// The diagnostic exists to find statuses nobody classified. Its one fragile part is reading the
// six out of the source, and the failure that matters is not "cannot read" - it is a partial read
// that parses: four of the six come back, and the other two are then reported as UNKNOWN. That is
// a run whose whole job is finding unknown values, printing known ones as findings.
const {
  parseStatusList,
  knownStatuses,
  DECLARATION,
} = require("../../scripts/lib/withdrawal-statuses");

describe("the withdrawal status parser", () => {
  it("reads all six out of the real literal", () => {
    expect(knownStatuses()).toEqual([
      "pending",
      "approved",
      "declined",
      "cancelled",
      "paid",
      "failed",
    ]);
  });

  it("refuses a literal with a comment inside it, rather than returning the members it can see", () => {
    // The shape that produces a partial read: a member commented out parses to five and the
    // sixth is reported as UNKNOWN for as long as the comment is there.
    const text = `${DECLARATION} = [
      "pending",
      // "approved",
      "declined",
      "cancelled",
      "paid",
      "failed",
    ] as const;`;
    expect(() => parseStatusList(text)).toThrow(/comment inside it/);
  });

  it("refuses source that does not hold the literal, and source that is cut off", () => {
    expect(() => parseStatusList("export const SOMETHING_ELSE = 1;")).toThrow(/is not declared/);
    expect(() => parseStatusList(`${DECLARATION} = ["pending", "approved"`)).toThrow(/no closing/);
    expect(() => parseStatusList("")).toThrow(/no source text/);
  });
});
