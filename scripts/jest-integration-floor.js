// A suite that skips itself reports the same green as one that passed, and a run
// that executes no test at all reports success too. Both have happened here: the
// live-stack specs gated themselves on environment variables no job set, and the
// integration step was green while the case it exists for never ran.
//
// This turns either into a failed run, so the only way to be green is to have
// run. It is a reporter rather than a check inside one spec because the point is
// that no spec can quietly run nothing - the next live spec will be written by
// copying a neighbour, and this is what the copy inherits.
class IntegrationFloor {
  onRunComplete(_contexts, results) {
    const executed = results.numPassedTests + results.numFailedTests;
    const skipped = results.numPendingTests;
    const problems = [];
    if (executed === 0) problems.push("executed no tests");
    if (skipped > 0) problems.push(`${skipped} test(s) were skipped`);
    if (problems.length === 0) return;
    console.error(
      `\njest.integration.config.js floor: this run ${problems.join(" and ")}. ` +
        "A skipped live spec is a spec that did not run: give it the environment it " +
        "needs, or make it fail instead of skipping. The variables the live specs " +
        "read are MONGO_TEST_URL and REDIS_TEST_URL, both exported by the " +
        "integration step in .github/workflows/e2e.yml.",
    );
    process.exitCode = 1;
  }
}

module.exports = IntegrationFloor;
