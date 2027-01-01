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
// The rule's own filter: a word in the set the write can put on the column.
const refused = (text: string) => writes(text).filter((finding: any) => (finding.words ?? []).includes(CASE_ONLY_WORD));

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

  // A conditional is read as the set of words its arms can write. That is not a guess at
  // which arm runs - it is the honest reading of a value with two of them - and the rule
  // refuses a word in the set, so a two-word choice at the write is covered rather than
  // assumed away.
  it("a two-arm value, as the set of words it can write", () => {
    const text = `async function promote(input) { await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : "refunded" } }); }`;
    expect(writes(text)).toHaveLength(1);
    expect(writes(text)[0].words).toEqual(["pending", "refunded"]);
    expect(writes(text)[0].value).toBeNull();
    expect(refused(text)).toEqual([]);
  });

  it("a two-arm value with the word in one arm", () => {
    const text = `async function promote(input) { await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "manual_settled" : "refunded" } }); }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].words).toEqual(["manual_settled", "refunded"]);
  });
});

describe("it follows a descriptor, because one descriptor is one point that fans out", () => {
  // The shape the tree actually has: `refundStatusPromotion` returns `{ where, data }`, three
  // writers reach it, and two of them read `.data.refundStatus` off a local. A rule that
  // stopped at the call site would read a green over all three.
  it("in the same file, through a local built from the call", () => {
    const text = `
      const refundStatusPromotion = (input) => ({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : "refunded" } });
      async function clear(input) {
        const statusPromotion = refundStatusPromotion({ orderId: input.orderId, pending: input.pending });
        await tx.orders.updateMany({ where: statusPromotion.where, data: { refundStatus: statusPromotion.data.refundStatus } });
      }`;
    // Two findings in this source and both are the descriptor: its own definition is a
    // "returned write descriptor" to RS1, which is why the real allow-list names it. The call
    // site is the one carrying `via`.
    const atTheWrite = writes(text).filter((finding: any) => finding.via);
    expect(atTheWrite).toHaveLength(1);
    expect(atTheWrite[0].via).toBe("refundStatusPromotion");
    expect(atTheWrite[0].words).toEqual(["pending", "refunded"]);
    expect(refused(text)).toEqual([]);
  });

  it("through a destructured hand-off", () => {
    const text = `
      const refundStatusPromotion = (input) => ({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : "refunded" } });
      async function recover(input) {
        const { where: promotionWhere, data: promotionData } = refundStatusPromotion({ orderId: input.orderId });
        await tx.orders.updateMany({ where: promotionWhere, data: { refundStatus: promotionData.refundStatus } });
      }`;
    expect(writes(text).filter((finding: any) => finding.via)).toHaveLength(1);
  });

  it("and reds when one arm of that descriptor carries the word, naming the descriptor", () => {
    const text = `
      const refundStatusPromotion = (input) => ({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "manual_settled" : "refunded" } });
      async function clear(input) {
        const statusPromotion = refundStatusPromotion({ orderId: input.orderId, pending: input.pending });
        await tx.orders.updateMany({ where: statusPromotion.where, data: { refundStatus: statusPromotion.data.refundStatus } });
      }`;
    const found = refused(text).filter((finding: any) => finding.via);
    expect(found).toHaveLength(1);
    expect(found[0].via).toBe("refundStatusPromotion");
    expect(found[0].words).toEqual(["manual_settled", "refunded"]);
  });

  it("across an import, which is where two of the three real callers sit", () => {
    const root = tree({
      "descriptor.ts": `export const refundStatusPromotion = (input: any) => ({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : "refunded" } });`,
      "clear.ts": `import { refundStatusPromotion } from "./descriptor";
        export async function clear(tx: any, input: any) {
          const { data: promotionData } = refundStatusPromotion({ orderId: input.orderId });
          await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: promotionData.refundStatus } });
        }`,
    });
    const result = scanForbiddenWord({ rootDir: root, roots: ["."] });
    expect(result.findings).toEqual([]);
    // Two writes read: the descriptor's own definition, and the call site that spreads it.
    expect(result.read).toBe(2);
  });

  it("and across an import when the descriptor carries the word", () => {
    const root = tree({
      "descriptor.ts": `export const refundStatusPromotion = (input: any) => ({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "manual_settled" : "refunded" } });`,
      "clear.ts": `import { refundStatusPromotion } from "./descriptor";
        export async function clear(tx: any, input: any) {
          const { data: promotionData } = refundStatusPromotion({ orderId: input.orderId });
          await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: promotionData.refundStatus } });
        }`,
    });
    const result = scanForbiddenWord({ rootDir: root, roots: ["."] });
    const atTheWrite = result.findings.filter((finding: any) => finding.via);
    expect(atTheWrite).toHaveLength(1);
    expect(atTheWrite[0].via).toBe("refundStatusPromotion");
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

// A resolved set is not a vocabulary, so the rule cannot be the whole guard. It refuses a word
// it can read; a descriptor that gains a third LEGITIMATE word still resolves to a set the rule
// has no opinion about, and the green that follows would be a green over a widened vocabulary.
// The mitigation is a pin per descriptor, the way refund-status-list-wiring pins the lists: the
// arm set is written down, so widening it is a diff a person reads.
describe("the arm set of every descriptor the rule resolves through is pinned", () => {
  const root = path.join(__dirname, "../..");

  it("pins refundStatusPromotion to the two words its arms write", () => {
    const { scan } = require("../../scripts/check-refund-status-one-writer");
    const byDescriptor: Record<string, string[]> = {};
    for (const finding of scan({ rootDir: root }).findings.filter((f: any) => f.via)) {
      byDescriptor[finding.via] = finding.words;
    }
    // One descriptor today, two words, and both callers resolving to the same set. A third
    // legitimate word moves this object and reds here - which is the only thing that would
    // notice, because a word the rule does not forbid is a word it says nothing about.
    expect(byDescriptor).toEqual({ refundStatusPromotion: ["pending", "refunded"] });
  });

  it("is needed because a third legitimate word passes the rule", () => {
    const text = `async function promote(input) { await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : input.unverified ? "unverified" : "refunded" } }); }`;
    expect(writes(text)[0].words).toEqual(["pending", "unverified", "refunded"]);
    expect(refused(text)).toEqual([]);
  });

  it("and a third word that IS the forbidden one still reds the rule", () => {
    const text = `async function promote(input) { await tx.orders.updateMany({ where: { id: input.orderId }, data: { refundStatus: input.pending ? "pending" : input.unverified ? "manual_settled" : "refunded" } }); }`;
    expect(refused(text)).toHaveLength(1);
    expect(refused(text)[0].words).toContain(CASE_ONLY_WORD);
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
    // The population is pinned, not just the verdict. `problems` stays empty when a writer leaves
    // the walk - an entry that matches nothing is reported, but a write that is no longer seen is
    // only visible in this count. A cut that moved two refundStatus writes into a const took the
    // census from 29 to 27 with every entry still consistent and every case still green; this is
    // the assertion that would have said so.
    // 30 on 2026-12-23, when the sweep's refusal arm began writing `manual` with the refusal stamp:
    // one more writer of the column in the tree, and one entry added beside it.
    //
    // 31 on 2026-12-24: the refund obligation's record became two arms - the full record on a row
    // carrying no figure, and `refundStatus: "pending"` alone on a row that already carries one, so
    // the write no longer prices a row whose figure is a case's. One more statement writing the
    // column, counted rather than exempted.
    // refundUnverifiedTransition adds one allow-listed writer of unverified.
    //
    // 33 on 2026-12-26: the sweep's catch writes `manual` when the throw it caught was a provider
    // refusal, so the tree writes one more statement of the column, and the entry beside it says
    // why a refusal the provider named is an answer rather than a row nobody managed to ask about.
    // 39 since row 4,439: four closes now write the column on two arms each, and the
    // lost-chargeback close's disputed-stamp clear is a second statement in that function. The
    // number is the tree's, not the register's - this case exists so the two rules cannot disagree
    // about what a write is, and it moves with the tree rather than with an entry.
    expect(rs1.findings.length).toBe(39);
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
