#!/usr/bin/env node
// An inline input type on a money path can declare a field that every call site fills and nothing reads.
// The compiler catches the removal, never the absence of a reader, so the field sits there looking
// load-bearing. This walk names those fields. The limits it carries - a spread, a whole-input destructure,
// a cast or a non-null assertion counts as a read, an unclassifiable site is a refusal rather than a pass,
// and only readers inside the declaring function are seen - are stated in scripts/lib/unread-input-fields.js,
// which owns the walk itself.
//
// Every finding and every refusal must be declared in the allow list with the reason it stands. Entries are
// keyed by file, enclosing function, parameter and shape, never by line, so an inserted line cannot silently
// un-declare one.
//
// Exit codes say which answer this is, because "clean" and "found nothing to look at" are different facts:
//   0  every finding and refusal is declared
//   1  at least one undeclared field is declared and never read
//   2  the walk could not look: no files, no inline-object parameter, a root that could not be read, or an
//      allow file that is missing, unparsable, not an object with the two lists this script reads, or
//      holding an element that is not an entry of the shape those lists declare
//   3  at least one undeclared site the walk could not follow
const fs = require("fs");
const path = require("path");
const { scanSource, declaredFor, driftedFor, coveredBy } = require("./lib/unread-input-fields");

// The roots are the money path this cut covers, and both of these can be named on the command line so
// a case can drive the empty-root refusal and a drifted entry rather than describe them.
//
// Arguments rather than environment variables, because a variable is inherited: a value left in a
// shell by another command would change the population this walked or the list it excused, and
// nothing in the run would say so. Each flag with nothing after it is refused rather than read as
// the default, which is the same shape of silent fallback one level down.
const flag = (name) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return null;
  const value = process.argv[at + 1];
  if (!value) {
    console.error(`check-unread-input-fields: ${name} needs a value; refusing rather than reading the default by accident.`);
    process.exit(2);
  }
  return value;
};
const ROOTS = flag("--roots") ? flag("--roots").split(",") : ["apps/order-service/src", "packages/utils"];
// `--roots a,,b` is one empty element among real ones. An empty path is not a root: walked, it is
// either the working directory - the whole repository - or a read that fails with a message about a
// directory with no name, and a refusal nobody can act on is not a refusal. Same shape as a flag
// with nothing after it: name the position and stop.
const emptyRoot = ROOTS.findIndex((root) => root.trim() === "");
if (emptyRoot !== -1) {
  console.error(
    `check-unread-input-fields: --roots has an empty element at position ${emptyRoot + 1}; every root needs a path.`,
  );
  process.exit(2);
}
// The allow path is nameable for the same reason the roots are: a case has to be able to drive a
// declared entry whose count drifted, rather than describe one.
const ALLOW = flag("--allow") || path.join(__dirname, "unread-input-fields.allow.json");

const collect = (dir, out = []) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // A root that cannot be read is a refusal, not a stack trace: a walk that cannot see its subject has
    // not found it clean.
    throw Object.assign(new Error(`cannot read ${dir}: ${error.message}`), { code: "ROOT_UNREADABLE" });
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collect(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    if (entry.name.endsWith(".d.ts") || entry.name.includes(".spec.")) continue;
    out.push(full);
  }
  return out;
};

/**
 * A workflow command's payload, escaped by the runner's own rules.
 *
 * The annotations carry text the walk did not author - a file path, a property name - and a raw newline
 * in either one ends the command, so the next line is read as a command of its own. A file whose name
 * contains a newline and "::error::" forges an annotation the runner believes came from us. So the
 * message is escaped for %, LF and CR, the properties additionally for `:` and `,`, and a path or a
 * property containing a newline or a carriage return is refused outright: no real file has one, and a
 * refusal is louder than an escape.
 */
const escapeData = (value) => String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (value) => escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
const hasControlLine = (value) => /[\r\n]/.test(String(value));

/** For the human-readable log line: a path with a line break in it must not break the line. */
const printable = (value) => String(value).replace(/\r/g, "\\r").replace(/\n/g, "\\n");

