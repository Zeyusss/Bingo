#!/usr/bin/env node
/**
 * A spec that queues a `...Once` answer and resets its mocks with `jest.clearAllMocks()` can inherit
 * an answer it never queued: `clearAllMocks` empties the call log, and leaves the once-queue alone.
 * Row todo-01M9G4FNRHA61RC5Q82Q1XAFKB: a case that passed in the suite and failed alone, because the
 * answer it read had been queued by the test before it.
 *
 * Measured on this repo's jest (30.5.2, the version package-lock.json pins and CI installs), and the two cases in
 * `tests/unit/once-queue-hygiene.spec.ts` are the measurement rather than this comment:
 *
 *   - `jest.clearAllMocks()` leaves a queued `mockResolvedValueOnce` value in place. The next call
 *     reads it, and if that call is in the next test, that test read a value it never queued.
 *   - `jest.resetAllMocks()` DOES empty the queue, and drops the implementation with it. The row this
 *     check serves was filed believing both had the gap; that half is wrong on this version, and a
 *     spec that resets this way is not a hazard.
 *
 * What this covers: every spec under the roots below, read as text with comments masked. A file is a
 * HAZARD when it queues at least one `...Once` value and offers no mechanism that empties the queue
 * between tests - no `jest.resetAllMocks()`, no per-mock `mockReset()`. A file that queues inside a
 * `beforeEach` is counted separately, because there the leftover lands on the next test every time
 * rather than only when a test queues more than it reads.
 *
 * What it does not cover, printed rather than left to be found:
 *   - whether a specific test actually leaves a value behind. That is a runtime question: this reads
 *     shape, not consumption, and a file with the hazard shape may consume every value it queues.
 *     The instrument for the behavioural question is a case run alone against the same case run in
 *     its file; the live-stack verifier owns that sweep, and this check is what stops the shape
 *     spreading while it runs.
 *   - a queue built through a helper the file calls by name (`queueReads(mock, [...])`). The scanner
 *     sees `...Once` where it is written, not where it is reached.
 *   - `jest.restoreAllMocks()`, which is not a reset of a queue this check can see; a file that uses
 *     it is reported as having no reset, which is the conservative direction.
 *
 * The population is a count, not a list, and that is the decision: 95 files carry the shape today,
 * and a 94-line allow-list would be a list nobody reads. The broad count is PRINTED AND NEVER FAILS -
 * it is the ordinary thing to write here, and a gate on the ordinary thing becomes a register of
 * exemptions. `--strict` gates the SHARP shape only, a queue inside a `beforeEach`, at the five files
 * that had it when this landed; it fails when that grows, and it does not pretend the broad population
 * is clean.
 *
 * Exit 1 under --strict on growth. Advisory otherwise.
 */
const fs = require("fs");
const path = require("path");

const ROOTS = ["tests/unit", "tests/integration"];

