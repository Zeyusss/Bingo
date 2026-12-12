// The table the e2e runs print (CommonJS, so both the ESM runner and the unit spec can read it) and write into the job summary, in a module of its own so a unit
// spec can read it.
//
// Why there are three states and not two. A check can pass while pinning behaviour the product
// does not enforce: the claim-stage coupon cap admits every claim that lands together, and the
// check that records that fact asserts exactly that, because a run that never over-admits means
// the cap was guarded and the check is stale. Reported as "pass", it is a line in a report saying
// the behaviour is covered, next to a name saying it is not - and a green check standing over an
// open row is worse than no check at all.
//
// So a pinned result is neither a pass nor a failure. The run stays green, because nothing
// regressed; the row says "pinned, not coverage" and names what it is pinned to; and the footer
// counts it apart from the passes, so no reader can add it to the coverage they think they have.
// A pinned check that throws is an ordinary failure: the loose behaviour it pins is gone, the
// check has to be rewritten to assert the fixed behaviour, and that is a red run by design.
const resultLine = (result) => {
  const name = String(result.name).replace(/\|/g, "/");
  if (!result.ok) return `| ${name} | FAIL: ${String(result.why).replace(/\|/g, "/")} |`;
  if (result.pinned) return `| ${name} | pinned, not coverage: ${String(result.pinned).replace(/\|/g, "/")} |`;
  return `| ${name} | pass |`;
};

const resultLines = (results) => results.map(resultLine);

const footerLine = (results) => {
  const failed = results.filter((result) => !result.ok).length;
  const pinned = results.filter((result) => result.ok && result.pinned).length;
  const passed = results.filter((result) => result.ok && !result.pinned).length;
  return `${passed} check(s) passed, ${pinned} pinned to today's behaviour and not counted as coverage, ${failed} failed.`;
};

const summaryLines = (results, { header = true, footer = true } = {}) => [
  ...(header ? ["| Flow | Result |", "| --- | --- |"] : []),
  ...resultLines(results),
  ...(footer ? ["", footerLine(results)] : []),
];

module.exports = { resultLine, resultLines, footerLine, summaryLines };
