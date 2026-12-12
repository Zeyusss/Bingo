// The marker is the whole guard: a name it passes is a database a suite may empty.
//
// Written before the marker was touched, because the temptation when CI goes red is to widen
// the regex until the red stops. The ten cases below are the rule; a name that has to pass to
// make a workflow green is a reason to rename the database, not to widen the pattern.
const { assertTestDatabase, databaseNameOf } = require("../support/test-database");

describe("the test database marker", () => {
  it.each([
    "bingo_test",
    "bingo_test_x",
    "bingo_mizan_test",
    "bingo-test",
    "bingo_test_2024",
  ])("passes %s", (name) => {
    expect(assertTestDatabase(`mongodb://127.0.0.1:27017/${name}?replicaSet=rs0`, "a spec")).toBe(name);
  });

  it.each([
    "bingo",
    "bingo_integration",
    "bingo_mizan_suite",
    "bingo_prod",
    "bingo_mizan_landing",
    "latest",
    "contest",
  ])("refuses %s", (name) => {
    expect(() => assertTestDatabase(`mongodb://127.0.0.1:27017/${name}`, "a spec")).toThrow(
      /does not say it is a test database/,
    );
  });

  it("names the database it refused and the caller that asked", () => {
    expect(() => assertTestDatabase("mongodb://127.0.0.1:27017/bingo_mizan_landing", "tests/integration/x.spec.ts")).toThrow(
      "refusing to clear bingo_mizan_landing for tests/integration/x.spec.ts: the database name does not say it is a test database. A suite that empties collections may only run against a name carrying the word test, such as bingo_test or bingo_mizan_test.",
    );
  });

  it("refuses a connection string that names no database", () => {
    expect(() => assertTestDatabase("mongodb://127.0.0.1:27017", "a spec")).toThrow(/names no database/);
    expect(() => assertTestDatabase("", "a spec")).toThrow(/names no database/);
    expect(() => assertTestDatabase(undefined, "a spec")).toThrow(/names no database/);
  });

  it("reads the database out of a URL that carries options and credentials", () => {
    expect(databaseNameOf("mongodb://user:pass@host:27017/bingo_test?replicaSet=rs0&directConnection=true")).toBe("bingo_test");
    expect(databaseNameOf("mongodb://host:27017/bingo%5Ftest")).toBe("bingo_test");
  });
});
