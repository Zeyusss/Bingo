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
import { counterIsBehind, raiseLine, raiseOutcome, refusalOf } from "../../scripts/lib/order-number-counter";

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

  it("reads a miss with the counter at or above the high-water as another writer's move", () => {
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

describe("the line the deploy reads says whose raise it was", () => {
  const line = (outcome: "raised" | "already-raised" | "not-landed", landedAt = 1050) =>
    raiseLine({
      outcome,
      collection: "order_number_counter",
      id: "order-number",
      before: 1000,
      landedAt,
      prefix: "ORD",
    });

  it("tells the person this run raised it when this run did", () => {
    expect(line("raised")).toBe(
      "order_number_counter/order-number was behind the orders at 1000 and has been raised to 1050; the next order is ORD-1051.",
    );
  });

  it("does not tell the person this run raised it when another writer already had", () => {
    // Row 4327. The already-raised path fell through to the raised sentence, so a run whose raise
    // moved nothing reported work it did not do. The counter and the exit code were right; the
    // one line a person reads was not.
    const already = line("already-raised");
    // Both figures this run holds, in the order it learned them: the counter read 1000 when this
    // run read it, and reads 1050 now. The raise happened between those two reads, so the line
    // must not place it before the run started - that would contradict this run's own read.
    expect(already).toBe(
      "order_number_counter/order-number read 1000 when this run read it and reads 1050 now, so another writer moved it and this raise moved nothing; the next order is ORD-1051.",
    );
    expect(already).not.toMatch(/has been raised/);
    expect(already).not.toMatch(/was behind the orders/);
    expect(already).not.toMatch(/before this run/);
    // And the two outcomes cannot collapse back into one sentence: they are different strings.
    expect(already).not.toBe(line("raised"));
  });

  it("names a class of writer, because the helper is never told which writer moved the counter", () => {
    // Row 4337. `raiseOutcome` is handed a count and a read-back; it never learns who moved the row,
    // so the sentence cannot name one. The state this case drives is the deletion window: this run
    // read 1000 and a high-water of 1050, the order that set that high-water was deleted, and a
    // checkout's own allocation then carried the counter to 1200 - no raise anywhere - so the
    // read-back sits above a high-water that no longer reflects the data.
    const staleHighWater = raiseOutcome({ moved: 0, highest: 1050, readBackSeq: 1200 });
    expect(staleHighWater).toEqual({ outcome: "already-raised", seq: 1200 });

    // `seq` is `number | null` on the declared type - the not-landed answer carries null - so the
    // case narrows it rather than asserting the type away, and the narrowing is the assertion.
    const landedAt = staleHighWater.seq;
    if (landedAt === null) throw new Error("already-raised carries the read-back figure, not null");
    const staleLine = raiseLine({
      outcome: staleHighWater.outcome,
      collection: "order_number_counter",
      id: "order-number",
      before: 1000,
      landedAt,
      prefix: "ORD",
    });
    expect(staleLine).toBe(
      "order_number_counter/order-number read 1000 when this run read it and reads 1200 now, so another writer moved it and this raise moved nothing; the next order is ORD-1201.",
    );
    // The word it must not use: the same state is produced by a raise from another run and by an
    // allocation after a deletion, and the answer carries nothing that tells them apart.
    expect(staleLine).not.toMatch(/another run/);
    expect(Object.keys(staleHighWater).sort()).toEqual(["outcome", "seq"]);
  });

  it("says the same thing in the helper, the declaration, the script and the manifest's why", () => {
    // Row 4337, and the reviewer's two findings on the earlier cuts of this guard. The first version
    // matched /another run/ over the raw text, and `raiseLine`'s own docblock carried "work another"
    // at the end of one line and "run did" at the start of the next. The second stripped JSDoc `*`
    // markers only, and the helper's header is written in `//`, so "another" at the end of one
    // header line and "// run did" at the start of the next still read as "another // run did" after
    // the collapse. So both comment styles are stripped before the whitespace is.
    //
    // Four files carry the claim, and each path is written out at its own read: a path built from a
    // loop variable resolves to nothing in scripts/spec-text-reads.js, and a read that resolves to
    // nothing is the shape the reviewer refused on #3104. The manifest is read by the one `why` that
    // carries the sentence rather than whole, because its other entries say "a run" about runs of a
    // different kind.
    const prose = (text: string): string =>
      text
        // A wrapped comment line puts its own marker between two words of a phrase: `*` in a JSDoc
        // block, `//` in a line comment. The marker goes before the whitespace does, or a phrase test
        // never sees the phrase it is looking for.
        .replace(/\n\s*(?:\/\/|\*)\s?/g, " ")
        .replace(/\s+/g, " ");

    const manifest: { scripts: Record<string, { why?: string }> } = JSON.parse(
      fs.readFileSync(path.join(ROOT, "scripts/guard-manifest.json"), "utf8"),
    );

    const carries = [
      {
        where: "the helper",
        // The whole file is prose about this one decision, so a bare "a run" is refused here.
        text: prose(fs.readFileSync(path.join(ROOT, "scripts/lib/order-number-counter.js"), "utf8")),
        wholeProse: true,
      },
      {
        where: "its declaration",
        text: prose(fs.readFileSync(path.join(ROOT, "scripts/lib/order-number-counter.d.ts"), "utf8")),
        wholeProse: true,
      },
      {
        where: "the script's comment",
        // Read whole rather than by line: the rest of this file says "a run" about a deploy run,
        // which is not the claim, so only the two phrases this row is about are refused here.
        text: prose(fs.readFileSync(path.join(ROOT, "scripts/create-order-number-index.mjs"), "utf8")),
        wholeProse: false,
      },
      {
        where: "the manifest's why",
        text: prose(manifest.scripts["lib/order-number-counter.js"]?.why ?? ""),
        wholeProse: true,
      },
    ];

    for (const { where, text, wholeProse } of carries) {
      expect({
        where,
        saysWriter: text.includes("another writer"),
        saysAnotherRun: /another run|other run/.test(text),
        saysARun: wholeProse && /\ba run\b/.test(text),
      }).toEqual({ where, saysWriter: true, saysAnotherRun: false, saysARun: false });
    }
  });

  it("has no success line for a raise that did not land", () => {
    // That path answers with an error before the line is reached, so a line here would be a
    // second place claiming something happened.
    expect(line("not-landed")).toBeNull();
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

  it("prints the sentence the outcome gives it, rather than one line for both outcomes", () => {
    // Row 4327: the script reads `outcome` and hands it to `raiseLine`, so the already-raised path
    // cannot print the raised sentence again. A script that went back to a single literal here
    // reds this line even though the helper would still hold both sentences.
    expect(code).toContain("raiseLine({");
    expect(code).toContain("outcome,");
    expect(code).toContain("if (line) console.log(line);");
    // The old line, in its own words, is gone: this is the sentence that told a deploy it had
    // raised a counter another writer raised.
    expect(code).not.toContain("was behind the orders at ${Number(counter.seq)} and has been raised to");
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
