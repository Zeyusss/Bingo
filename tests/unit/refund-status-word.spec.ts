// `manual_settled` is a case row's state, not an order's, and nothing enforced that.
//
// The decided-refund list carries the word because a refund a person settled is on the record
// whether the column or the case says so, and that is the right answer for the readers. What
// the list cannot say is that the word is not writable here - and a word that readers accept
// is a word a writer will eventually reach for. RS2 in scripts/check-refund-status-one-writer.js
// is that sentence made mechanical: it walks the writers of `orders.refundStatus` and refuses
// this one value. RS1 in the same file says where the column may be written; RS2 says which
// word may not be written to it. They are proved apart because they fail apart: a second
// writer is a defect at any value, and this word is a defect at any writer.
//
// Both halves are here. A scan that only ever reports problems is a scan a rename can switch
// off, so `read` is asserted against the RS1 walk - the same count from two rules that share
// one resolver - and every shape that must be left alone is a shape a name-based rule reports
// and a person then learns to ignore.
import fs from "fs";
import os from "os";
import path from "path";

const { scanFile, scanForbiddenWord, FIELD, RULE, WORD_RULE, CASE_ONLY_WORD } = require("../../scripts/check-refund-status-one-writer");

const writes = (text: string) => scanFile("fixture.ts", text).findings;
const refused = (text: string) => writes(text).filter((finding: any) => finding.value === CASE_ONLY_WORD);

describe("the rule reads the column it is named for", () => {
  it("names the column and a rule id of its own", () => {
    expect(FIELD).toBe("refundStatus");
    expect(CASE_ONLY_WORD).toBe("manual_settled");
    expect(WORD_RULE).toBe("RS2");
    expect(RULE).toBe("RS1");
  });
});

describe("it refuses the word written to orders.refundStatus", () => {
  it("in the data of an updateMany", () => {
    const text = `async function close() { await tx.orders.updateMany({ where: { id: order.id }, data: { refundStatus: "manual_settled" } }); }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].how).toBe("updateMany via data");
    expect(refused(text)[0].fn).toBe("close");
  });

  it("in the create of a new order", () => {
    const text = `async function place() { return tx.orders.create({ data: { total: 100, refundStatus: "manual_settled" } }); }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].how).toBe("create via data");
  });

  it("through a const that names the word, because that is how a scan gets dodged", () => {
    const text = `async function settle() {
      const settled = "manual_settled";
      await tx.orders.updateMany({ where: { id: order.id }, data: { refundStatus: settled } });
    }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].value).toBe(CASE_ONLY_WORD);
  });

  it("in a data object built first and written second", () => {
    const text = `async function settle() {
      const data = { refundStatus: "manual_settled" };
      await tx.orders.update({ where: { id: order.id }, data: data });
    }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].how).toBe("update via data");
  });
});

describe("it leaves alone every shape that is not this defect", () => {
  it("a case row, which is where the word belongs", () => {
    const text = `async function decide() { await tx.order_cases.update({ where: { id: c.id }, data: { refundStatus: "manual_settled" } }); }`;
    expect(writes(text)).toEqual([]);
  });

  it("a where clause that asks for the word", () => {
    const text = `async function find() { return tx.orders.findMany({ where: { refundStatus: "manual_settled" } }); }`;
    expect(writes(text)).toEqual([]);
  });

  it("a returned view that carries it", () => {
    const text = `const view = (row) => ({ ...row, refundStatus: "manual_settled" });`;
    expect(writes(text)).toEqual([]);
    expect(scanFile("fixture.ts", text).ignored).toHaveLength(1);
  });

  // The case that keeps the rule narrow: a write of a legitimate word is still a write, and
  // RS1 reports it. RS2 must say nothing about it, or the rule would be refusing the column
  // rather than one word on it.
  it("an allowed write of a legitimate word", () => {
    const text = `async function mark() { await tx.orders.updateMany({ where: { id: order.id }, data: { refundStatus: "refunded" } }); }`;
    expect(writes(text)).toHaveLength(1);
    expect(refused(text)).toEqual([]);
  });

  it("a value the scan cannot read as a literal", () => {
    const text = `async function promote(input) { await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : "refunded" } }); }`;
    expect(writes(text)).toHaveLength(1);
    expect(writes(text)[0].value).toBeNull();
    expect(refused(text)).toEqual([]);
  });
});

// The shapes above prove the resolver. These prove the walk and the filter that turns a
// resolved write into a finding, on a tree written to a temp directory - the same path the
// real run takes, without touching the repository.
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refund-word-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

describe("the walk and the filter, on a tree of their own", () => {
  it("reports a write of the word to the column", () => {
    const root = tree({
      "settle.ts": `export async function settle(tx: any, id: string) { await tx.orders.updateMany({ where: { id }, data: { refundStatus: "manual_settled" } }); }`,
    });
    const result = scanForbiddenWord({ rootDir: root, roots: ["."] });
    expect(result.findings).toHaveLength(1);
    expect(result.read).toBe(1);
  });

  it("reports nothing for a tree whose only write is a case row", () => {
    const root = tree({
      "decide.ts": `export async function decide(tx: any, id: string) { await tx.order_cases.update({ where: { id }, data: { refundStatus: "manual_settled" } }); }`,
    });
    const result = scanForbiddenWord({ rootDir: root, roots: ["."] });
    expect(result.findings).toEqual([]);
    // No orders write was resolved, which is the truth about this tree rather than a failure
    // of the walk - the positive control is asserted where writes exist.
    expect(result.read).toBe(0);
  });

  it("reports nothing for a legitimate word, while still counting the write it read", () => {
    const root = tree({
      "mark.ts": `export async function mark(tx: any, id: string) { await tx.orders.updateMany({ where: { id }, data: { refundStatus: "refunded" } }); }`,
    });
    const result = scanForbiddenWord({ rootDir: root, roots: ["."] });
    expect(result.findings).toEqual([]);
    expect(result.read).toBe(1);
  });
});

describe("on the tree it runs against", () => {
  const root = path.join(__dirname, "../..");

  it("reads every writer of the column, and refuses none of them today", () => {
    const result = scanForbiddenWord({ rootDir: root });
    expect(result.rule).toBe(WORD_RULE);
    expect(result.findings).toEqual([]);
    // The positive control: the walk resolved writes, so a green run is a run that looked.
    expect(result.read).toBeGreaterThan(0);
  });

  it("reads the same writers RS1 reads, from one resolver", () => {
    const { scan } = require("../../scripts/check-refund-status-one-writer");
    const rs1 = scan({ rootDir: root });
    expect(rs1.problems).toEqual([]);
    expect(scanForbiddenWord({ rootDir: root }).read).toBe(rs1.findings.length);
  });

  it("would catch the word if a writer put it there", () => {
    // The three writers that legitimately set it write order_cases, so the count of order-side
    // writes is what a real regression would add to. Asserted as a shape rather than a number:
    // the word in a case-decision statement is not a finding, and the same statement written
    // against `orders` is.
    const asCase = `await tx.order_cases.update({ where: { id: c.id }, data: { refundStatus: "manual_settled" } });`;
    const asOrder = `await tx.orders.update({ where: { id: c.orderId }, data: { refundStatus: "manual_settled" } });`;
    expect(refused(asCase)).toEqual([]);
    expect(refused(asOrder)).toHaveLength(1);
  });
});
