#!/usr/bin/env node
// Which `expect(el.className).toContain("...")` assertions can pass on a class they do not name.
//
// `toContain` is a substring test on a space-separated class list, so it is vacuous whenever the
// asserted string is a prefix of a class the element actually carries: `toContain("group")` passes
// on an element carrying only `group-focus-visible:ring-2`, and `toContain("text-sm")` passes on
// `text-sm/6`. The independent reviewer found the first of those live on #1859 - the assertion was
// green and the focus ring was gone.
//
// This reads the sites and reports the ones that are hazardous, the ones that are not, and the ones
// it cannot decide, with the reason. It changes nothing: a sweep across every spec file would collide
// with every open PR at once, which is why it has been deferred. Re-run it when a site is added.
//
//     node scripts/check-class-contains.js [--json] [--fail-on-hazard]
//
// How it decides, and the limit worth reading before trusting a count:
//
// - The asserted value must be a plain string literal. A variable, a template with an expression or
//   a computed value is reported as undecidable, because the check cannot know what it names.
// - The class string the assertion runs against is the rendered element's `className`, which no
//   static read can see. So the hazard is measured against the tree's own class vocabulary: every
//   class token written in a string literal under apps/ and packages/. An assertion is hazardous
//   when some class in that vocabulary starts with the asserted string and is not equal to it -
//   that is the class the assertion would pass on without naming.
// - That is an upper bound, not a proof: a hazardous site is one that *can* be vacuous, on an
//   element that happens to carry the longer class. A safe site is one where no longer class exists
//   anywhere in the tree, which is a real answer and the common case.
import fs from "fs";
import path from "path";

const ROOT = path.resolve(import.meta.dirname, "..");
const TEST_ROOTS = ["tests"];
const SOURCE_ROOTS = ["apps", "packages"];
const WALK = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", ".next", "out"].includes(entry.name)) continue;
      WALK(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};

// ---------------------------------------------------------------------------------------------
// The tree's class vocabulary: every class-looking token inside a string literal.

