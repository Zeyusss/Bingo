// The case sweep's two marked reads have an index behind them, and this is what says so.
//
// `staleFreezeWhere()` filters `fundsFrozenAt` and `openCaseId` present and the pass orders by
// `updatedAt` with `take AUTO_DECIDE_BATCH`; `markedOrderWhere()` filters `openCaseId` present and
// reads every id. The page is bounded by the batch and the scan was not: with neither column
// indexed, both reads were collection scans every quarter hour, growing with every order that
// carries a mark.
//
// What a case here can and cannot establish, said rather than left to a reader. It cannot pin the
// query plan - that needs a real collection with a real index and `explain()`, and this suite has
// neither. What it can pin is that the schema declares the indexes the two reads need, and that the
// reads still filter the columns those indexes cover: a where that moves to a different column is
// the change that quietly leaves the index behind, so it reds here rather than showing up as a slow
// sweep months later.
//
// The schema is read the way `message-unique-read-shape.spec.ts` reads its model, and the parse is
// exercised against a schema that has lost one of the two, so a parse that stopped finding indexes
// reds this file instead of approving the schema.
jest.mock("node-cron", () => ({ __esModule: true, default: { schedule: jest.fn(() => ({ stop: jest.fn() })) } }));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  setFundsFrozen: jest.fn(),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { markedOrderWhere, staleFreezeWhere } from "../../apps/order-service/src/jobs/case-sweep.job";

// The opener and the close are matched at any indent, and the whole block is read from the text
// rather than from a `split` that assumes the model starts in column one. A model written with a
// leading space - `prisma/schema.prisma` closes `model participant` with a single-space ` }` - would
// otherwise split into nothing here, and a `[1]` that is `undefined` throws only if someone looks:
// the failure this shape produces is an empty index list that passes.
const ordersBlockOf = (schema: string): string => {
  const block = /^\s*model orders\s*\{([\s\S]*?)^\s*\}/m.exec(schema)?.[1];
  if (!block) throw new Error("prisma/schema.prisma has no `model orders`; this suite reads it for the index list");
  return block;
};

const indexesOf = (block: string): string[][] =>
  [...block.matchAll(/@@index\(\[([^\]]+)\]\)/g)].map((match) =>
    match[1].split(",").map((field) => field.trim()),
  );

/** The columns some index leads with - the ones a `where` on that column alone can use. */
const ledBy = (indexes: string[][], column: string): string[][] =>
  indexes.filter((index) => index[0] === column);

const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");
const orders = ordersBlockOf(schema);
const indexes = indexesOf(orders);

describe("the block reader", () => {
  it("finds the model when its opener and its close are indented", () => {
    // The shape that broke the prisma double's parse: an opener that does not start in column one,
    // and a close that is ` }`. A reader that split on `^model` would answer undefined here, and
    // the assertions that use it would then run over an empty list and pass.
    const indented = `  model orders {\n    id String\n    @@index([openCaseId])\n }\nmodel after {\n  id String\n}`;
    const block = ordersBlockOf(indented);
    expect(block).toContain("@@index([openCaseId])");
    expect(block).not.toContain("model after");
    expect(indexesOf(block)).toEqual([["openCaseId"]]);
  });
});

describe("the orders indexes the case sweep's marked reads need", () => {
  it("declares an index that leads with each column the sweep filters on", () => {
    expect(ledBy(indexes, "fundsFrozenAt")).toEqual([["fundsFrozenAt"]]);
    expect(ledBy(indexes, "openCaseId")).toEqual([["openCaseId"]]);
  });

  it("does not declare a second index on either column", () => {
    // A duplicate is the failure the row asked to be checked for: the indexes that were there on
    // 11 Dec were listed and none covered these two columns, so exactly one each is the answer.
    expect(indexes.filter((index) => index[0] === "fundsFrozenAt")).toHaveLength(1);
    expect(indexes.filter((index) => index[0] === "openCaseId")).toHaveLength(1);
  });

  it("keeps the sweep's two reads on the columns those indexes cover", () => {
    // A where that grows a column, or moves to another one, leaves the index behind without
    // failing anything: the query still answers, it just stops being cheap.
    expect(Object.keys(staleFreezeWhere()).sort()).toEqual(["fundsFrozenAt", "openCaseId"]);
    expect(Object.keys(markedOrderWhere())).toEqual(["openCaseId"]);
    expect(staleFreezeWhere()).toEqual({ fundsFrozenAt: { not: null }, openCaseId: { not: null } });
    expect(markedOrderWhere()).toEqual({ openCaseId: { not: null } });
  });

  it("reds on a schema that has lost one of them", () => {
    // The parse is only worth the pin if it can fail: the same assertions, run against the schema
    // with the `openCaseId` index removed, must not hold.
    const stripped = orders.replace("  @@index([openCaseId])\n", "");
    expect(ledBy(indexesOf(stripped), "openCaseId")).toEqual([]);
    expect(stripped).not.toBe(orders);
  });
});
