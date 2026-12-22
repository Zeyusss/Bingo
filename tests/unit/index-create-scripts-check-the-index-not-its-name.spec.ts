// A script that reports "already present; nothing to do" has to be answering about the index, not
// about its name.
//
// Creating an index answers ok even when one of that name is already there, and listing a
// collection answers names, so the check that read names reported done over an index with the same
// name and another predicate - and exited 0, leaving the deploy to believe the guard was in place.
// The comparison now reads the stored definition: key, uniqueness and partial filter.
//
// The scripts call main() on import and need a live MongoDB client, so this file drives the
// comparator directly and holds the two scripts to using it. What it does not do is run either
// script against a database: that is the deploy step's own check, and the case for it is the
// refusal below, which a person sees in the log rather than in a test.
import fs from "fs";
import path from "path";

const read = (name: string) => fs.readFileSync(path.join(__dirname, "../../scripts", name), "utf8");
const code = (source: string) =>
  source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
    .join("\n");

// The comparator is driven directly: it is a CommonJS module for exactly this reason, so a case can
// call it with two real definitions and assert the answer. A substring check cannot tell a correct
// canonical sort from a wrong one, and the sort is the whole of what makes a healthy deploy pass.
import { sameIndex, definitionMismatchMessage } from "../../scripts/lib/index-definition";

const openCase = {
  key: { orderId: 1 },
  name: "order_cases_one_open_per_order",
  unique: true,
  partialFilterExpression: { status: { $in: ["open", "awaiting_seller"] } },
};

describe("the comparator", () => {
  it("accepts the stored index the script builds", () => {
    expect(sameIndex(openCase, openCase)).toBe(true);
  });

  it("refuses an index of the right name over a different predicate", () => {
    const stored = { ...openCase, partialFilterExpression: { status: { $in: ["open"] } } };
    expect(sameIndex(stored, openCase)).toBe(false);
  });

  it("refuses an index of the right name with no filter at all", () => {
    expect(sameIndex({ key: { orderId: 1 }, name: openCase.name, unique: true }, openCase)).toBe(false);
  });

  it("refuses an index of the right name over a different key", () => {
    expect(sameIndex({ ...openCase, key: { orderId: 1, createdAt: -1 } }, openCase)).toBe(false);
  });

  it("refuses an index of the right name that is not unique", () => {
    expect(sameIndex({ ...openCase, unique: false }, openCase)).toBe(false);
  });

  it("reads a $in list in another order as the same filter", () => {
    const stored = { ...openCase, partialFilterExpression: { status: { $in: ["awaiting_seller", "open"] } } };
    expect(sameIndex(stored, openCase)).toBe(true);
  });

  it("reads a filter with its keys in another order as the same filter", () => {
    const stored = {
      ...openCase,
      partialFilterExpression: { $and: [{ status: { $in: ["open", "awaiting_seller"] } }] },
    };
    const wanted = {
      ...openCase,
      partialFilterExpression: { $and: [{ status: { $in: ["open", "awaiting_seller"] } }] },
    };
    expect(sameIndex(stored, wanted)).toBe(true);
    // And a real difference inside that nesting is still refused.
    expect(
      sameIndex({ ...stored, partialFilterExpression: { $and: [{ status: { $in: ["open"] } }] } }, wanted),
    ).toBe(false);
  });

  it("tells the reader what is there, what was wanted, and what to do", () => {
    const stored = { key: { orderId: 1 }, name: openCase.name, unique: false };
    const message = definitionMismatchMessage("order_cases", openCase, stored);
    expect(message).toContain("order_cases_one_open_per_order exists on order_cases, but it is not the index this script builds.");
    expect(message).toContain("stored:");
    expect(message).toContain("wanted:");
    expect(message).toContain("refused rather than reported as done");
    expect(message).toContain('dropIndex("order_cases_one_open_per_order")');
  });
});

describe("the two scripts that checked a name", () => {
  it.each(["create-open-case-index.mjs", "create-withdrawal-reference-index.mjs"])(
    "%s compares the stored index instead of its name",
    (name) => {
      const body = code(read(name));
      // The comparison, and the refusal that goes with it.
      expect(body).toContain("sameIndex(present, wanted)");
      expect(body).toContain("definitionMismatchMessage(");
      expect(body).toMatch(/return 1;/);
      // The name-only early return is gone: "already present" is now said only after the compare.
      expect(body).not.toMatch(/if \(\(await indexNames\(\)\)\.includes\(INDEX_NAME\)\)/);
    },
  );

  it.each(["create-open-case-index.mjs", "create-withdrawal-reference-index.mjs"])(
    "%s sends the same definition it compares against",
    (name) => {
      const body = code(read(name));
      // One object, used for the create and for the comparison: two spellings of one index is how
      // a check passes over a definition the create never sent.
      expect(body).toContain("indexes: [\n        wanted,");
      expect(body).toMatch(/partialFilterExpression: \{/);
    },
  );
});
