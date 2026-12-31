#!/usr/bin/env node
// Required environment variables that nobody documented.
//
// A variable the code refuses a request over, and that is set nowhere, is a
// service that looks healthy and turns every visitor away. The contact form was
// the case that named this check: the route answered 503 to everyone when its
// inbox variable was unset, the variable was in no .env.example, and DEPLOY.md's
// one mention of it sat inside a paragraph that ended by saying it was fixed in
// the code - the opposite of true.
//
// ---------------------------------------------------------------------------
// What "required" means, and how it is told apart from optional
//
// Not a hand-written list, and not "the code mentions process.env". A variable
// is required when both of these hold, read from the code:
//
//   1. It is read with no fallback. The read is `process.env.NAME`,
//      `process.env["NAME"]`, or destructured from `process.env`, and nothing
//      follows it that supplies a value when it is unset: no `|| default`, no
//      `?? default`. A read with a fallback is optional, whatever it is used
//      for - the process starts without it and behaves.
//
//   2. Its value decides a refusal. The variable, or the const it is bound to,
//      is tested in an `if` condition - truthiness, `!x`, `x === ""`,
//      `x.length === 0` - and the branch that test controls refuses: it answers
//      a request with a 5xx (or sendApiError with one), or it stops the process
//      at boot (`process.exit(1)`, a throw). Both are the shape where an unset
//      variable is not a missing feature but a wall: the visitor gets an error,
//      or the service never comes up.
//
// A read passed straight into a helper - parseTrustProxy(process.env.X) - is
// neither: the default may live inside the helper, and this reader does not
// follow a call into its body. Those are counted as undecided and printed under
// --show-undecided, not as findings. Guessing there would either invent
// requirements or excuse real ones.
//
// ---------------------------------------------------------------------------
// The two classes that are not "required", and the difference between them
//
// `silent` - the variable HAS a fallback, and the fallback is a real destination. A
// deployment that forgets it sends traffic to a live host instead of failing, which is
// its own defect and a different one.
//
// `unrefused` - the variable has NO fallback and nothing refuses over it, and its value
// is interpolated into a string. This is the shape that ships a site which looks alive
// and cannot reach its own API: Next inlines a `NEXT_PUBLIC_` value at build time, so an
// unset one becomes the literal string "undefined" inside every URL that interpolates
// it, with no compile error, no warning and no runtime error.
//
// The question for `unrefused` is asked of the APP, not of each site: does this app's own
// next.config.js refuse over the variable its own code requires? One refusal covers every
// page in the app, including pages written later; a fix per site covers one site and is
// re-broken by the next page. The list is parsed out of next.config.js rather than
// imported, because that file loads plugins and the check reads what it declares, not
// what it does.
//
// Three things are deliberately outside the class: a read passed straight into a helper
// (chatSocketUrl(process.env.X)), because the default may live in the helper; a
// variable whose absence disables a feature rather than misdirecting traffic
// (NEXT_PUBLIC_STRIPE_PUBLIC_KEY, whose config logs rather than throws, on purpose); and a
// read under `packages/`, which has no build of its own and no next.config.js to refuse
// over it - the class reports an app that could carry the refusal, not a directory that
// cannot.

// ---------------------------------------------------------------------------
// What counts as documented
//
// Two files, both of which a deploy needs:
//
//   .env.example  a line `NAME=`, not commented out. The file is the list of
//                 variables a deploy is expected to set.
//   DEPLOY.md     an entry: a line whose text starts with the name - a bullet,
//                 a table cell, or a `NAME=`/`NAME:` line - followed by its
//                 value or its description.
//
// A mention inside a sentence is not an entry. DEPLOY.md's contact-form
// paragraph names CONTACT_INBOX_EMAIL in the middle of a line about rate
// limiting, and a reader looking for what to set finds nothing to set. The
// check says so rather than counting the mention.
//
// Exit: 1 when a required variable is missing from either file, 0 when every
// one of them is documented in both. --json prints the same result as an object.
//
// Run from the repo root: node scripts/env-required-check.js [--json]

const fs = require("fs");
const path = require("path");

const ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".next", "coverage", ".turbo"]);
const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];

