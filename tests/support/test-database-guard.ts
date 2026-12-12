// The guard every integration suite gets, whether or not it names a database itself.
//
// It runs as a hook rather than at import: a module that throws while being loaded reads as
// a broken suite, and the first thing anyone does with a broken suite is delete the check.
// A failing hook names the database and the reason, and the suite reports it as a failure.
const { assertTestDatabase } = require("./test-database");

beforeAll(() => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "the integration suite");
});
