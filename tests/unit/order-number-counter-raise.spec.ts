// The counter raise: a refused update does not throw, and a miss is not a failure on its own.
//
// scripts/create-order-number-index.mjs raised order_number_counter to the high-water with the
// reply thrown away (`void raised`), so a refused update - ok: 1, a count of zero and a
// writeErrors entry - printed "has been raised to <n>" and exited 0 over exactly the state that
// refuses every checkout. The decision is a pure function now (scripts/lib/order-number-counter.js)
// so this case can drive the reply shapes without a database, and the script's own use of it is
// pinned below, because a helper nothing calls would leave the script as it was.
import fs from "node:fs";
import path from "node:path";
import { counterIsBehind, raiseOutcome, refusalOf } from "../../scripts/lib/order-number-counter";

const ROOT = path.join(__dirname, "..", "..");
// The path is written out rather than built from a variable: scripts/spec-text-reads.js records a
// literal read in tests/spec-text-reads.json, so a change to the script selects this spec.
const source = fs.readFileSync(path.join(ROOT, "scripts/create-order-number-index.mjs"), "utf8");
// Comments are dropped before the source pins: a comment explaining the old line must not count
// as the line, in either direction.
const code = source
  .split("\n")
  .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
  .join("\n");

describe("a refused raise is read off the reply", () => {
  it("answers the server's refusal from an ok: 1 reply that carries one", () => {
    const refusal = refusalOf({
      ok: 1,
      n: 0,
      nModified: 0,
      writeErrors: [{ index: 0, code: 121, errmsg: "Document failed validation" }],
    });
    expect(refusal).toEqual({ index: 0, code: 121, errmsg: "Document failed validation" });
  });

  it("answers nothing for a reply that refused nothing", () => {
    expect(refusalOf({ ok: 1, n: 1, nModified: 1 })).toBeNull();
    expect(refusalOf({ ok: 1, nModified: 1, writeErrors: [] })).toBeNull();
    expect(refusalOf(undefined)).toBeNull();
  });
});

describe("what the raise left behind", () => {
  it("reads a moved row as the raise", () => {
    expect(raiseOutcome({ moved: 1, highest: 1050, readBackSeq: undefined })).toEqual({
      outcome: "raised",
      seq: 1050,
    });
  });

  it("reads a miss with the counter at or above the high-water as another run's raise", () => {
    expect(raiseOutcome({ moved: 0, highest: 1050, readBackSeq: 1050 })).toEqual({
      outcome: "already-raised",
      seq: 1050,
    });
    expect(raiseOutcome({ moved: 0, highest: 1050, readBackSeq: 1061 })).toEqual({
      outcome: "already-raised",
      seq: 1061,
    });
  });

  it("reads a miss with the counter still behind as a raise that did not land", () => {
    expect(raiseOutcome({ moved: 0, highest: 1050, readBackSeq: 1000 })).toEqual({
      outcome: "not-landed",
      seq: null,
    });
  });

  it("does not read an unreadable counter as a raise", () => {
    expect(raiseOutcome({ moved: 0, highest: 1050, readBackSeq: undefined })).toEqual({
      outcome: "not-landed",
      seq: null,
    });
    expect(raiseOutcome({ moved: 0, highest: 1050, readBackSeq: "not-a-number" })).toEqual({
      outcome: "not-landed",
      seq: null,
    });
  });
});

describe("whether the counter is behind the orders", () => {
  it("is behind below the high-water and not at or above it", () => {
    expect(counterIsBehind(1000, 1050)).toBe(true);
    expect(counterIsBehind(1050, 1050)).toBe(false);
    expect(counterIsBehind(1061, 1050)).toBe(false);
  });

  it("has nothing to compare when no order carries a readable number", () => {
    expect(counterIsBehind(1000, null)).toBe(false);
  });

  it("is behind when the stored value cannot be read, because the run cannot say it is ahead", () => {
    expect(counterIsBehind(undefined, 1050)).toBe(true);
    expect(counterIsBehind("not-a-number", 1050)).toBe(true);
  });
});

describe("the script reads the reply and compares the counter, rather than logging the call", () => {
  it("uses the decision the cases above drive", () => {
    expect(code).toContain("refusalOf(raised)");
    expect(code).toContain("raiseOutcome({ moved, highest, readBackSeq: after?.seq })");
    expect(code).toContain("counterIsBehind(seq, highest)");
  });

  it("no longer discards the reply to the raise", () => {
    expect(code).not.toContain("void raised");
  });

  it("compares the counter with the high-water on the verify path as well as the create path", () => {
    // Two reads of the high-water: the create raises to it, and verify() compares the counter
    // with it, so a run that did not raise cannot exit 0 through the verify that follows.
    const reads = code.match(/recoverSequence\(\{ onlyReadable: true \}\)/g) ?? [];
    expect(reads.length).toBe(2);
  });
});
