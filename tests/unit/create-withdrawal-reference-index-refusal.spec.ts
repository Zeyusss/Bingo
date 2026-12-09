// What a refused withdrawal-reference index build tells the person who ran it.
//
// The build is refused when one shop already carries one rail reference on two
// requests, and the deploy stops there. Until now the message said "Refused" and
// sent the reader to another script: it named neither the shop nor the reference,
// and it never said the deploy had not gone out - so a pipeline that reported the
// step as failed still left the reader to work out that the new image was never
// started and the pods still serving are the old ones, with the guard absent.
//
// This is a structural check rather than an executed run, and the reason is in the
// script: it is an ES module that calls main() on import and needs a live MongoDB
// client, so a jest spec cannot import it and drive the refusal without a server.
// What it can do is hold the two things that were missing to the source, and hold
// the group query to the shape the check script uses, so the two cannot disagree
// about what a shared reference is.
import fs from "fs";
import path from "path";

const read = (name: string) => fs.readFileSync(path.join(__dirname, "../../scripts", name), "utf8");

const create = read("create-withdrawal-reference-index.mjs");
const check = read("check-shared-payout-references.mjs");

// Comments are dropped first, so a comment cannot make the checks pass.
const code = (source: string) =>
  source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
    .join("\n");

it("names the shop and the reference that blocked the build", () => {
  const body = code(create);
  expect(body).toContain("SHARED ${reference} on shop ${shop}");
  expect(body).toContain("blockingGroups()");
  // The reference and the shop both come out of the group, not out of the error.
  expect(body).toContain("group?._id?.shopId");
  expect(body).toContain("group?._id?.payoutReference");
});

it("says the release did not go out, and that the running code has no guard", () => {
  const body = code(create);
  expect(body).toContain("The release did not go out");
  expect(body).toContain("the new image never started");
  expect(body).toContain("the pods still serving");
  expect(body).toContain("the guard is absent on the code that is running");
  // A refusal is still a failure: the deploy must not read as success.
  expect(body).toMatch(/return 1;/);
});

it("reads the blocking groups the way the check script does", () => {
  const created = code(create);
  const checked = code(check);
  // The same match: only rows that carry a reference, which is what the index covers.
  for (const source of [created, checked]) {
    expect(source).toContain('{ $match: { payoutReference: { $gt: "" } } }');
    expect(source).toContain("_id: { shopId: \"$shopId\", payoutReference: \"$payoutReference\" }");
    expect(source).toContain("{ $match: { n: { $gt: 1 } } }");
  }
});