// Standard names, excluded by name rather than by a pattern. Each one is set by
// the platform the code runs on, not by a deploy, so documenting them in
// .env.example would be wrong rather than missing. Written out one by one on
// purpose: the next person adding a name has to type it, and a name in a list
// can be reviewed where a pattern cannot.
const STANDARD_NAMES = new Set([
  "NODE_ENV", // set by Node's own tooling and by every CI runner
  "PORT", // set by the platform that assigns the listening port
  "TZ", // set by the container's clock configuration
  "HOME", // set by the shell and the OS
  "PATH", // set by the shell
  "CI", // set by the CI provider
]);

const ENV_READ = /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\])/g;
const DESTRUCTURED = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*process\.env\b/g;
const REFUSAL =
  /sendApiError\s*\([^)]*\b5\d\d\b|status\s*:\s*5\d\d\b|\.status\s*\(\s*5\d\d\s*\)|process\.exit\s*\(\s*[1-9]\s*\)|\bthrow\b/;

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

// The block a read sits in: the nearest enclosing braces, found by walking back
// and counting. It is the function body for the shapes this reads, which is all
// the refusal test needs.
function enclosingBlock(code, offset) {
  let depth = 0;
  for (let i = offset - 1; i >= 0; i--) {
    if (code[i] === "}") depth++;
    else if (code[i] === "{") {
      if (depth === 0) {
        let d = 0;
        for (let j = i; j < code.length; j++) {
          if (code[j] === "{") d++;
          else if (code[j] === "}") {
            d--;
            if (d === 0) return { start: i, end: j };
          }
        }
        return { start: i, end: code.length };
      }
      depth--;
    }
  }
  return { start: 0, end: code.length };
}

// The name a read lands in, when the statement binds one: `const INBOX = ...`,
// `const { INBOX } = ...`. Used to follow the value into the condition that
// tests it.
function boundName(code, offset) {
  const before = code.slice(Math.max(0, offset - 300), offset);
  const statement = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}")) + 1);
  const simple = statement.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*[^;]*$/);
  if (simple) return simple[1];
  const destructured = statement.match(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*[^;]*$/);
  if (destructured) {
    const names = destructured[1]
      .split(",")
      .map((part) => part.trim().split(":").pop().trim())
      .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
    if (names.length === 1) return names[0];
  }
  return null;
}

// The fallback on the same statement, as text: `|| x` or `?? x` after the read.
// A read followed by a call or a comparison has none.
function fallbackOf(code, end) {
  let at = end;
  while (at < code.length && /[ \t]/.test(code[at])) at++;
  let operator = null;
  if (code.startsWith("||", at)) operator = "||";
  else if (code.startsWith("??", at)) operator = "??";
  if (operator === null) return null;
  at += operator.length;
  while (at < code.length && /\s/.test(code[at])) at++;
  const quote = code[at];
  if (quote === '"' || quote === "'" || quote === "`") {
    let i = at + 1;
    while (i < code.length && code[i] !== quote) i++;
    return code.slice(at + 1, i);
  }
  let i = at;
  while (i < code.length && !/[;,\n)}\]]/.test(code[i])) i++;
  return code.slice(at, i).trim();
}