// A class token, narrowly: Tailwind's own shapes and nothing that reads as prose. The first version
// of this accepted any word-shaped token, so "redirecting" and "hidden." entered the vocabulary and
// every assertion on "red" or "hidden" looked hazardous. A vocabulary that includes English is a
// vocabulary that reports noise.
//
// One character class and one star, on purpose. The first form of this pattern was
// `[a-z0-9]*(?:[-:/][a-z0-9.[\]%/]+)*`, whose inner class repeats characters the outer separator also
// matches, so a token of "a-" followed by many "%/" could be split the same way exponentially many
// times: CodeQL flagged it as a high-severity ReDoS and it was right - a guard that can be hung by
// the string it inspects is worse than a narrower guard. This shape cannot backtrack into itself.
const CLASS_TOKEN = /^[!-]?[a-z][a-z0-9:.[\]%/_-]*$/;
// A literal counts as a class list when every token in it is class-shaped and at least one token
// carries a Tailwind separator - a hyphen or a variant colon. Prose fails both halves.
const CLASS_LIST = (body) => {
  const tokens = body.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!tokens.every((token) => CLASS_TOKEN.test(token))) return false;
  return tokens.some((token) => token.includes("-") || token.includes(":"));
};
// Where a class is written: `className=`, `cn(` and a class-list prop. Position is what makes a
// token a class, not token count - `className="hidden"` is a class and `"hidden"` in prose is not.
// That is also why this rule can be broad without being noisy: prose is never in a className
// position, so the matcher does not have to guess from the token's shape whether it is a class.
// Requiring whitespace here was the hole the reviewer drove: a component adding className="zz-probe-2"
// on its own never entered the vocabulary, so an old toContain("zz-probe") stayed green.
const CLASS_POSITION = /(?:className\s*=\s*|\bcn\(\s*|\bclass\s*=\s*|\b(?:containerClassName|itemClassName|wrapperClassName)\s*=\s*)(["'`])([^"'`\n]{1,400})\1/g;

const vocabulary = new Map(); // class -> first file it was seen in
const remember = (token, file) => {
  if (!vocabulary.has(token)) vocabulary.set(token, file);
};
for (const root of SOURCE_ROOTS) {
  for (const file of WALK(path.join(ROOT, root))) {
    const rel = path.relative(ROOT, file);
    const text = fs.readFileSync(file, "utf8");
    // 1. Anything in a class position, single token or not. Prose cannot reach this: it is not in
    //    one of these positions.
    for (const match of text.matchAll(CLASS_POSITION)) {
      for (const token of match[2].split(/\s+/)) {
        if (CLASS_TOKEN.test(token)) remember(token, rel);
      }
    }
    // 2. A multi-token literal anywhere else - a shared class constant, a prop passed down - when
    //    every token is class-shaped and one carries a Tailwind separator.
    for (const literal of text.matchAll(/"([^"\n]{2,400})"|'([^'\n]{2,400})'|`([^`\n]{2,400})`/g)) {
      const body = literal[1] ?? literal[2] ?? literal[3] ?? "";
      if (!/\s/.test(body)) continue; // the single-token case is the class-position pass above
      if (!CLASS_LIST(body)) continue;
      for (const token of body.split(/\s+/)) remember(token, rel);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The sites: `expect(<subject>).toContain(<value>)`, and its negation, where the subject is a class.

const ASSERTION = /expect\(([\s\S]{0,240}?)\)\s*\.(not\.)?toContain\(([\s\S]{0,160}?)\)/g;
const CLASSISH = /className|getAttribute\(\s*["']class["']\s*\)|classList/;
const LITERAL = /^(["'`])([^"'`]*)\1$/;

const sites = [];
for (const root of TEST_ROOTS) {
  for (const file of WALK(path.join(ROOT, root))) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(ASSERTION)) {
      const subject = match[1].trim();
      if (!CLASSISH.test(subject)) continue;
      const value = match[3].trim();
      const line = text.slice(0, match.index).split("\n").length;
      const literal = LITERAL.exec(value);
      // A bare identifier is resolvable when the same file binds it to a plain string: PAID_EMERALD
      // is a decision, not an unknown, and reporting it as undecidable would understate the check.
      let asserted = literal ? literal[2] : null;
      if (asserted === null && /^[A-Za-z_$][\w$]*$/.test(value)) {
        const binding = new RegExp(`(?:const|let|var)\\s+${value}\\s*=\\s*(["'\`])([^"'\`]*)\\1`).exec(text);
        if (binding) asserted = binding[2];
      }
      sites.push({
        file: path.relative(ROOT, file),
        line,
        subject: subject.replace(/\s+/g, " ").slice(0, 90),
        value,
        negated: Boolean(match[2]),
        asserted,
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The verdicts.

// The sites a person has decided about, keyed by file and what they assert rather than by line, so a
// moved assertion keeps its decision and a changed one loses it. Each entry says why.
const DECIDED = [
  {
    file: "tests/unit/seller-sidebar-logout-control.spec.tsx",
    value: '"focus-visible:ring"',
    negated: true,
    verdict: "deliberate",
    why: "A prefix on purpose: the assertion is that the button carries no focus-visible ring of any kind, so focus-visible:ring-2 and focus-visible:ring-offset-2 both have to fail it. Made exact it would only catch the one class it names.",
  },
  {
    file: "tests/unit/filter-panel-fits-phone.spec.tsx",
    value: "desktopWidth",
    negated: false,
    verdict: "undecidable",
    why: "A parameter of describe.each. The table is a literal array in the same file, so the values can be read - this reader does not resolve a describe.each row parameter, which is a smaller and truer statement than saying no static read can name it. Resolving it means binding the parameter to its position in each row. The two values in that table are w-[500px] and w-80, and neither is a prefix of the other, so the site would report safe even fully resolved: this exemption declines to prove an absence rather than hiding a hazard.",
  },
  {
    file: "tests/unit/seller-withdrawals-paid-short-chip.spec.tsx",
    value: "STATUS.failed.className",
    negated: false,
    verdict: "undecidable",
    why: "A member expression on an object imported from the app: the value is bg-orange-50 text-orange-700 ring-orange-200, read from the module the page itself reads. A three-token value cannot be a prefix of a single class, so the hazard this reader measures cannot apply.",
  },
];

const verdicts = sites.map((site) => {
  const decided = DECIDED.find(
    (entry) => entry.file === site.file && entry.value === site.value && entry.negated === site.negated,
  );
  if (decided) return { ...site, verdict: decided.verdict, reason: decided.why };
  // A token assertion cannot be fooled by a prefix: `className.split(/\s+/).toContain("mt-1")` asks
  // for the class itself, not for a string that starts with it. That is the fix this reader exists to
  // point at, so it is reported as such rather than measured again.
  if (/\.split\(/.test(site.subject)) {
    return { ...site, verdict: "exact", reason: "asserts a token, not a substring" };
  }
  if (site.asserted === null) {
    return { ...site, verdict: "undecidable", reason: "the asserted value is not a plain string literal" };
  }
  if (site.asserted.trim() === "") {
    return { ...site, verdict: "undecidable", reason: "the asserted value is empty, so it passes on anything" };
  }
  const wanted = site.asserted.split(/\s+/).filter(Boolean);
  const collisions = [];
  for (const [token, file] of vocabulary) {
    for (const want of wanted) {
      if (token !== want && token.startsWith(want)) collisions.push(`${token} (${file})`);
    }
  }
  if (collisions.length === 0) {
    return { ...site, verdict: "safe", reason: "no class in the tree extends it" };
  }
  // The two directions are different defects and are counted apart. A positive assertion passes
  // vacuously on the longer class - it is green with the thing it names absent. A negated one fails
  // on the longer class - it is red on a correct element - which is over-strict rather than vacuous,
  // and the fix is a different one.
  return {
    ...site,
    verdict: site.negated ? "over-strict" : "hazardous",
    reason: `${collisions.length} class(es) in the tree start with it`,
    collisions: collisions.slice(0, 4),
  };
});

// ---------------------------------------------------------------------------------------------

const byVerdict = (name) => verdicts.filter((v) => v.verdict === name);
const hazardous = byVerdict("hazardous");
const overStrict = byVerdict("over-strict");
const exact = byVerdict("exact");
const deliberate = byVerdict("deliberate");
const undecidable = byVerdict("undecidable");
const safe = byVerdict("safe");

const asJson = process.argv.includes("--json");
if (asJson) {
  console.log(JSON.stringify({ total: verdicts.length, hazardous, undecidable, safe }, null, 2));
} else {
  console.log(`class-contains: ${verdicts.length} site(s) assert a class with toContain`);
  console.log(`  vocabulary: ${vocabulary.size} class tokens read from ${SOURCE_ROOTS.join(", ")}`);
  console.log(`  hazardous: ${hazardous.length} (toContain can pass on a class it does not name)`);
  console.log(`  over-strict: ${overStrict.length} (not.toContain can fail on a longer class)`);
  console.log(`  exact:     ${exact.length} (asserts a token, not a substring)`);
  console.log(`  deliberate: ${deliberate.length} (a prefix on purpose, reason recorded)`);
  console.log(`  safe:      ${safe.length}`);
  console.log(`  undecidable: ${undecidable.length}`);
  console.log("");
  console.log("Hazardous - a longer class in the tree starts with what it asserts:");
  for (const site of hazardous) {
    console.log(`  ${site.file}:${site.line}  ${site.negated ? "not." : ""}toContain(${site.value})`);
    console.log(`      ${site.reason}: ${site.collisions.join(", ")}`);
  }
  if (overStrict.length) {
    console.log("");
    console.log("Over-strict - a longer class in the tree starts with what it asserts against:");
    for (const site of overStrict) {
      console.log(`  ${site.file}:${site.line}  not.toContain(${site.value})`);
      console.log(`      ${site.reason}: ${site.collisions.join(", ")}`);
    }
  }
  if (undecidable.length) {
    console.log("");
    console.log("Undecidable:");
    for (const site of undecidable) {
      console.log(`  ${site.file}:${site.line}  toContain(${site.value}) - ${site.reason}`);
    }
  }
}

// The gate is the positive hazard only: an assertion that can pass on a class it does not name. The
// over-strict ones are reported and not refused, because the one in the tree is a prefix on purpose.
if (process.argv.includes("--fail-on-hazard") && hazardous.length > 0) {
  console.error(`class-contains: ${hazardous.length} assertion(s) can pass on a class they do not name`);
  process.exit(1);
}
