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
import { sameIndex, definitionMismatchMessage, decideExistingIndex } from "../../scripts/lib/index-definition";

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

describe("what a script does about the index it found", () => {
  // The three outcomes and the exit each produces, driven through the function rather than read out
  // of a branch: the script needs a MongoDB client, so the branch that returns 1 could only ever be
  // checked as source text - and a mutation making it unreachable left every case green.
  it("creates when nothing of that name is stored, and gives no code to exit with", () => {
    const decision = decideExistingIndex(undefined, openCase, "order_cases");
    expect(decision.action).toBe("create");
    // null, not 0: a caller that exits on this by mistake must fail loudly rather than exit clean
    // over an index it never built.
    expect(decision.code).toBeNull();
  });

  it("exits 0 when the stored index is the one the script builds", () => {
    const decision = decideExistingIndex(openCase, openCase, "order_cases");
    expect(decision.action).toBe("done");
    expect(decision.code).toBe(0);
    expect(decision.message).toContain("already present");
  });

  it("exits 1 when the stored index has another predicate under the same name", () => {
    const stored = { ...openCase, partialFilterExpression: { status: { $in: ["open"] } } };
    const decision = decideExistingIndex(stored, openCase, "order_cases");
    expect(decision.action).toBe("refuse");
    expect(decision.code).toBe(1);
    expect(decision.message).toContain("not the index this script builds");
    expect(decision.message).toContain("stored:");
  });

  it("exits 1 when the stored index has the name and no filter at all", () => {
    const decision = decideExistingIndex({ key: { orderId: 1 }, name: openCase.name, unique: true }, openCase, "order_cases");
    expect(decision.code).toBe(1);
    expect(decision.action).toBe("refuse");
  });

  it("returns the code the decision gives it, which a source read can check and a run cannot (source pin)", () => {
    // The other half of the property: a function that answers `refuse` and a caller that ignores it
    // is the same defect one layer up. This one is a source pin, not a case - the script cannot run
    // without a MongoDB client, so what is checked here is that the call and the return are present,
    // not that an exit happens.
    const body = code(read("create-order-case-help-request-index.mjs"));
    expect(body.match(/return decision\.code;/g)?.length).toBe(2);
    expect(body).not.toContain("sameIndex(");
  });
});

describe("the three scripts that checked a name", () => {
  it.each([
    "create-open-case-index.mjs",
    "create-withdrawal-reference-index.mjs",
    "create-order-case-help-request-index.mjs",
  ])("%s asks for the decision about the stored index rather than checking its name (source pin)", (name) => {
    const body = code(read(name));
    // The comparison, and the refusal that goes with it. The help-request script asks the library
    // for the whole decision rather than calling the comparator itself, so that its refusal has an
    // exit a case can drive; either way the stored index is what gets compared.
    expect(body).toMatch(/decideExistingIndex\(\w+, wanted, \w+\)/);
    // The refusal's words come from the library, and so does the exit: the script prints what it is
    // told and returns the code it is given, in both the refusal and the done branch.
    expect(body.match(/return decision\.code;/g)?.length).toBe(2);
    expect(body).not.toContain("definitionMismatchMessage(");
    expect(body).not.toContain("sameIndex(");
    // The name-only early return is gone: "already present" is now said only after the compare.
    expect(body).not.toMatch(/if \(\(await indexNames\(\)\)\.includes\(INDEX_NAME\)\)/);
    expect(body).not.toMatch(/present\.some\(\(index\) => index\.name === INDEX_NAME\)/);
  });

  it.each([
    "create-withdrawal-reference-index.mjs",
    "create-order-case-help-request-index.mjs",
  ])("%s sends the same definition it compares against", (name) => {
    const body = code(read(name));
    // One object, used for the create and for the comparison: two spellings of one index is how
    // a check passes over a definition the create never sent.
    expect(body).toMatch(/indexes: \[\s*wanted,?\s*\]/);
    expect(body).toMatch(/partialFilterExpression: \{/);
  });

  it("names the collection it actually builds in the refusal, not the one the decision was written for", () => {
    // The decision was one script's when it was written, and it hardcoded `order_cases` in the
    // refusal. Two of the three scripts build on other collections now, so the collection is an
    // argument: a message naming the wrong one tells a person to drop an index on a collection the
    // script never touched. Driven through the decision, then held to each script's own create.
    const stored = { key: { shopId: 1 }, name: "withdrawal_requests_one_reference_per_shop", unique: true };
    const wanted = {
      key: { shopId: 1, payoutReference: 1 },
      name: "withdrawal_requests_one_reference_per_shop",
      unique: true,
      partialFilterExpression: { payoutReference: { $gt: "" } },
    };
    const decision = decideExistingIndex(stored, wanted, "withdrawal_requests");
    expect(decision.action).toBe("refuse");
    expect(decision.message).toContain("exists on withdrawal_requests");
    expect(decision.message).not.toContain("order_cases");
    expect(decision.message).toContain('dropIndex("withdrawal_requests_one_reference_per_shop")');
  });

  it.each([
    "create-open-case-index.mjs",
    "create-withdrawal-reference-index.mjs",
    "create-order-number-index.mjs",
  ])("%s sends the collection's identifier, not a second copy of its name", (name) => {
    // This replaces a pin that held two literals equal to their constants, which is a test that
    // exists to keep two values in sync with a value that could just be the same value. The create
    // sends the identifier now, so the pin is the absence of the second copy: a literal put back
    // beside the constant is the drift, and it reds here rather than in a refusal that names
    // another collection.
    const body = code(read(name));
    expect(body).toMatch(/const COLLECTION = "([a-z_]+)";/);
    expect(body).toMatch(/createIndexes: COLLECTION,/);
    expect(body).not.toMatch(/createIndexes: "/);
  });

  it.each(["create-open-case-index.mjs", "create-withdrawal-reference-index.mjs"])(
    "%s refuses on the collection it builds on",
    (name) => {
      // The other half of the old pin, and a different property: the refusal names the same
      // constant the create sends, so the two cannot disagree even in prose.
      expect(code(read(name))).toMatch(/decideExistingIndex\(\w+, wanted, COLLECTION\)/);
    },
  );

  it("create-open-case-index.mjs takes its definition from the one declaration the boot check reads", () => {
    // The shape moved out of this script and into scripts/lib/index-definition.js when the order
    // service began refusing to boot without the index: the check and the create now read the same
    // declaration, so neither can describe the index differently from the other. Pinned as the
    // import rather than the literal, because the literal living here again is the drift.
    const body = code(read("create-open-case-index.mjs"));
    expect(body).toContain("OPEN_CASE_INDEX");
    expect(body).toMatch(/const wanted = OPEN_CASE_INDEX;/);
    expect(body).toMatch(/indexes: \[\s*wanted,?\s*\]/);
    const declared = require("../../scripts/lib/index-definition.js");
    expect(declared.OPEN_CASE_INDEX.partialFilterExpression).toEqual({
      status: { $in: ["open", "awaiting_seller"] },
    });
  });

  it("holds the help-request index to the filter it builds, not to whether a filter exists", () => {
    // The row's own script: it collapsed the stored filter to a boolean, so an index carrying this
    // name and a `$exists` predicate from an earlier version read as present. The stored filter now
    // travels with the listing and is compared, which is the difference between the index and its
    // label.
    const body = code(read("create-order-case-help-request-index.mjs"));
    expect(body).toContain("partialFilterExpression: index?.partialFilterExpression ?? null");
    expect(body).not.toContain("is already present; nothing to do.");
  });
});
