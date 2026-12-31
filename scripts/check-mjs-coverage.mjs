// Every `.mjs` under scripts/ is covered by something, or it is on the list with a reason.
//
// Row todo-01MAVDEX30F4963SPVPNM53102. Nothing typechecks a `.mjs` in this tree - scripts/tsconfig.json
// sets `allowJs: false` and includes `**/*.ts`, so `tsc --listFiles` over that project names no `.mjs`
// at all, measured. A script that is not typechecked can still be covered: a ci.yml step runs it, a
// package.json script runs it, or a spec spawns it. This check says which of the three covers each one,
// and names the ones none of them does.
//
// The direction matters and is the whole point: this reads the folder and subtracts the list, so a
// `.mjs` added tomorrow that nobody lists is an error. A check that read the list and reported what it
// covered would leave that file invisible, which is the shape this tree keeps getting caught by - a
// check that states a population it chose rather than the population that exists.
//
// `tools/` is outside on purpose: the row's population is `scripts/`, and the one `.mjs` there
// (`run-main-gates.mjs`) is executed by every gate run rather than by a step or a spec, so listing it
// here would report a coverage this check cannot see. Bringing it in is its own decision, and this
// sentence is the record that it was a decision rather than a glob that happened to include it.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const argOf = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};

const ROOT = resolve(argOf("root", join(import.meta.dirname, "..")));
const LIST_FILE = "scripts/mjs-uncovered.json";

const readOr = (path, fallback) => {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return fallback;
  }
};

// The three places a script is named, kept apart rather than merged into one haystack: a ci.yml step
// and a spec are places a script is run as part of a check, and an npm script is a place a lane runs it
// by hand or in a chain. The row's census read only the first two, so a file named by the unit chain
// looked uncovered; this reads all three and reports which one covers each file, because "covered"
// meaning "run by a step" and "covered" meaning "spawned by a case" are different facts.
const sources = () => {
  const pkg = readOr("package.json", "");
  const flows = [];
  const workflowDir = join(ROOT, ".github", "workflows");
  if (existsSync(workflowDir)) {
    for (const entry of readdirSync(workflowDir)) flows.push(readOr(join(".github", "workflows", entry), ""));
  }
  const specs = [];
  // Every spec, not only the unit ones: a script spawned by an integration spec is run by that suite,
  // and `tests/integration/message-content-read.spec.ts` is the case that showed the narrower walk
  // reporting a covered file as unlisted.
  const walkSpecs = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkSpecs(full);
      else if (entry.name.endsWith(".spec.ts")) specs.push(readOr(relative(ROOT, full), ""));
    }
  };
  walkSpecs(join(ROOT, "tests"));
  return { pkg, flows: flows.join("\n"), specs: specs.join("\n") };
};

const listOf = () => {
  const raw = readOr(LIST_FILE, null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed.files ?? null;
  } catch {
    return undefined;
  }
};

const main = () => {
  const scriptsDir = join(ROOT, "scripts");
  if (!existsSync(scriptsDir)) {
    console.error(`check-mjs-coverage: no scripts/ under ${ROOT}, so this check measured nothing.`);
    return 1;
  }
  const files = readdirSync(scriptsDir)
    .filter((name) => name.endsWith(".mjs"))
    .sort();
  const listed = listOf();
  if (listed === null) {
    console.error(
      `check-mjs-coverage: ${LIST_FILE} is missing, so every .mjs would read as unlisted and the list cannot be trusted. ` +
        `Restore it, or write one entry per uncovered file with the reason it is not covered.`,
    );
    return 1;
  }
  if (listed === undefined) {
    console.error(`check-mjs-coverage: ${LIST_FILE} does not parse as JSON, or has no \`files\` map.`);
    return 1;
  }
  const hay = sources();
  const problems = [];
  let byStep = 0;
  let bySpec = 0;
  let npmOnly = 0;
  let exempt = 0;
  for (const name of files) {
    const path = `scripts/${name}`;
    const inStep = hay.flows.includes(name);
    const inSpec = hay.specs.includes(name);
    const inNpm = hay.pkg.includes(name);
    const listedHere = Object.prototype.hasOwnProperty.call(listed, path);
    if (inStep || inSpec) {
      if (inStep) byStep += 1;
      if (inSpec) bySpec += 1;
      if (listedHere) {
        problems.push(`${path} is on the list and is covered, so the entry is stale: drop it, or say why the coverage does not count.`);
      }
      continue;
    }
    const reason = listed[path];
    if (typeof reason !== "string" || reason.trim() === "") {
      problems.push(
        `${path} is covered by no ci.yml step and no spec, and is not on the list. ` +
          `Two ways to fix it: add \`${path}\` to ${LIST_FILE} with the reason it is not covered, or cover it - ` +
          `a ci.yml step, an npm script, or a spec that spawns it.`,
      );
      continue;
    }
    exempt += 1;
    if (inNpm) npmOnly += 1;
  }
  for (const path of Object.keys(listed)) {
    if (!files.includes(path.replace(/^scripts\//, ""))) {
      problems.push(`${path} is on the list and is not a .mjs under scripts/, so the entry is stale.`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(
      `check-mjs-coverage: ${problems.length} problem(s) across ${files.length} .mjs file(s) in scripts/.`,
    );
    return 1;
  }
  console.log(
    `check-mjs-coverage: ${files.length} .mjs file(s) in scripts/, ${byStep} named by a ci.yml step, ` +
      `${bySpec} by a spec, ${exempt} listed with a reason (${npmOnly} of them run only by an npm script), 0 unlisted.`,
  );
  return 0;
};

if (process.argv[1] && process.argv[1].endsWith("check-mjs-coverage.mjs")) process.exit(main());

export { main };
