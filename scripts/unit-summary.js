#!/usr/bin/env node
/**
 * The unit suite's counts, on the run page.
 *
 * Row 4119. `main` captures the unit suite's output to /tmp/ci-logs/unit.log so a red run can name
 * its failing cases, and nothing read that log on a green run: the counts jest prints at the end
 * - "Tests: 1400 passed, 1403 total" - existed only inside the step's own log, so answering "did
 * the unit suite pass, and how many cases ran" meant opening a log of fifteen thousand lines.
 *
 * This reads the same captured log and writes those lines into the job summary, which is the page
 * a reviewer already has open. It is a reader, not a gate: the unit step's exit status decides the
 * run, and this exits 0 whatever it finds - a second failure reported by the reporter is a red that
 * says nothing the first red did not.
 *
 *   node scripts/unit-summary.js --log /tmp/ci-logs/unit.log
 */
const fs = require("node:fs");

/** The one line jest prints under `label`, exactly as it printed it, or null. */
const lineFor = (text, label) => {
  const match = new RegExp(`^${label}:\\s*(.+?)\\s*$`, "m").exec(String(text));
  return match ? match[1] : null;
};

/**
 * What jest's closing summary says, and the specs it named as failing.
 *
 * The counts are kept as jest printed them rather than re-added here. A summary that recomputed
 * `passed` from `total` would disagree with the run the moment jest printed a category this does
 * not know - `skipped`, `todo`, and whatever it adds next - and a reader would have no way to tell
 * which of the two numbers came from the run.
 */
const parseJestSummary = (text) => ({
  tests: lineFor(text, "Tests"),
  suites: lineFor(text, "Test Suites"),
  failedSpecs: [...String(text).matchAll(/^FAIL\s+(\S+\.spec\.[cm]?tsx?)\s*$/gm)].map((match) => match[1]),
});

/**
 * The markdown this writes, as lines.
 *
 * A run that reached no summary is said out loud rather than left blank: an empty summary reads as
 * a suite with nothing to report, which is the one thing this must never say about a run that did
 * not finish. The failing specs are named because the counts alone leave a reader counting "3
 * failed" against nothing.
 */
const summaryLines = (text, { log, missing, unreadable } = {}) => {
  const { tests, suites, failedSpecs } = parseJestSummary(text);
  const lines = ["### Unit suite", ""];
  if (!tests && !suites) {
    if (unreadable) {
      lines.push(
        `The unit log at \`${log ?? "(no path given)"}\` could not be read, so this run has no unit count on the page. The step above has the reason.`,
      );
    } else if (missing) {
      lines.push(
        `No unit log was captured at \`${log ?? "(no path given)"}\`, so this run has no unit count. Read the step above: the suite did not run, or failed before it wrote anything.`,
      );
    } else {
      lines.push(
        `The log at \`${log ?? "(no path given)"}\` carries no \`Tests:\` line, so the suite did not reach its own summary - it failed, or never ran, before printing one. The step above has the reason; this page has no count to give.`,
      );
    }
    return lines;
  }
  if (tests) lines.push(`**Tests:** ${tests}`);
  if (suites) lines.push(`**Suites:** ${suites}`);
  if (failedSpecs.length > 0) {
    lines.push("", "Failing specs:", ...failedSpecs.map((spec) => `- \`${spec}\``));
  }
  return lines;
};

function main(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const log = value("--log");
  const target = value("--summary") || process.env.GITHUB_STEP_SUMMARY;
  const write = (lines) => {
    const body = `${lines.join("\n")}\n`;
    if (target) {
      // Swallowed on purpose. The summary is the report, so there is nowhere left to report a
      // failed write to, and a reporter that fails the job it was only supposed to describe is the
      // one failure this step must not have: `always()` does not protect a step from itself. A
      // missing line on the run page is the right failure mode here.
      try {
        fs.appendFileSync(target, body);
      } catch {
        /* nothing to say, and nothing to say it with */
      }
    }
    process.stdout.write(body);
  };
  if (!log) {
    console.log("::warning::unit-summary: no --log path given, so nothing was read");
    write(summaryLines(""));
    return 0;
  }
  if (!fs.existsSync(log)) {
    console.log(
      `::warning::no captured unit log at ${log}: the step that writes it did not run, so this run has no unit count. The failure is in an earlier step.`,
    );
    write(summaryLines("", { log, missing: true }));
    return 0;
  }
  let text;
  try {
    text = fs.readFileSync(log, "utf8");
  } catch {
    // The existsSync above is a hint, not a lock: the file can be unreadable or gone between the
    // two calls. The suite's own status is the gate, so this says it could not read the capture
    // rather than failing a step whose whole job was to describe another one.
    console.log(`::warning::the unit log at ${log} could not be read, so this run has no unit count on the page.`);
    write(summaryLines("", { log, unreadable: true }));
    return 0;
  }
  write(summaryLines(text, { log }));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { parseJestSummary, summaryLines, main };
