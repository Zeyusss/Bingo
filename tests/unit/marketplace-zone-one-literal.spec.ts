// One zone, one name, one literal.
//
// The tree used to carry two names for one string: `BUSINESS_TIME_ZONE` in `day-window.ts` and
// `MARKETPLACE_TIME_ZONE` in `date.ts`, the second bound to the first. They agreed, so nothing was
// broken - and that is why the defect was easy to miss. An alias is two names that can still be
// changed apart, and the direction that fails quietly is the one that matters: someone moving the
// marketplace edits the constant that reads like the concept, and every call site under the other
// name stays on Cairo. A stored money day is then a day out rather than an error.
//
// So the second name is gone. This case replaces the guard that pinned the alias
// (`expect(MARKETPLACE_TIME_ZONE).toBe(BUSINESS_TIME_ZONE)`) - that was the right guard when the
// alias was the fix, and it is the wrong guard now. It is not lost to a rename: the assertion below
// on the old identifier is what it became, and it is the load-bearing half. A count of literals
// catches a copy; a check on the name catches the thing that was actually wrong.
//
// Two things this deliberately does not do. It does not import the constant to assert the constant -
// a case whose expectation is the value under test asserts nothing. And it reads comments as
// comments: the two files that explain this history name the retired identifier in prose, and a scan
// that could not tell prose from code would force the explanation out of the tree.
import { readFileSync, readdirSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "../..");
const LITERAL = "Africa/Cairo";
const RETIRED = "BUSINESS_TIME_ZONE";

/** Comments blanked, so prose that names a symbol is not read as code that uses it. */
const maskComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const SCANNED = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SCANNED.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) out.push(full);
  }
  return out;
};

/**
 * Production files that spell the zone and are not a second name for it.
 *
 * Declared by path with the reason, and the case below checks each one BY NAME rather than counting
 * exemptions: a count is a number someone raises by adding an entry, and a named file is a decision
 * someone has to defend.
 */
const EXEMPT: { file: string; why: string }[] = [
  {
    file: "apps/order-service/src/jobs/case-photo-sweep.schedule.ts",
    why:
      "A cron schedule. `scripts/check-job-timezones.js` reads that argument out of the source " +
      "without executing it and records an expression it cannot read as a finding, so this one has " +
      "to stay a literal. The scan prints the zone it found, so the literal and the constant cannot " +
      "drift without one of the two saying so.",
  },
];

const production = (): { file: string; text: string }[] =>
  [...walk(join(ROOT, "apps")), ...walk(join(ROOT, "packages"))].map((full) => ({
    file: relative(ROOT, full),
    text: maskComments(readFileSync(full, "utf8")),
  }));

/**
 * A use of the zone, as opposed to a mention of it.
 *
 * `packages/libs/lifecycle.ts` names "Africa/Cairo" inside an error message telling a caller what an
 * IANA name looks like. That is prose about the value, not a second spelling of it, and a scan on the
 * bare string cannot tell the two apart - so this looks for the two shapes that actually carry a
 * zone: a `timeZone:` argument and an assignment.
 */
// Case-insensitive on the key because the two spellings in the tree are both real: `timeZone` is the
// Intl option and `timezone` is node-cron's.
const ZONE_USE = new RegExp(
  `(timezone\\s*:\\s*["'\`]${LITERAL}["'\`]|=\\s*["'\`]${LITERAL}["'\`])`,
  "i",
);

it("spells the zone once in production code, plus the one file whose scan needs a literal", () => {
  const carriers = production()
    .filter((entry) => ZONE_USE.test(entry.text))
    .map((entry) => entry.file);
  const exempt = new Set(EXEMPT.map((entry) => entry.file));
  expect(carriers.filter((file) => !exempt.has(file))).toEqual(["packages/utils/day-window.ts"]);
  // Every exemption is still necessary and still names a real file: an entry that outlives its
  // reason is the manifest-pointing-at-a-missing-file shape.
  for (const entry of EXEMPT) {
    expect(carriers).toContain(entry.file);
  }
});

it("carries no second name for the zone anywhere in the tree", () => {
  const offenders = production()
    .filter((entry) => new RegExp(`\\b${RETIRED}\\b`).test(entry.text))
    .map((entry) => entry.file);
  expect(offenders).toEqual([]);
});

it("keeps the one literal and the name that reads like the concept together", () => {
  // The literal is in `day-window.ts` and the module the formatters read re-exports that one name -
  // not a binding of a second constant, which is what this replaces.
  const date = maskComments(readFileSync(join(ROOT, "packages/utils/date.ts"), "utf8"));
  expect(date).toContain('export { MARKETPLACE_TIME_ZONE };');
  expect(date).not.toContain(LITERAL);
});

it("has the password-changed email read the constant rather than spelling the zone", () => {
  // This reads the source, not the sentence: the rendered `changedAt` is asserted in
  // `password-changed-email-names-the-marketplace-zone.spec.ts`, which calls the real helper with
  // `sendEmail` mocked. What this half does is stop the literal coming back in that file.
  const helper = maskComments(readFileSync(join(ROOT, "apps/auth-service/src/utils/auth.helper.ts"), "utf8"));
  expect(helper).toContain("timeZone: MARKETPLACE_TIME_ZONE");
  expect(helper).not.toContain(LITERAL);
});