const main = () => {
  const unread = [];
  const refused = [];
  let files = 0;
  let parametersSeen = 0;
  let allow = { unread: [], unclassified: [] };
  try {
    // The allow file is read inside this try with the roots, because a config that cannot be parsed is
    // the same kind of answer as a root that cannot be read: the walk could not look, which is exit 2.
    // Outside it, a broken allow file was an uncaught parse error and a stack trace, and the shell read
    // it as exit 1 - the code this script defines as "a field is declared and never read".
    // A config that cannot be read is not a config that declares nothing. The file has to exist, parse,
    // and have both of its lists - an array, a missing file or a half-written object all used to read as
    // "nothing is declared", which reports every declared field as a new finding and exits 1.
    if (!fs.existsSync(ALLOW)) {
      throw Object.assign(new Error(`the allow list ${ALLOW} does not exist, so nothing is declared`), { code: "ALLOW_UNREADABLE" });
    }
    allow = JSON.parse(fs.readFileSync(ALLOW, "utf8"));
    if (!allow || typeof allow !== "object" || Array.isArray(allow) || !Array.isArray(allow.unread) || !Array.isArray(allow.unclassified)) {
      throw Object.assign(
        new Error(`the allow list ${ALLOW} is not an object with unread and unclassified arrays`),
        { code: "ALLOW_UNREADABLE" },
      );
    }
    // One level down as well: a list of the right keys holding the wrong elements still behaves as a
    // list that declares nothing, and then every declared field is reported as a new finding - a red run
    // that says the tree is wrong when the config is. The first bad element is named rather than counted.
    for (const kind of ["unread", "unclassified"]) {
      const bad = allow[kind].findIndex((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
        if (typeof entry.file !== "string" || typeof entry.fn !== "string" || typeof entry.parameter !== "string") return true;
        if (!Number.isFinite(Number(entry.count))) return true;
        const shaped =
          (Array.isArray(entry.properties) && entry.properties.every((property) => typeof property === "string")) ||
          typeof entry.why === "string";
        return !shaped;
      });
      if (bad !== -1) {
        throw Object.assign(
          new Error(
            `the allow list ${ALLOW} has a bad ${kind}[${bad}]: an entry needs string file, fn and parameter, a numeric count, and either an array of string properties or a why`,
          ),
          { code: "ALLOW_UNREADABLE" },
        );
      }
    }
    for (const root of ROOTS) {
      for (const file of collect(root)) {
        files += 1;
        const result = scanSource(file, fs.readFileSync(file, "utf8"));
        parametersSeen += result.parametersSeen;
        for (const finding of result.unread) {
          const drifted = driftedFor(allow, "unread", finding);
          if (drifted) {
            refused.push({
              ...finding,
              why: `declared entry covers ${drifted.count} propert${Number(drifted.count) === 1 ? "y" : "ies"} and the walk found ${coveredBy(finding)}`,
            });
            continue;
          }
          if (!declaredFor(allow, "unread", finding)) unread.push(finding);
        }
        for (const finding of result.unclassified) {
          const drifted = driftedFor(allow, "unclassified", finding);
          if (drifted) {
            refused.push({ ...finding, why: `declared entry covers ${drifted.count} and the walk found ${coveredBy(finding)}` });
            continue;
          }
          if (!declaredFor(allow, "unclassified", finding)) refused.push(finding);
        }
      }
    }
  } catch (error) {
    const message =
      error && (error.code === "ROOT_UNREADABLE" || error.code === "ALLOW_UNREADABLE")
        ? error.message
        : `cannot read the allow list ${ALLOW}: ${error.message}`;
    // The message can carry a path - the root from the environment, or the allow file - so it is escaped
    // on both lines. A crafted root with a newline in it would otherwise forge a workflow command here.
    console.log(`unread input fields: refused - ${printable(message)}`);
    // A bare annotation, because a refusal is not about one line: the run could not look at all.
    console.log(`::error::unread input fields: refused - ${escapeData(message)}`);
    process.exit(2);
  }

  // Annotated as well as printed: the three kinds of answer are different work for whoever reads the
  // pull request - a field nobody reads is a fix, a site the walk could not follow is a decision - and
  // without an annotation all three are one red step whose kind lives only in the log.
  const annotate = (kind, finding, line) => {
    // A path or a property with a newline in it is refused rather than escaped: the annotation could be
    // made safe, but a file named with a line break is not a file this walk should be reading.
    if (hasControlLine(finding.file) || hasControlLine(finding.parameter) || (finding.properties || []).some(hasControlLine)) {
      console.log(`::error::unread input fields: refused - a finding's path or property contains a line break, which no real file has`);
      return false;
    }
    console.log(`::error file=${escapeProperty(finding.file)},line=${escapeProperty(finding.line)}::${kind}: ${escapeData(line)}`);
    return true;
  };
  let refusedForShape = false;
  for (const finding of unread) {
    const line = `${finding.fn}(${finding.parameter}) never reads ${finding.properties.join(", ")}`;
    console.log(`unread: ${printable(finding.file)}:${finding.line} ${printable(line)}`);
    if (!annotate("unread", finding, line)) refusedForShape = true;
  }
  for (const finding of refused) {
    const line = `${finding.fn}(${finding.parameter}) - ${finding.why}`;
    console.log(`refused: ${printable(finding.file)}:${finding.line} ${printable(line)}`);
    if (!annotate("refused", finding, line)) refusedForShape = true;
  }
  console.log(
    `unread input fields: ${files} file(s), ${parametersSeen} inline input(s) examined; ` +
      `${unread.length} undeclared unread field(s), ${refused.length} undeclared refusal(s)`,
  );
  // The ground this run walked, on every run rather than only when it was redirected: "every check
  // exited 0" is a statement about a population, and a reader has to be able to see which one
  // without reconstructing the command line.
  console.log(`  walked ${ROOTS.join(", ")}; allow ${ALLOW}`);
  // Nothing examined is a refusal: a walk that measured nothing is not a clean tree, and this is the
  // count-guard lesson - a gate that passes when it saw nothing reports green over the thing it exists for.
  if (files === 0 || parametersSeen === 0) {
    console.log("unread input fields: refused - the walk examined no inline input at all");
    console.log("::error::unread input fields: refused - the walk examined no inline input at all");
    process.exit(2);
  }
  if (refusedForShape) process.exit(3);
  if (unread.length > 0) process.exit(1);
  if (refused.length > 0) process.exit(3);
  process.exit(0);
};

main();
