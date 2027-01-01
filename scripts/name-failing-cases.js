#!/usr/bin/env node
/**
 * Turn a failed CI step's captured output into one annotation per failing case.
 *
 * The e2e workflow runs 203 integration cases and the flows suite, and GitHub's summary of a
 * failed step is "Process completed with exit code 1". The case name is in the step's log,
 * hundreds of lines long, so the run page reads as "something is red" until a person opens the
 * log and searches it. Run 48925834644 (2026-12-12) is the case that made this worth writing:
 * eight cases failed in one spec's beforeAll and the run page named none of them.
 *
 * This reads the log the step captured and prints one `::error::` line per failing case, which
 * GitHub shows on the run and on the pull request.
 *
 * It decides nothing: it changes no exit status, and the step that failed stays failed with or
 * without it. A log that is not there is a notice rather than a failure, because the step that
 * writes it may have been skipped by an earlier failure - and that distinction is the point: a
 * harness that never got to run reads differently from a suite that ran and named its cases.
 *
 *   node scripts/name-failing-cases.js --log /tmp/ci-logs/integration.log --flavour jest
 *   node scripts/name-failing-cases.js --log /tmp/ci-logs/flows.log --flavour flows
 */
const fs = require("node:fs");
const path = require("node:path");

/** More than this and the annotation list is a second wall of text; the artifact has the rest. */
const MAX_ANNOTATIONS = 25;

/**
 * The failing cases in one captured log.
 *
 * jest prints `FAIL <spec path>` once per failing file, then a `● <case>` block for every case
 * that failed, and repeats the whole list in its closing summary - so the same case arrives
 * twice and is deduplicated here rather than printed twice. `● Console` is jest printing a
 * captured console block, not a case.
 *
 * The flows runner prints `FAIL <flow name>: <why>` as it goes, once per flow.
 *
 * The identity gate prints a header and then one block per refused commit:
 *
 *   check-commit-identity: 1 of 1 commit(s) in 739fd5f3..be1ba5e4 refused
 *     be1ba5e4 refunds: the drain excludes only the orders a case still owns (#1828)
 *       - committer is GitHub <noreply@github.com>, not the user's
 *
 * It also prints the command that sets both fields, which is the repair and stays in the log
 * rather than on the run page: an annotation is a sentence about what broke.
 */
// The shapes jest and the libraries under it print as complaints rather than as case names.
// Matched only at the start of a header's text, so a case legitimately called "Console output is
// escaped" or "Error handling keeps the row" is still a case.
const COMPLAINT_SHAPE = /^(warning:|deprecation warning|unhandled rejection|unhandled error|error:|console error)/i;

