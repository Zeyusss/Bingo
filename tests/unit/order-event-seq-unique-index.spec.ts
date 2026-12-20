// The order log's number is an identity, and until now nothing in the database refused it twice.
//
// The writer derives `seq` from the order's version in the same transaction that writes it, and on
// a row whose version stored no value that derivation can take a number the log already holds: the
// insert succeeds, the log reads `[1, 1]`, and every reader that folds `orderBy seq desc take 1`
// picks between two facts at one number. A replay cannot tell which of them happened.
//
// So the pair is unique in the schema, and the case is a schema assertion on purpose: the compiler
// cannot be the instrument for a constraint the database enforces, and the deploy checklist is where
// the build is gated. What this pins is that the declaration is there, that it replaced the plain
// index rather than sitting beside it, and that the checklist no longer says the index is missing -
// the sentence that was true before this change and would be a lie after it.
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "..", "..");
const schema = readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8");

const modelBlock = (name: string): string => {
  const start = schema.indexOf(`model ${name} {`);
  expect(start).toBeGreaterThan(-1);
  const end = schema.indexOf("\n}", start);
  expect(end).toBeGreaterThan(start);
  return schema.slice(start, end);
};

describe("order_events declares the log's position unique", () => {
  const block = modelBlock("order_events");

  it("declares the pair unique", () => {
    expect(block).toContain("@@unique([orderId, seq])");
  });

  it("does not also declare the plain index on the same pair", () => {
    // A unique index answers every lookup the plain one did. Keeping both would leave two indexes
    // on one key, which is a second thing to keep true and a second place for the pair to mean
    // something different.
    expect(block).not.toContain("@@index([orderId, seq])");
  });

  it("keeps the two indexes the readers actually need", () => {
    expect(block).toContain("@@index([orderId, at])");
    expect(block).toContain("@@index([kind, at])");
  });

  it("keeps seq a declared Int, which is what the pair is a pair of", () => {
    expect(block).toMatch(/\bseq\s+Int\b/);
  });
});

describe("the deploy checklist gates the push on the scan", () => {
  const deploy = readFileSync(join(ROOT, "DEPLOY.md"), "utf8");

  it("names the scan that has to come back clean before the index builds", () => {
    expect(deploy).toContain("node scripts/order-event-seq-duplicates.js");
  });

  it("no longer says the index is missing from the schema", () => {
    // That sentence was true while the scan was the whole guard. With the index declared it is the
    // kind of stale claim this repository has spent the week removing: a reader who follows it
    // concludes there is nothing to build.
    expect(deploy).not.toContain("The index itself is not in the schema yet");
  });
});
