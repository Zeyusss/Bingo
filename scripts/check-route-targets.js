#!/usr/bin/env node
// Every control in a UI points at a page that app serves.
//
// The class this closes: four dead controls reached master in one week - the drawer destinations,
// #1799's /contact sentence, the seller verification card's /support and the create-event form's
// Cancel - and every one of them was found by a sweep and fixed in a line. Nothing in CI would have
// caught any of them, because a plausible href and a dead href look identical to every check this
// tree has.
//
// The judgement itself is scripts/lib/route-tree.js: a whole path against the app's own route tree,
// per app, because /dashboard/events resolves in admin-ui and 404s in seller-ui. This file is the
// part that finds the controls and reports them.
//
// What it reads, and what it refuses to read:
//   - a literal in-app path in `href="/…"`, `router.push|replace("/…")`, `window.location.href =
//     "/…"` and `redirect|permanentRedirect("/…")`;
//   - a template with a static leading `/`, judged on its shape: each `${…}` is one segment, so
//     `/product/${slug}` resolves in an app with `/product/[slug]` and is a finding in one without;
//   - a config field that a component renders as a destination - `actionLink: "/…"`,
//     `redirect_link: "/…"` - which is the shape that reached a click in the seller verification
//     card and that no href scan sees.
//
// What it does not judge, and counts instead so a green run cannot be read as "every link was
// checked": a destination built at runtime (`href={expr}`, `router.push(expr)`), a destination that
// leaves the app (an absolute URL, `//host`, `mailto:`, `tel:`) and a relative one
// (`undefined/signup`, which is rooted at the page it sits on). The census line prints those numbers
// on every run, passing or failing.
//
// It judges a control in a file nothing imports: a dead file's dead link is still dead, and the fix
// is deleting the file rather than exempting it. An import graph would answer a question that
// changes nothing about whether the link works.
//
// Usage: node scripts/check-route-targets.js [--root <dir>]
// Exit: 0 clean, 1 a control that does not resolve, 2 measured nothing.

const fs = require("node:fs");
const path = require("node:path");
const { routeTree, resolveTarget } = require("./lib/route-tree");

const ROOT = (() => {
  const at = process.argv.indexOf("--root");
  return at > -1 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : path.resolve(__dirname, "..");
})();

const APPS = ["admin-ui", "seller-ui", "user-ui"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "coverage"]);
const SOURCE = /\.(tsx|ts)$/;

/** A control site: the text that names a destination, and how much this check trusts it. */
const SITES = [
  { tier: "literal", re: /href\s*=\s*"(\/[^"]*)"/g },
  { tier: "literal", re: /router\.(?:push|replace)\(\s*"(\/[^"]*)"/g },
  { tier: "literal", re: /window\.location\.href\s*=\s*"(\/[^"]*)"/g },
  { tier: "literal", re: /(?:redirect|permanentRedirect)\(\s*"(\/[^"]*)"/g },
  { tier: "shape", re: /href\s*=\s*\{\s*`(\/[^`]*)`\s*\}/g },
  { tier: "shape", re: /router\.(?:push|replace)\(\s*`(\/[^`]*)`/g },
  // A destination built on an interpolated base - `${NEXT_PUBLIC_USER_UI_LINK}/product/${slug}` -
  // leaves this app by construction. Counted, not judged: this app's tree cannot speak for the
  // storefront's, and dropping it would hide the very links a cross-app fix produces.
  { tier: "external", re: /href\s*=\s*\{\s*`(\$\{[^}]*\}[^`]*)`\s*\}/g },
  { tier: "external", re: /router\.(?:push|replace)\(\s*`(\$\{[^}]*\}[^`]*)`/g },
  { tier: "config", re: /(?:actionLink|redirect_link)\s*:\s*"(\/[^"]*)"/g },
];

/** Destinations this check cannot judge, counted so the run says how much it did not read. */
const COMPUTED = [
  { tier: "computed", re: /href\s*=\s*\{(?!\s*[`"])[^}]*\}/g },
  { tier: "computed", re: /router\.(?:push|replace)\(\s*(?!["`])[^)]*\)/g },
  { tier: "computed", re: /window\.location\.href\s*=\s*(?!["'`])[^;]*/g },
];

const sourceFiles = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
};

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/**
 * Read every control in the tree and say which ones do not resolve.
 *
 * @param {string} root repository root, or a fixture root with `apps/<name>/src/app`
 * @returns {{ findings: Array<{file: string, line: number, target: string, verdict: string, tier: string}>, counts: Record<string, number>, apps: number, files: number }}
 */
const sweep = (root) => {
  const findings = [];
  const counts = { literal: 0, shape: 0, config: 0, computed: 0, external: 0, relative: 0, unreadable: 0 };
  let apps = 0;
  let files = 0;
  for (const app of APPS) {
    const appDir = path.join(root, "apps", app);
    const tree = routeTree(path.join(appDir, "src", "app"));
    if (tree.pages.length === 0) continue;
    apps += 1;
    counts.unreadable += tree.unreadable.length;
    for (const file of sourceFiles(path.join(appDir, "src"))) {
      files += 1;
      const text = fs.readFileSync(file, "utf8");
      const relative = path.relative(root, file);
      for (const site of SITES) {
        site.re.lastIndex = 0;
        let match;
        while ((match = site.re.exec(text))) {
          if (site.tier === "external") {
            counts.external += 1;
            continue;
          }
          // Each interpolation is one segment: a template names a shape, not a value.
          const target = match[1].replace(/\$\{[^}]*\}/g, "__segment__");
          const { verdict } = resolveTarget(tree, target);
          counts[site.tier] += 1;
          if (verdict === "leaves-the-app") counts.external += 1;
          else if (verdict === "relative") counts.relative += 1;
          else if (verdict === "missing" || verdict === "not-a-page") {
            findings.push({ file: relative, line: lineOf(text, match.index), target: match[1], verdict, tier: site.tier });
          }
        }
      }
      for (const site of COMPUTED) {
        site.re.lastIndex = 0;
        // Counted, not read: the value does not exist until the page runs.
        while (site.re.exec(text)) counts.computed += 1;
      }
    }
  }
  return { findings, counts, apps, files };
};

const main = () => {
  const { findings, counts, apps, files } = sweep(ROOT);
  const read = counts.literal + counts.shape + counts.config;
  console.log(
    `route targets: ${apps} app(s), ${files} source file(s), ${read} control(s) judged ` +
      `(${counts.literal} literal, ${counts.shape} shaped, ${counts.config} config field(s)) - ` +
      `and ${counts.computed} computed destination(s) this check cannot see, ` +
      `${counts.external} that leave the app, ${counts.relative} not rooted at it.`,
  );
  if (apps === 0 || read === 0) {
    console.log(
      `route targets: measured nothing - ${apps} app(s) with a route tree and ${read} control(s) read. ` +
        "Every UI in this tree carries controls, so a run that finds none is not looking where it thinks it is.",
    );
    process.exit(2);
  }
  for (const finding of findings) {
    const why =
      finding.verdict === "not-a-page"
        ? "is a route handler, not a page"
        : "is not a page this app serves";
    console.log(`  ${finding.file}:${finding.line}  "${finding.target}"  ${why} (${finding.tier})`);
  }
  if (findings.length > 0) {
    console.log(`route targets: ${findings.length} control(s) point at nothing.`);
    process.exit(1);
  }
  console.log("route targets: every judged control resolves in the app it belongs to.");
};

if (require.main === module) main();

module.exports = { sweep };