function annotationsFor(text, flavour, { root, specExists } = {}) {
  const lines = String(text).split(/\r?\n/);
  const found = [];
  const seen = new Set();

  if (flavour === "jest") {
    let file = "";
    const failedFiles = [];
    // Whether a name the log blamed is a spec in this tree. The log is the step's whole printed
    // output, so a spec that prints a sample failure block prints a `FAIL` line for a file that
    // has never existed here - failing-cases-lines.spec.ts and run-main-gates-labels.spec.ts both
    // carry one as a fixture - and reporting it puts a failure on the run page that no run
    // produced. The sibling of the unit-summary reader's rule (row 4494): a file that is not in
    // the tree cannot have failed in it.
    const isSpecHere = (file) => {
      if (typeof specExists === "function") return specExists(file);
      // No root and no check means this call has no tree to speak of: a caller that formats a log
      // it was handed - the gate runner's own `caseLines` - knows what the log says and nothing
      // about the disk, so the check is off rather than quietly run against whatever directory the
      // process happens to be in. Every case whose path is not on disk relative to that directory
      // was dropped there, which is how this default red two specs that had been green.
      if (!root) return true;
      try {
        return fs.existsSync(path.join(root, file));
      } catch {
        return false;
      }
    };
    // Jest prints a test's captured console output under a `● Console` header, and that body is
    // text a test printed, not a list of cases. A complaint formatted with a leading bullet
    // lands there at the same two-space indent a failure header uses, so indentation alone
    // cannot tell them apart: naming one puts a case on the run page that nobody wrote, and the
    // next reader goes looking for it. The block is therefore tracked, and what ends it is
    // looked ahead to - a logged line is followed by jest's own `console.<method>` line or by
    // text indented under it, while a failure header is followed by a failure body.
    let inConsole = false;
    // What a failure body looks like: jest's expectation line, its Expected/Received pair, a
    // thrown error, or the stack under one. A stack alone is a failure body outside a console
    // block and console text inside one, which is why the two are told apart below rather than
    // by indentation.
    const FAILURE_STRONG = /^\s{4,}(expect\(|expect\b|Expected\b|Received\b|thrown\b|Error\b|\w*Error\b)/;
    const FAILURE_STACK = /^\s{4,}at\s/;
    const bodyKind = (index) => {
      for (let at = index + 1; at < lines.length; at += 1) {
        const next = lines[at];
        if (next.trim() === "") continue;
        if (/^ {2}● /.test(next)) return "none";
        if (/^\S/.test(next)) return "none";
        if (FAILURE_STRONG.test(next)) return "strong";
        if (FAILURE_STACK.test(next)) return "stack";
        return "none";
      }
      return "none";
    };
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const failedFile = /^FAIL\s+(\S+\.spec\.[cm]?tsx?)\s*$/.exec(line.trim());
      if (failedFile) {
        file = failedFile[1];
        failedFiles.push(file);
        inConsole = false;
        continue;
      }
      // A top-level line is jest's next suite result, so nothing under the console block is
      // still being printed.
      if (/^\S/.test(line) && line.trim() !== "") inConsole = false;
      const header = /^ {2}● (.+?)\s*$/.exec(line);
      if (!header) continue;
      const name = header[1];
      // The block's own header is `● Console` with nothing after it, so the filter is equality
      // rather than a prefix: a case legitimately called "Console output is escaped" still gets
      // named.
      if (name === "Console") {
        inConsole = true;
        continue;
      }
      // A word list is a cheap early skip and nothing more: it cannot know the next complaint
      // the runner invents, so the decision below does not rest on it. It applies only inside a
      // console block, because a case's own name can begin with one of these words - a real case
      // called "error path names the seller" was reported as an unnamed file, since the word list
      // ran before the body check that would have named it. Outside a console block the body rule
      // already carries the decision.
      if (inConsole && COMPLAINT_SHAPE.test(name)) continue;
      const body = bodyKind(index);
      if (inConsole) {
        // Inside a console block only an assertion or an error line under the bullet ends the
        // block. A stack there is the logged text's own indentation, so it stays console text.
        if (body !== "strong") continue;
        inConsole = false;
      }
      // A bullet with no failure body under it is not a case, whatever it says and whatever its
      // indentation. That is what keeps jest's teardown, worker-exit and did-not-exit lines out
      // of the list without a word list having to name them.
      //
      // The residual, stated rather than fixed: a complaint followed by a stack is still named, and
      // that widening is bounded by the word list - it covers only the complaints whose text begins
      // with one of those words, which is why the list stays even though the body rule decides most
      // of the time.
      // "Cannot log after tests are done..." with a six-space stack under it comes back as a case,
      // and so does an ExperimentalWarning with a stack. Jest prints those complaints with a
      // message or a log line rather than a stack, which is why the body rule skips them; a
      // library warning printed as a bullet with a stack is the one shape that survives. Refusing
      // a stack as a body would close that and reopen the opposite failure - a genuine thrown
      // error prints a stack and sometimes no expectation line, and dropping it is the wrong
      // answer this rule exists to avoid.
      if (body === "none") continue;
      // A case header under a `FAIL` line for a file that is not in this tree is text a spec
      // printed, not a failure: the sample blocks this annotator was reporting as real are exactly
      // that shape, header and body included.
      if (!file || !isSpecHere(file)) continue;
      const key = `${file}::${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ kind: "case", file, name });
    }
    // A spec that failed while its output named nothing this can read is reported as the spec
    // that failed, not as a case-shaped guess: a wrong name costs a reader a search for a case
    // nobody wrote, and naming nothing costs them one look at the log.
    for (const failedFile of failedFiles.filter(isSpecHere)) {
      if (!found.some((item) => item.kind === "case" && item.file === failedFile)) {
        found.push({ kind: "unnamed", file: failedFile });
      }
    }
    // Named once, as what it is: a line the log printed, not a failure. It is a warning rather
    // than an error for the same reason the summary is - the run page should not carry a red for
    // a file nobody wrote.
    const dropped = [...new Set(failedFiles.filter((file) => !isSpecHere(file)))];
    if (dropped.length > 0) found.push({ kind: "dropped", names: dropped });
    const summary = /^Tests:\s+(.+)$/m.exec(String(text));
    if (summary) {
      const counts = summary[1].trim();
      // Only a summary that reports a failure is an annotation. `Tests: 203 passed, 203 total`
      // printed as `::error::` would put a false failure on the run page for a step that passed.
      const failed = /(\d+)\s+failed/.exec(counts);
      found.push({ kind: "summary", name: `Tests: ${counts}`, failed: failed ? Number(failed[1]) : 0 });
    }
    return found;
  }

  if (flavour === "flows") {
    for (const line of lines) {
      const failedFlow = /^FAIL\s+(.+?):\s*(.*)$/.exec(line);
      if (!failedFlow) continue;
      const name = failedFlow[1].trim();
      if (seen.has(name)) continue;
      seen.add(name);
      found.push({ kind: "case", name, why: failedFlow[2].trim() });
    }
    return found;
  }

  if (flavour === "identity") {
    let current = null;
    for (const line of lines) {
      const commit = /^ {2}([0-9a-f]{8}) (.+?)\s*$/.exec(line);
      if (commit) {
        current = { kind: "case", name: `${commit[1]} ${commit[2]}`, problems: [] };
        found.push(current);
        continue;
      }
      const problem = /^ {4}- (.+?)\s*$/.exec(line);
      if (problem && current) {
        current.problems.push(problem[1]);
        continue;
      }
      if (!line.trim()) current = null;
    }
    for (const item of found) if (item.problems.length) item.why = item.problems.join("; ");
    const header = /^check-commit-identity: (.+)$/m.exec(String(text));
    // A header with no commit block under it is a range the gate could not read, and that is
    // the whole finding: naming no commit would report it as a step that failed for no reason.
    if (header) {
      if (found.length === 0) found.push({ kind: "case", name: `check-commit-identity: ${header[1]}` });
      else found.push({ kind: "summary", name: `check-commit-identity: ${header[1]}`, failed: found.length });
    }
    return found;
  }

  throw new Error(`unknown flavour "${flavour}": use jest, flows or identity`);
}

/** The `::error::` lines for what `annotationsFor` found, and how many cases they name. */
function render(found) {
  const lines = [];
  let cases = 0;
  for (const item of found) {
    if (item.kind === "unnamed") {
      cases += 1;
      if (cases <= MAX_ANNOTATIONS) {
        lines.push(
          `::error file=${item.file}::this spec failed and its output named no failing case this annotator can read, so read the step log rather than looking for a case with this name`,
        );
      }
      continue;
    }
    if (item.kind !== "case") continue;
    cases += 1;
    if (cases > MAX_ANNOTATIONS) continue;
    const detail = item.why ? `${item.name}: ${item.why}` : item.name;
    // GitHub reads %, \r and \n in an annotation body as escapes.
    const body = detail.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    lines.push(item.file ? `::error file=${item.file}::${body}` : `::error::${body}`);
  }
  if (cases > MAX_ANNOTATIONS) {
    lines.push(
      `::error::${cases - MAX_ANNOTATIONS} more failing case(s) than the ${MAX_ANNOTATIONS} named here; the whole log is in the step and in the e2e-logs artifact.`,
    );
  }
  const summary = found.find((item) => item.kind === "summary");
  if (summary && summary.failed > 0) lines.push(`::error::${summary.name}`);
  return { lines, cases };
}

function main(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const log = value("--log");
  const flavour = value("--flavour") || "jest";
  if (!log) {
    console.log("::warning::name-failing-cases: no --log path given, so nothing was read");
    return 0;
  }
  if (!fs.existsSync(log)) {
    console.log(
      `::warning::no captured output at ${log}: the step that writes it did not run, so this failure is in an earlier step - a harness failure, not a named case.`,
    );
    return 0;
  }
  const found = annotationsFor(fs.readFileSync(log, "utf8"), flavour, { root: process.cwd() });
  const { lines, cases } = render(found);
  for (const line of lines) console.log(line);
  const dropped = found.find((item) => item.kind === "dropped");
  if (dropped) {
    console.log(
      `::warning::${dropped.names.length} FAIL line(s) in ${log} name a spec this tree does not have, so they are not reported: ${dropped.names.join(", ")} - a spec that prints a sample failure block prints a line like that into the same log.`,
    );
  }
  if (cases > 0) return 0;
  // No case named. The log can show a run that passed - then there is nothing to say, and claiming
  // "the step failed" would be a false statement about a green step. It can show nothing at all,
  // which is the harness failure this exists to make legible. And it can show a run that failed
  // with output this annotator could not read a case name out of - a compile error, an unhandled
  // rejection, a case that died before printing its own line. From here the last two look the same,
  // so the annotation names both instead of choosing: a reader sent to the harness when the failure
  // was inside a spec looks in the wrong place, and that is the only cost this sentence can cause.
  const summary = found.find((item) => item.kind === "summary");
  if (summary && summary.failed === 0) {
    console.log(
      `::warning::${log} shows no failing case (${summary.name}); nothing to name. A warning rather than an error because the log says the suite passed.`,
    );
    return 0;
  }
  console.log(
    `::error::the ${flavour} step failed and its output named no failing case; either the harness failed before the suite ran, or a case failed without printing a name this annotator can read - the step log has the reason.`,
  );
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { annotationsFor, render, main };