// A fallback that would work if nothing were configured: a real address, a real
// URL, or a token-shaped literal. "changeme", "", "development" and 6007 are
// placeholders - the process starts and fails visibly. `ops@example.com` is not:
// an unconfigured deployment sends the mail there and nobody is told.
function isRealDestination(literal) {
  const text = String(literal).trim();
  if (/^[^\s@"']+@[^\s@"']+\.[A-Za-z]{2,}$/.test(text)) return true;
  if (/^https?:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) return true;
  if (/^[A-Za-z0-9_\-+./=]{20,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text)) return true;
  return false;
}

// Does a condition in this block test the name and refuse when it is missing?
function decidesRefusal(code, block, name) {
  const body = code.slice(block.start, block.end);
  const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  const conditions = /(?:if|while)\s*\(/g;
  let m;
  while ((m = conditions.exec(body))) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < body.length; i++) {
      if (body[i] === "(") depth++;
      else if (body[i] === ")") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    if (!word.test(body.slice(open + 1, close))) continue;
    let at = close + 1;
    while (at < body.length && /\s/.test(body[at])) at++;
    let branch;
    if (body[at] === "{") {
      let d = 0;
      let end = -1;
      for (let i = at; i < body.length; i++) {
        if (body[i] === "{") d++;
        else if (body[i] === "}") {
          d--;
          if (d === 0) {
            end = i;
            break;
          }
        }
      }
      branch = end < 0 ? "" : body.slice(at + 1, end);
    } else {
      const end = body.indexOf(";", at);
      branch = body.slice(at, end < 0 ? undefined : end);
    }
    if (REFUSAL.test(branch)) return true;
  }
  return false;
}

// An entry, not a mention: the name starts the line, a bullet, or a table cell.
function documentedInDeploy(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entry = new RegExp("^`?" + escaped + "`?(?:\\s|=|:|\\||$)");
  return text.split("\n").some((line) => {
    const stripped = line
      .trim()
      .replace(/^(?:[-*+]|\d+\.)\s+/, "")
      .replace(/^\|/, "")
      .trim();
    return entry.test(stripped);
  });
}

function documentedInEnvExample(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entry = new RegExp("^\\s*" + escaped + "\\s*=");
  return text.split("\n").some((line) => entry.test(line));
}

function readFileIfPresent(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {{ rootDir?: string, roots?: string[] }} [options]
 * @returns {{ required: any[], findings: any[], undecided: any[], silent: any[] }}
 */

// A variable whose absence disables a feature rather than misdirecting traffic is not this class.
// `NEXT_PUBLIC_STRIPE_PUBLIC_KEY` is the case: it is public by design, and the config logs rather
// than throws for it on purpose - a marketplace that still takes cash on delivery beats an outage
// over a payment misconfiguration. It is the neighbouring case, not a member.
const DISABLES_A_FEATURE = new Set(["NEXT_PUBLIC_STRIPE_PUBLIC_KEY"]);

// The names an app's build refuses over, read from that app's own next.config.js. The list is
// parsed rather than imported: next.config.js is CommonJS that loads plugins, and the check should
// read what it declares, not run it.
function buildRefusalsOf(source) {
  const list = source.match(/REQUIRED_PUBLIC_URL_VARS\s*=\s*\[([\s\S]*?)\]/);
  if (!list) return null;
  return new Set([...list[1].matchAll(/"([A-Za-z_0-9]+)"|'([A-Za-z_0-9]+)'/g)].map((m) => m[1] || m[2]));
}

function scan({ rootDir = process.cwd(), roots = ROOTS } = {}) {
  const files = [];
  for (const root of roots) walk(path.join(rootDir, root), files);

  const reads = [];
  for (const file of files) {
    const code = fs.readFileSync(file, "utf8");
    const lineOf = lineIndex(code);
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    const record = (name, at, end) => {
      const block = enclosingBlock(code, at);
      const bound = boundName(code, at);
      reads.push({
        name,
        file: relative,
        line: lineOf(at),
        fallback: fallbackOf(code, end),
        required: false,
        bound,
        block,
        code,
      });
    };
    let m;
    ENV_READ.lastIndex = 0;
    while ((m = ENV_READ.exec(code))) record(m[1] || m[2], m.index, m.index + m[0].length);
    DESTRUCTURED.lastIndex = 0;
    while ((m = DESTRUCTURED.exec(code))) {
      const at = m.index + m[0].length;
      for (const part of m[1].split(",")) {
        const name = (part.trim().split(":").pop() || "").trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) record(name, at, at);
      }
    }
  }

  const envExample = readFileIfPresent(path.join(rootDir, ".env.example"));
  const deploy = readFileIfPresent(path.join(rootDir, "DEPLOY.md"));

  const required = [];
  const undecided = [];
  const silent = [];
  for (const read of reads) {
    if (STANDARD_NAMES.has(read.name)) continue;
    if (read.fallback !== null) {
      // A fallback is optional, unless it would work: then the variable is not
      // required, it is silently defaulted, and the deployment that forgets it
      // sends somewhere real instead of failing.
      if (isRealDestination(read.fallback)) {
        silent.push({
          name: read.name,
          file: read.file,
          line: read.line,
          fallback: String(read.fallback).trim(),
        });
      }
      continue;
    }
    const name = read.bound || read.name;
    const refuses = read.bound
      ? decidesRefusal(read.code, read.block, read.bound)
      : decidesRefusal(read.code, read.block, read.name);
    if (!refuses) {
      undecided.push({ ...read, why: read.bound ? `read into ${read.bound}, not used to refuse` : "not used to refuse" });
      continue;
    }
    const inEnvExample = envExample === null ? false : documentedInEnvExample(envExample, read.name);
    const inDeploy = deploy === null ? false : documentedInDeploy(deploy, read.name);
    required.push({
      name: read.name,
      file: read.file,
      line: read.line,
      envExample: inEnvExample,
      deploy: inDeploy,
    });
  }

  // One row per variable: a variable read in five places is one variable.
  const byName = new Map();
  for (const item of required) {
    const existing = byName.get(item.name);
    if (existing) {
      existing.sites.push(`${item.file}:${item.line}`);
      existing.envExample = existing.envExample || item.envExample;
      existing.deploy = existing.deploy || item.deploy;
    } else {
      byName.set(item.name, {
        name: item.name,
        sites: [`${item.file}:${item.line}`],
        envExample: item.envExample,
        deploy: item.deploy,
      });
    }
  }

  const variables = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const findings = variables.filter((variable) => !variable.envExample || !variable.deploy);
  // A `NEXT_PUBLIC_` value is inlined at build time: unset, it becomes the literal string
  // "undefined" inside every URL that interpolates it, and the site ships alive and unable to reach
  // its own API. No refusal inside a page can stop that - the build is the only place that can - so
  // the question is asked of the app, not of each site: does this app's own next.config.js refuse
  // over the variable its own code requires? A baseline of apps is a list someone can argue about;
  // a baseline of the thirty-eight sites that interpolate one is the check not existing.
  //
  // This is a different bucket from `silent` above, and the two must not be confused: `silent` means
  // a fallback that points somewhere real, so a deployment that forgets the variable sends traffic
  // to a live host instead of failing. `unrefused` means there is no fallback and nothing refuses.
  const unrefused = [];
  const publicReadsByApp = new Map();
  for (const read of reads) {
    if (!read.name.startsWith("NEXT_PUBLIC_")) continue;
    if (read.fallback !== null) continue;
    if (DISABLES_A_FEATURE.has(read.name)) continue;
    // The shape that becomes a wrong address is the value interpolated into a string. A read passed
    // straight into a helper - chatSocketUrl(process.env.X) - is neither, for the reason the two
    // required clauses give above: the default may live inside the helper, and this reader does not
    // follow a call into its body.
    const escaped = read.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const interpolated = new RegExp(
      "\\$\\{\\s*process\\.env(?:\\.|\\[\\s*[\"'])" + escaped + "(?:[\"']\\s*\\])?\\s*\\}",
    ).test(read.code);
    if (!interpolated) continue;
    // An app, not a site: `apps/<app>/...`. A read in `packages/` has no build of its own and no
    // next.config.js to refuse over it, so it is out of this class rather than reported against a
    // directory that cannot carry the refusal.
    const segments = String(read.file).split("/");
    if (segments[0] !== "apps" || segments.length < 3) continue;
    const app = `apps/${segments[1]}`;
    if (!publicReadsByApp.has(app)) publicReadsByApp.set(app, new Map());
    const byName = publicReadsByApp.get(app);
    if (!byName.has(read.name)) byName.set(read.name, `${read.file}:${read.line}`);
  }
  for (const [app, byName] of publicReadsByApp) {
    const configSource = readFileIfPresent(path.join(rootDir, app, "next.config.js"));
    const refused = configSource === null ? null : buildRefusalsOf(configSource);
    for (const [name, site] of byName) {
      if (refused !== null && refused.has(name)) continue;
      unrefused.push({
        app,
        name,
        site,
        link:
          configSource === null
            ? `${app}/next.config.js is not there`
            : refused === null
              ? `${app}/next.config.js declares no build refusal`
              : `${app}/next.config.js refuses over ${[...refused].join(", ") || "nothing"}`,
      });
    }
  }

  // An app-level example names variables nothing reads, and no check compared the two: this script
  // read the root `.env.example` and only that one, so `apps/user-ui/.env.example` could document a
  // variable that appears nowhere else in the repository and every check stayed green (row 4349). The
  // walk below reads each app's example and reports every name the code never reads - a name a deploy
  // would set for nothing, in the one file a deploy reads.
  const staleExamples = [];
  const readNames = new Set(reads.map((read) => read.name));
  // A name is also read when it is the value of an exported constant that a bracket read uses: this
  // walk models `process.env.NAME`, `process.env["NAME"]` and a destructure, and
  // `apps/user-ui/src/utils/seller-read-endpoint.ts` reads none of those - it exports the string
  // `SELLER_SERVICE_INTERNAL_URL` as a constant and reads `env[SELLER_SERVICE_INTERNAL_URL_ENV]`. A
  // false positive here costs a deployment its documentation, which is worse than the silence this
  // check was written to break, so the set is the reads UNION the constants followed this way.
  //
  // The constant does not have to be exported: a local constant read through a bracket is the same read
  // one scope narrower, and counting only the exported ones would report a name that is read as a name
  // nothing reads - the same false positive, in a smaller scope. Row 4369 carries this spelling as the
  // first one to add.
  //
  // One level of indirection, resolved - not "the name appears somewhere in the file". A mention in a
  // comment, a docblock, a `// TODO: wire X` or a string nothing compares to `env` is not a read, and
  // counting one would print a shorter list while the variable was still read by nothing. Comments are
  // stripped before either pattern runs, which is what keeps a commented-out read from counting.
  const withoutComments = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const constantValues = new Map();
  const bracketReads = new Set();
  for (const root of roots) {
    for (const file of walk(path.join(rootDir, root), [])) {
      let text = "";
      try {
        text = withoutComments(fs.readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      for (const match of text.matchAll(
        /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g,
      )) {
        constantValues.set(match[1], match[2]);
      }
      for (const match of text.matchAll(/\b(?:process\.)?env\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g)) {
        bracketReads.add(match[1]);
      }
    }
  }
  const followed = new Set();
  for (const identifier of bracketReads) {
    const value = constantValues.get(identifier);
    if (value !== undefined) followed.add(value);
  }
  let appDirs = [];
  try {
    appDirs = fs.readdirSync(path.join(rootDir, "apps"), { withFileTypes: true });
  } catch {
    appDirs = [];
  }
  for (const app of appDirs) {
    if (!app.isDirectory()) continue;
    const example = readFileIfPresent(path.join(rootDir, "apps", app.name, ".env.example"));
    if (!example) continue;
    for (const line of example.split("\n")) {
      const match = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
      if (!match) continue;
      if (readNames.has(match[1]) || followed.has(match[1])) continue;
      staleExamples.push({ name: match[1], file: `apps/${app.name}/.env.example` });
    }
  }

  return { required: variables, findings, undecided, silent, unrefused, staleExamples };
}

function main() {
  const json = process.argv.includes("--json");
  const showUndecided = process.argv.includes("--show-undecided");
  const rootDir = process.cwd();
  const result = scan({ rootDir });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `\nenv required: ${result.required.length} variable(s) the code refuses over and sets nowhere by default`,
    );
    for (const variable of result.findings) {
      const missing = [];
      if (!variable.envExample) missing.push(".env.example has no entry");
      if (!variable.deploy) missing.push("DEPLOY.md has no entry (a mention inside a sentence is not one)");
      console.log(`  UNDOCUMENTED ${variable.name}  (${variable.sites.join(", ")})`);
      console.log(`      ${missing.join("; ")}`);
    }
    if (showUndecided) {
      for (const read of result.undecided) {
        console.log(`  undecided ${read.name}  (${read.file}:${read.line})  ${read.why}`);
      }
    }
    for (const item of result.silent) {
      console.log(`  SILENT-DEFAULT ${item.name}  (${item.file}:${item.line})  fallback ${JSON.stringify(item.fallback)}`);
      console.log(
        "      the fallback is a real destination, so an unconfigured deployment sends there instead of failing",
      );
    }
    for (const item of result.unrefused) {
      console.log(`  UNREFUSED ${item.name}  (${item.site})`);
      console.log(
        `      the app requires it and nothing refuses: ${item.link}. An unset NEXT_PUBLIC_ value is inlined as the literal string "undefined"`,
      );
    }
    for (const item of result.staleExamples) {
      console.log(`  STALE EXAMPLE ${item.name}  (${item.file})`);
      console.log(
        "      no static read found - a literal process.env read, a destructure, or a constant a bracket read uses - so nothing this scan can see reads it",
      );
    }
    console.log(
      `\ndocumented: ${result.required.length - result.findings.length} of ${result.required.length} required variable(s) in both files`,
    );
  }

  // The stale examples are REPORTED and not refused: whether each one is a name a deploy should stop
  // setting is a decision per line, and three of them are still documented in the root example
  // (lines 54, 55 and 93), so failing here would block a landing on a judgement this check cannot
  // make. None of the three is in DEPLOY.md - the fourth that was documented there was
  // SELLER_SERVICE_INTERNAL_URL, which the constant follow took off the list. The list is
  // printed so nobody has to find them again (row 4349).
  return result.findings.length > 0 || result.silent.length > 0 || result.unrefused.length > 0 ? 1 : 0;
}

if (require.main === module) process.exit(main());

module.exports = { scan };
