// The workflow rule reads URLs, not keys.
//
// It used to match `DATABASE_URL:` and `MONGO_TEST_URL:` and nothing else, and three shapes a
// person actually writes went past it at exit 0: an inline assignment in a run step, a folded
// scalar that puts the URL on the line under its key, and a key nobody had thought of yet.
// These cases are the three shapes, measured here so the net is not believed without being
// tested. The comment case is the cost the widening accepts: a URL left in a comment is refused too,
// so the sentence a person writes while renaming a database turns this guard red until they change it.
const fs = require("fs");
const path = require("path");
const { databaseUrlsIn, databaseNameOf, TEST_DATABASE_MARKER } = require("../support/test-database");

const refused = (url: string) => {
  const name = databaseNameOf(url);
  return !name || !TEST_DATABASE_MARKER.test(name);
};

describe("database URLs a workflow carries", () => {
  it("finds a URL assigned inline in a run step", () => {
    const source = ["      - name: e2e", "        run: DATABASE_URL=mongodb://localhost:27017/bingo_live npm run e2e"].join("\n");
    expect(databaseUrlsIn(source)).toEqual(["mongodb://localhost:27017/bingo_live"]);
    expect(refused(databaseUrlsIn(source)[0])).toBe(true);
  });

  it("finds a URL under a folded scalar, options and all", () => {
    const source = [
      "        env:",
      "          DATABASE_URL: >-",
      "            mongodb://127.0.0.1:27017/bingo_live?replicaSet=rs0&directConnection=true",
    ].join("\n");
    expect(databaseUrlsIn(source)).toEqual([
      "mongodb://127.0.0.1:27017/bingo_live?replicaSet=rs0&directConnection=true",
    ]);
    expect(databaseNameOf(databaseUrlsIn(source)[0])).toBe("bingo_live");
    expect(refused(databaseUrlsIn(source)[0])).toBe(true);
  });

  it("finds a URL under a key the rule has never heard of", () => {
    const source = "          MONGO_URL: mongodb://localhost:27017/bingo_integration";
    expect(databaseUrlsIn(source)).toEqual(["mongodb://localhost:27017/bingo_integration"]);
    expect(refused(databaseUrlsIn(source)[0])).toBe(true);
  });

  it("finds a mongodb+srv URL", () => {
    const source = "          DATABASE_URL: mongodb+srv://user:pw@cluster.example/bingo_live";
    expect(databaseUrlsIn(source)).toEqual(["mongodb+srv://user:pw@cluster.example/bingo_live"]);
    expect(databaseNameOf(databaseUrlsIn(source)[0])).toBe("bingo_live");
  });

  it("refuses a URL that appears only in a comment, which is the one new thing it flags", () => {
    const source = "      # was mongodb://localhost:27017/bingo until the rename";
    // Found first, because the walker acts on what databaseUrlsIn returns: a case that
    // asserted only the refusal would stay green if the URL stopped being found and
    // something else refused it.
    expect(databaseUrlsIn(source)).toEqual(["mongodb://localhost:27017/bingo"]);
    // And refused, which is the cost this widening accepts: the natural sentence to
    // write while renaming a database reds the guard until the comment changes. The
    // literal, not databaseUrlsIn(source)[0]: refused(undefined) is true because
    // databaseNameOf returns "" and the !name arm refuses it, so indexing here would be
    // satisfied by absence and would stay green with the found assertion deleted.
    expect(refused("mongodb://localhost:27017/bingo")).toBe(true);
  });

  it("reads a percent-encoded password and still names the database", () => {
    const url = "mongodb://user:p%40ss@127.0.0.1:27017/bingo_test?authSource=admin";
    expect(databaseUrlsIn(`x: ${url}`)).toEqual([url]);
    expect(databaseNameOf(url)).toBe("bingo_test");
    expect(refused(url)).toBe(false);
  });

  it("passes every database URL this repository's workflows carry today", () => {
    const dir = path.join(__dirname, "..", "..", ".github", "workflows");
    const urls = fs
      .readdirSync(dir)
      .filter((entry: string) => /\.ya?ml$/.test(entry))
      .flatMap((entry: string) => databaseUrlsIn(fs.readFileSync(path.join(dir, entry), "utf8")));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter(refused)).toEqual([]);
    // The e2e job's backfill step runs its spec twice in its own database, because that spec counts
    // rows in the whole collection and the suite's leftovers would break the first run before the
    // cleanup was exercised. Its name is carried here so the census sees every database a workflow
    // names, and the `_test` suffix is what the refusal rule above requires of all of them.
    expect(urls.map(databaseNameOf).sort()).toEqual([
      "bingo_backfill_twice_test",
      "bingo_integration_test",
      "bingo_test",
      "bingo_test",
    ]);
  });
});
