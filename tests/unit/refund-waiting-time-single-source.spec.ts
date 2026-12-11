// One waiting time, one place (from the review of the refund copy).
//
// "5 to 10 business days" was written twice: as REFUND_WAITING_TIME in
// apps/order-service/src/utils/buyer-refund-copy.ts, and as a literal inside the
// "refunded" sentence in packages/utils/refund-copy.ts - whose own header says
// the set of sentences lives in one place. Two copies of one promise is how "a
// few days" and "5 to 10 business days" ended up in the same product before, and
// a change to one would leave the order page and the order list disagreeing about
// the same refund.
//
// packages cannot import from apps, so the constant lives in packages and the
// order service re-exports it for its own callers.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REFUND_WAITING_TIME, refundLineFor } from "../../packages/utils/refund-copy";
import { REFUND_WAITING_TIME as SERVICE_WAITING_TIME } from "../../apps/order-service/src/utils/buyer-refund-copy";

const root = join(__dirname, "..", "..");
const source = (file: string) => readFileSync(join(root, file), "utf8");
const occurrences = (text: string) => text.split("5 to 10 business days").length - 1;

/** Every TypeScript source file under a directory, skipping build output and deps. */
const sourceFiles = (dir: string): string[] => {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (/\.(ts|tsx|ejs)$/.test(entry.name)) found.push(path);
  }
  return found;
};

describe("the waiting time a refund promise names", () => {
  it("is one value, whichever module a caller imports it from", () => {
    expect(SERVICE_WAITING_TIME).toBe(REFUND_WAITING_TIME);
  });

  it("is the same string the order page's refunded sentence carries", () => {
    expect(refundLineFor("refunded")).toContain(REFUND_WAITING_TIME);
    expect(refundLineFor("refunded", "card")).toContain(REFUND_WAITING_TIME);
    // A cash refund is handed over, so it must not name a statement at all.
    expect(refundLineFor("refunded", "cash")).not.toContain(REFUND_WAITING_TIME);
  });

  it("is written once in the whole source tree, not retyped anywhere", () => {
    // Counted across every source file rather than over the two that were remembered. A
    // count over named files guards the files someone thought of: the next cut puts a
    // third copy in a third file and stays green, which is exactly how a comment in
    // order-state.ts carried the words while this spec was reading two files. The tree
    // is the unit that stays honest.
    const files = sourceFiles(join(root, "packages")).concat(sourceFiles(join(root, "apps")));
    const hits = files
      .map((file) => ({ file, count: occurrences(readFileSync(file, "utf8")) }))
      .filter((hit) => hit.count > 0);

    expect(hits.map((hit) => hit.file.replace(root + "/", ""))).toEqual([
      "packages/utils/refund-copy.ts",
    ]);
    // And in that one file, once: the constant, never a sentence.
    expect(hits[0].count).toBe(1);
    // The service keeps the words nowhere: it re-exports the constant.
    expect(occurrences(source("apps/order-service/src/utils/buyer-refund-copy.ts"))).toBe(0);
  });
});