/** A queued one-shot answer. `mockResolvedValueOnce`, `mockReturnValueOnce`, `mockImplementationOnce`... */
const ONCE = /\.\s*mock[A-Za-z]*Once\s*\(/g;
const CLEAR = /jest\s*\.\s*clearAllMocks\s*\(/;
const RESET = /jest\s*\.\s*resetAllMocks\s*\(/;
const PER_MOCK_RESET = /\.\s*mockReset\s*\(/;
const BEFORE_EACH = /\b(beforeEach|beforeAll)\s*\(/;

/**
 * The broad population when this check landed, on 2026-12-29: files that queue a one-shot answer and
 * offer no reset. It is PRINTED AND NEVER FAILED, and that is the decision rather than an omission.
 * 95 of the 123 files that queue carry the shape, so it is the ordinary thing to write in this repo;
 * a gate on the ordinary thing fires routinely, gets raised routinely, and becomes a register of
 * exemptions nobody reads. The count stays here so the population is visible and can be watched
 * falling, and a reviewer can see it in one line.
 *
 * The entry added since that snapshot, read before the number moved: `tests/integration/
 * lost-chargeback-close-pending-refund.spec.ts`, one queued answer, the provider stub that makes the
 * close answer "in flight" on a cancelled row. It is consumed by the single provider call that case
 * makes; a second call would take the module default ("none"), the close would go through, and the
 * case's own 409 assertion would catch it. So the hazard is real and it cannot hide here.
 *
 * The entry added with the reduce control, read before the number moved: `tests/unit/
 * reduce-refund-to-bank-figure.spec.ts`, one queued rejection, the notice write that has to fail so
 * the route's best-effort wrapper is exercised. It is consumed by the single notice that case makes;
 * a second write would take the module default, the notice would succeed, and the case would pass
 * without the wrapper being proved - which is the shape the case exists for, so it is recorded rather
 * than left to hide.
 */
// 98 since the seller-unreadable spec was fixed: that file cleared mocks between cases without
// resetting them, so it carried the shape, and `jest.resetAllMocks()` at the top of its baseline
// moves it into the population that empties the queue (34 files now, was 33). The count is the
// population's, not a target: fixing a file lowers it, and the number moves with the fix.
//
// Before that, 99 since the withdrawals switch: three new specs queue one-shot answers - the admin
// controller (site_config, the audit row, the actor's name), the read (site_config), and the card
// (the GET, then the PATCH). Each queue is consumed by the case that made it and the file clears
// mocks between cases, which is why they are recorded rather than rewritten.
const RECORDED_HAZARDS = 98;

/**
 * The SHARP shape, and the only thing --strict gates: a `...Once` queued inside a `beforeEach`, where
 * a leftover lands on the next test every time rather than only when a case queues more than it reads.
 * Five files when this landed, a number that barely moves, and the fix there is one line inside the
 * block the person is already editing - `jest.resetAllMocks()` at its top, or a `mockReset()` on the
 * one mock that queues. A gate that fires seven-file-rarely gets read.
 */
const RECORDED_BEFORE_EACH = 5;

/**
 * Files this check does not judge, each with its reason. One, and it is the check's own spec: it has
 * to queue a value and then clear, or it cannot pin what clearing does.
 */
const EXEMPT = new Map([
  ["tests/unit/once-queue-hygiene.spec.ts", "the check's own spec, which must queue and clear to prove what clearing does"],
]);

/** Comments blanked to spaces, so a queue named in a comment is not counted. */
const maskComments = (source) => {
  const out = source.split("");
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    if (c === "/" && n === "/") {
      while (i < source.length && source[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
    } else if (c === "/" && n === "*") {
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] !== "\n") out[i] = " ";
        i += 1;
      }
      if (i < source.length) {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      // A string's CONTENTS are blanked, not skipped: a fixture literal that spells
      // `.mockResolvedValueOnce(` or `beforeEach(` is data, and counting it as code is how this
      // check first reported one more beforeEach file than the tree has - its own spec's fixture,
      // counted while the exemption that should have covered it never matched.
      i += 1;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\") {
          out[i] = " ";
          i += 1;
          if (i < source.length && source[i] !== "\n") out[i] = " ";
          i += 1;
          continue;
        }
        if (source[i] !== "\n") out[i] = " ";
        i += 1;
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  return out.join("");
};

/**
 * The bodies of this file's beforeEach/beforeAll blocks, so a queue inside one can be counted.
 *
 * The body is taken from INSIDE THE CALL'S OWN PARENTHESES, not from the next brace in the file. The
 * first version did the latter, and on a brace-less callback - `beforeEach(() => jest.clearAllMocks())`
 * - the "body" became the following `it(` block, so a queue three tests later was counted as queued in
 * the setup. That put one file in the sharp population that does not belong there, and set the gate one
 * above the truth.
 */
const beforeBodies = (source) => {
  const bodies = [];
  const start = new RegExp(BEFORE_EACH.source, "g");
  let match;
  while ((match = start.exec(source)) !== null) {
    const openParen = source.indexOf("(", match.index);
    if (openParen === -1) continue;
    let depth = 0;
    let closeParen = -1;
    for (let i = openParen; i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          closeParen = i;
          break;
        }
      }
    }
    if (closeParen === -1) continue;
    const span = source.slice(openParen, closeParen + 1);
    const brace = span.indexOf("{");
    // A brace-less callback has no block to find; the call itself is the whole of what it runs.
    if (brace === -1) {
      bodies.push(span);
      continue;
    }
    let braces = 0;
    let blockEnd = -1;
    for (let j = brace; j < span.length; j += 1) {
      if (span[j] === "{") braces += 1;
      else if (span[j] === "}") {
        braces -= 1;
        if (braces === 0) {
          blockEnd = j;
          break;
        }
      }
    }
    bodies.push(blockEnd === -1 ? span : span.slice(brace, blockEnd + 1));
  }
  return bodies;
};

const scanFile = (file, relative = file) => {
  const source = maskComments(fs.readFileSync(file, "utf8"));
  const queues = (source.match(ONCE) ?? []).length;
  const queuedInBeforeEach = beforeBodies(source).reduce(
    (total, body) => total + (body.match(ONCE) ?? []).length,
    0,
  );
  const result = {
    file,
    queues,
    clears: CLEAR.test(source),
    resets: RESET.test(source),
    perMockReset: PER_MOCK_RESET.test(source),
    queuedInBeforeEach,
    exempt: EXEMPT.has(relative),
    hazard: false,
  };
  result.hazard =
    !result.exempt && queues > 0 && !result.resets && !result.perMockReset;
  return result;
};

const walk = (root) => {
  const out = [];
  for (const dir of ROOTS) {
    const full = path.join(root, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (name.endsWith(".spec.ts")) out.push(path.join(dir, name));
    }
  }
  return out.sort();
};

const scan = ({ root = path.join(__dirname, "..") } = {}) => {
  const files = walk(root).map((rel) => scanFile(path.join(root, rel), rel));
  const hazards = files.filter((f) => f.hazard);
  return {
    files: files.length,
    withQueues: files.filter((f) => f.queues > 0).length,
    withReset: files.filter((f) => f.queues > 0 && (f.resets || f.perMockReset)).length,
    queuedInBeforeEach: files.filter((f) => f.queuedInBeforeEach > 0 && !f.exempt).length,
    hazards,
    recorded: RECORDED_HAZARDS,
    recordedBeforeEach: RECORDED_BEFORE_EACH,
    exempt: [...EXEMPT.keys()],
    perFile: files,
  };
};

const report = (result, { strict = false } = {}) => {
  const lines = [];
  lines.push(`once-queue hygiene: ${result.files} spec file(s) read under ${ROOTS.join(", ")}`);
  lines.push(
    `  ${result.withQueues} queue a one-shot answer; ${result.withReset} of those empty the queue between tests ` +
      `(jest.resetAllMocks or a per-mock mockReset)`,
  );
  lines.push(
    `  ${result.queuedInBeforeEach} queue inside a beforeEach/beforeAll (against ${result.recordedBeforeEach} recorded) - this is ` +
      "what --strict gates, because there a leftover lands on the next test every time",
  );
  lines.push(
    `  ${result.hazards.length} carry the shape with no reset (against ${result.recorded} when this check landed) - printed, ` +
      "not failed",
  );
  for (const hazard of result.hazards.slice(0, 20)) lines.push(`    no reset: ${hazard.file} (${hazard.queues} queued)`);
  if (result.hazards.length > 20) lines.push(`    ... and ${result.hazards.length - 20} more`);
  for (const [file, reason] of EXEMPT) lines.push(`  exempt: ${file} - ${reason}`);
  // All four, on every run, under the heading that claims it: a green line that names only one of them reads as
  // coverage of the other three, which is the failure this check exists to catch in other people's instruments.
  lines.push("  what this does not do, printed rather than left to be found:");
  lines.push(
    "    - it reads shape, not consumption: a file with the shape may read every value it queues. The behavioural " +
      "question - does this case pass alone and in its file - is a different instrument, and this does not run it.",
  );
  lines.push(
    "    - a queue built through a helper the file calls by name (`queueReads(mock, [...])`) is invisible: it sees " +
      "`...Once` where it is written, not where it is reached.",
  );
  lines.push(
    "    - `jest.restoreAllMocks()` is not read as a reset, so a file that uses it is reported as having none. That is " +
      "the conservative direction, and it is still a gap in what this sees.",
  );
  lines.push(
    "    - a queue inside a `beforeEach` written as a string - a fixture, or a spec about specs - is not counted, " +
      "which is why this check's own spec is exempt rather than counted.",
  );
  lines.push(
    "    - the walk is not recursive: it reads the files directly under each root, so a spec in a subdirectory is " +
      "invisible. Today the top-level and recursive counts are the same, which is a fact about the tree and not a " +
      "property of this check.",
  );
  lines.push(
    "    - a root that is missing is skipped, not reported. Zero files read fails closed, but one root disappearing " +
      "while the other still has files does not, and the run would report a smaller population as if it were the tree.",
  );
  lines.push(
    "    - a quote inside a regex literal opens a string in the masking, so the rest of that line is blanked and a " +
      "queue on it can hide. The masking is a reader of source, not a parser.",
  );
  // Fails closed: a root that has moved or been renamed reads zero files, and a check that prints zero and passes
  // turns itself off on every landing after the move. Every guard here fails on its own blindness rather than
  // printing the line, and this one now does too.
  const blind = result.files === 0;
  if (blind) {
    lines.push(
      `PROBLEM no spec file was read under ${ROOTS.join(", ")}: the roots are missing or empty, so this measured nothing ` +
        "and cannot report a clean tree.",
    );
  }
  const grew = result.queuedInBeforeEach > result.recordedBeforeEach;
  if (grew) {
    lines.push(
      `PROBLEM ${result.queuedInBeforeEach} files queue a one-shot answer inside a beforeEach against ` +
        `${result.recordedBeforeEach} recorded. A leftover there lands on the next test every time. Put ` +
        "`jest.resetAllMocks()` at the top of that block, before any default is set, or `mockReset()` the mock that " +
        "queues; then raise this number in the same commit with the reason it is safe.",
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  if (blind) return 1;
  return strict && grew ? 1 : 0;
};

module.exports = { scan, scanFile, report, maskComments, ROOTS, RECORDED_HAZARDS, RECORDED_BEFORE_EACH, EXEMPT };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exit(report(scan(), { strict: argv.includes("--strict") }));
}
