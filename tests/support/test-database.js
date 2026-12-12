// Refuse to clear a database whose name does not say it is a test database.
//
// A suite or a script that empties collections deletes whatever it is pointed at. That is
// not hypothetical: pointing MONGO_TEST_URL at the verifier's stack database and running
// the integration suite emptied fourteen collections, and nothing looked at the name before
// it acted. The name is the only thing in a connection string that says what the database is
// for, so it is what this reads.
//
// The marker is the word `test`, bounded by the ends of the name or by `_`/`-`: bingo_test,
// bingo_test_x, bingo_mizan_test and bingo-test all pass; bingo_mizan_suite, bingo_prod and
// bingo_mizan_landing do not. A name that merely contains the letters ("latest", "contest")
// does not pass, because that is the shape a real database name takes by accident.
//
// CommonJS on purpose: a .mjs script, a .js script and a jest spec all have to be able to
// require it, and a .ts helper is reachable from none of them without a build step.
const TEST_DATABASE_MARKER = /(^|[_-])tests?([_-]|$)/;

/** The database a connection string names, or "" when it names none. */
const databaseNameOf = (url) => {
  if (!url) return "";
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, "")).trim();
  } catch {
    return "";
  }
};

/**
 * The database name, or a refusal.
 *
 * `what` names the caller so the message says which suite or script refused, and the message
 * carries the name it refused so the person reading it knows which URL they set.
 */
// Every database URL in a block of text, whatever carries it: a `KEY: url` line, an inline
// assignment in a run step, a folded scalar that puts the URL on the line under its key, or a
// key this repository has not heard of yet. The key shape is what drifted, and the URL is what
// the stack actually opens, so the walk reads the URLs.
const DATABASE_URL_PATTERN = /mongodb(?:\+srv)?:\/\/[^\s"'`]+/g;

const databaseUrlsIn = (text) => [...String(text).matchAll(DATABASE_URL_PATTERN)].map((match) => match[0]);

const assertTestDatabase = (url, what) => {
  const name = databaseNameOf(url);
  if (!name) {
    throw new Error(
      `refusing to clear data for ${what}: the connection string names no database, so there is no name to check. Point it at a database whose name carries the word test, such as bingo_test.`,
    );
  }
  if (!TEST_DATABASE_MARKER.test(name)) {
    throw new Error(
      `refusing to clear ${name} for ${what}: the database name does not say it is a test database. A suite that empties collections may only run against a name carrying the word test, such as bingo_test or bingo_mizan_test.`,
    );
  }
  return name;
};

module.exports = { TEST_DATABASE_MARKER, databaseNameOf, databaseUrlsIn, assertTestDatabase };
