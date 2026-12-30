#!/usr/bin/env node
// A transaction callback's parameter is typed `Prisma.TransactionClient`, or it is left unannotated
// for the overload to type. It is never `any`, and it is never some other type.
//
// Why this exists. The transaction callbacks in the order service were annotated `any` until #2338
// typed them. That change was pinned by nothing: loosening one back to `any` left the build, every
// gate and every spec green, because an `any` parameter is not a type error - it is the absence of
// one. The withdrawal spec next to the change pins the decision's union, not the annotation. So the
// only thing standing between the tree and the `any` again was a reviewer reading the diff, and a
// reviewer reading a diff is a snapshot, not a guard.
//
// What it accepts:
//
//   typed       `(tx: Prisma.TransactionClient)`, or any annotation naming a TransactionClient type
//               (`TransactionClient`, `Prisma.TransactionClient`, a qualified alias of either).
//   contextual  `(tx)` with no annotation. Prisma's `$transaction` overload types the parameter, so
//               an unannotated parameter is `Prisma.TransactionClient` and the body is checked
//               against it. This is accepted, and counted, because it is the shape the fifteen sites
//               in the order service took where the body did not need a name for the type.
//
// It reads two arms, because the defect has two shapes. The first is the `$transaction` callback whose
// parameter is annotated `any`. The second is any other parameter or field named `tx` annotated `any`:
// the callbacks were typed first and the helpers they hand the handle to were not, so a money write
// inside `bumpWalletLock(tx: any, ...)` was still checked against nothing while the callback that
// called it read as typed. A census that covered only the callbacks would have reported a clean
// surface it had not read.
//
// It reads a third arm too: `prisma: any`. The same defect lives under another name - a handle
// called `prisma` annotated `any` - and a census that reads one name reports a clean surface while
// the other sits in the tree. That is not hypothetical: `coupon-usage-reconcile.ts` held
// `counterIsAbsent(prisma: any, couponId)` while this walk reported no other sites, and 36 more
// sites across 13 files named the handle `prisma`. Thirty of those are typed. Six are fields on
// injected deps objects and are deferred by name to their own row (DEFERRED below), because each
// needs the narrowest structural type read off its own module's calls and that is a design decision
// per module rather than a mechanical edit.
//
// What it reports:
//
//   `any`       an explicit `any` on a `$transaction` callback opts the body out of the overload's
//               typing: every `tx.foo` in it is unchecked, which is the whole defect this file exists
//               for. Any other `tx: any` - a helper's parameter, an input object's field, a callback
//               a caller supplies - is the same defect one level down, and is reported by the same
//               name.
//   other       any other annotation is reported rather than accepted, because the walk cannot prove
//               it is a transaction client, and a wrong annotation here is silent the same way.
//
// What it skips, and counts, because a walk that silently ignores part of its population is the
// failure mode it is meant to catch:
//
//   batch       `$transaction([ ... ])` - the array form takes no callback, so there is no parameter.
//   reference   `$transaction(work)` - the callback is passed by name; its parameter is declared
//               wherever that function is, and this walk does not follow identifiers.
//   mention     the word appears without a call (a comment, a type annotation).
//   unread      the argument list could not be read. Counted as a problem rather than a skip: a site
//               the walk cannot read cannot be cleared by it.
//
// What it cannot see, written here rather than left to be discovered: it reads annotations, not
// types. A callback on a receiver that is itself `any` (`db.$transaction(async (tx) => ...)` where
// `db: any`) gets an `any` parameter without an annotation, and this walk counts it as contextual
// and passes it. The count of contextual sites is printed for exactly that reason: it is the size of
// the surface the annotation rule does not cover.
//
// Two more limits, both of which a reader could otherwise take 0 problems to mean more than it does.
// `PrismaClient` satisfies `Prisma.TransactionClient` - the transaction client is the same client
// minus four lifecycle members - so a helper typed this way can be handed the top-level client
// outside any transaction and typecheck clean. The annotation says "a client that cannot open its own
// transaction", not "you are inside one", and only a review of the call sites can say which.
// And the walk reads the name `tx`: the same defect under another name is invisible to it, which is
// not hypothetical - `apps/order-service/src/utils/coupon-usage-reconcile.ts` held
// `counterIsAbsent(prisma: any, couponId)` while this census reported no other `tx: any` sites in the
// tree, and 36 more sites across 13 files name the handle `prisma`. That copy is gone (row 3354: one
// read, in raw-cursor.ts), and the example stays because the blind spot is still there - the next
// untyped client that is not called `tx` is invisible to this walk the same way. Reading every parameter name instead is a different rule with a different false-positive
// rate, and it is a decision rather than a tidy.
//
//   node scripts/check-transaction-callback-annotations.js [--root DIR] [--deferrals FILE] [--json]
//
// Exit 0 clean, 1 on any finding, 2 when the walk reads no files or no call sites (a scan that read
// nothing is not a pass).

const fs = require("fs");
const path = require("path");

// The six deps fields this walk does not type yet live in
// scripts/transaction-callback-deferrals.json, so the list a reviewer checks is data rather than
// code and the walk can be pointed at a fixture's list. A file listed there must carry exactly
// `count` sites: one more is a new site and reds, one fewer means the deferral is stale and reds.
function loadDeferrals(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    process.stderr.write(`could not read the deferral list at ${file}: ${error.message}\n`);
    process.exit(2);
  }
  const map = new Map();
  for (const entry of parsed.deferred ?? []) map.set(entry.file, { count: entry.count, deps: entry.deps });
  return map;
}

const SKIP = new Set([
  "node_modules",
  "dist",
  "out-tsc",
  ".next",
  ".nx",
  "coverage",
  ".git",
  "build",
  ".turbo",
]);

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (
      /\.(ts|tsx|mts|cts)$/.test(entry.name) &&
      !/\.(spec|test)\./.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

// Blanks comments, string literals, template literals and regex literals, keeping every offset in
// place so structure can be read off the masked copy and text taken from the original. Without this
// an apostrophe in a comment ("the buyer's own units") opens a string that never closes, and the
// callback's closing paren is never found - which is how four files in the order service were
// dropped from the walk the first time it ran.
function maskSource(src) {
  const out = src.split("");
  const n = src.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k += 1) if (out[k] !== "\n") out[k] = " ";
  };
  const regexAllowedAfter = /[=(:,;[!&|?{};+\-*%<>~^]$/;
  let prevSignificant = "";
  let i = 0;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === c) {
          j += 1;
          break;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      prevSignificant = '"';
      continue;
    }
    if (c === "/" && (prevSignificant === "" || regexAllowedAfter.test(prevSignificant))) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = src[j];
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) {
          j += 1;
          break;
        } else if (d === "\n") break;
        j += 1;
      }
      blank(i, j);
      i = j;
      prevSignificant = '"';
      continue;
    }
    if (!/\s/.test(c)) prevSignificant = c;
    i += 1;
  }
  return out.join("");
}

// Index just past the ")" that closes the "(" at `open`.
function closeOf(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The text of the first argument, cut at the first comma that is not inside brackets or strings.
function firstArgument(args) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < args.length; i += 1) {
    const c = args[i];
    if (quote) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
    else if (c === "," && depth === 0) return args.slice(0, i);
  }
  return args;
}

// The parameter list of an arrow or function expression, or null when the argument is not one.
function parametersOf(text) {
  const t = text.trim();
  const fn = /^(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*\s*\(([^)]*)\)/.exec(t);
  if (fn) return fn[1];
  const arrow = /^(?:async\s+)?\(([^)]*)\)\s*(?::[^=]*)?=>/.exec(t);
  if (arrow) return arrow[1];
  const bare = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(t);
  if (bare) return bare[1];
  return null;
}

function firstParameter(parameters) {
  let depth = 0;
  for (let i = 0; i < parameters.length; i += 1) {
    const c = parameters[i];
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
    else if (c === "," && depth === 0) return parameters.slice(0, i).trim();
  }
  return parameters.trim();
}

function classifyParameter(parameter) {
  const name = (parameter.split(":")[0] || "").trim().replace(/^\.\.\./, "");
  const colon = parameter.indexOf(":");
  if (colon === -1) return { kind: "contextual", name };
  const annotation = parameter
    .slice(colon + 1)
    .replace(/=.*$/s, "")
    .trim();
  if (/^any$/.test(annotation)) return { kind: "any", name, annotation };
  if (/TransactionClient/.test(annotation)) return { kind: "typed", name, annotation };
  return { kind: "other", name, annotation };
}

function collectSites(root) {
  const files = [
    ...walk(path.join(root, "apps"), []),
    ...walk(path.join(root, "packages"), []),
  ];
  const sites = [];
  for (const file of files) {
    const original = fs.readFileSync(file, "utf8");
    const src = maskSource(original);
    const re = /\$transaction\b/g;
    let match;
    while ((match = re.exec(src))) {
      const line = src.slice(0, match.index).split("\n").length;
      const where = `${path.relative(root, file)}:${line}`;
      const after = /^\s*(?:<[^<>()]*>)?\s*\(/.exec(src.slice(match.index + match[0].length));
      if (!after) {
        sites.push({ where, kind: "mention", first: "" });
        continue;
      }
      const open = match.index + match[0].length + after[0].length - 1;
      const close = closeOf(src, open);
      if (close === -1) {
        sites.push({ where, kind: "unread", first: "" });
        continue;
      }
      const first = firstArgument(src.slice(open + 1, close)).trim();
      if (first.startsWith("[")) {
        sites.push({ where, kind: "batch", first });
        continue;
      }
      const parameters = parametersOf(first);
      const parameter = parameters === null ? "" : firstParameter(parameters);
      if (!parameter) {
        sites.push({ where, kind: "reference", first });
        continue;
      }
      sites.push({ where, kind: "callback", first, ...classifyParameter(parameter) });
    }

    // The second arm: any other `tx` annotated `any`. Read off the masked source, so a `tx: any`
    // quoted in a comment, a string, a template or a regex is not a site - and a callback already
    // reported above is not reported twice.
    const prismaRe = /\bprisma\s*:\s*any\b/g;
    let deferred;
    while ((deferred = prismaRe.exec(src))) {
      const line = src.slice(0, deferred.index).split("\n").length;
      sites.push({ where: `${path.relative(root, file)}:${line}`, kind: "deps", first: deferred[0] });
    }

    const fieldRe = /\btx\s*:\s*any\b/g;
    let field;
    while ((field = fieldRe.exec(src))) {
      const line = src.slice(0, field.index).split("\n").length;
      const where = `${path.relative(root, file)}:${line}`;
      if (sites.some((site) => site.where === where && site.kind === "any")) continue;
      sites.push({ where, kind: "field", first: field[0] });
    }
  }
  return sites;
}

function report(sites, deferred = DEFERRED, root = null) {
  const problems = [];
  for (const site of sites) {
    if (site.kind === "any") {
      problems.push({
        where: site.where,
        message: `the $transaction callback parameter \`${site.name}\` is annotated \`any\`, which opts every write in the callback out of checking; annotate it \`Prisma.TransactionClient\``,
      });
    } else if (site.kind === "field") {
      problems.push({
        where: site.where,
        message:
          "`tx` is annotated `any` here, so every write this handle makes is checked against nothing; annotate it `Prisma.TransactionClient`, or the narrowest type that is true of every call site if this helper is also called outside a transaction",
      });
    } else if (site.kind === "deps") {
      // Reported through the deferral check above, which reads the file rather than the site.
    } else if (site.kind === "unread") {
      problems.push({
        where: site.where,
        message:
          "the walk could not read the argument list of this $transaction call, so it cannot say whether the callback is typed; a site the walk cannot read is not a pass",
      });
    } else if (site.kind === "other") {
      problems.push({
        where: site.where,
        message: `the $transaction callback parameter \`${site.name}\` is annotated \`${site.annotation}\`, which this walk cannot prove is a transaction client; annotate it \`Prisma.TransactionClient\``,
      });
    }
  }
  const depsByFile = new Map();
  for (const site of sites.filter((s) => s.kind === "deps")) {
    const file = site.where.split(":")[0];
    depsByFile.set(file, (depsByFile.get(file) ?? 0) + 1);
  }
  const deferredFiles = [];
  for (const [file, seen] of depsByFile) {
    const entry = deferred.get(file);
    if (!entry) {
      for (const site of sites.filter((s) => s.kind === "deps" && s.where.startsWith(`${file}:`))) {
        problems.push({
          where: site.where,
          message:
            "`prisma` is annotated `any` here and is not one of the six deps fields deferred to the deps-object row; type it with the narrowest type true of every call site - `Prisma.TransactionClient` if any caller passes a transaction handle, `PrismaClient` if every caller passes the root client",
        });
      }
      continue;
    }
    if (seen !== entry.count) {
      problems.push({
        where: `${file}: ${seen} \`prisma: any\` site${seen === 1 ? "" : "s"}`,
        message: `this file is deferred for ${entry.count} (${entry.deps}), so a site was added or removed without the deferral being re-read`,
      });
      continue;
    }
    deferredFiles.push(`${entry.deps} (${file.split("/").pop()})`);
  }
  for (const file of deferred.keys()) {
    // A deferral is only stale in a tree that holds the file: a fixture root holds none of them,
    // and reporting six stale deferrals there would be the walk describing a tree it was not given.
    if (root !== null && !fs.existsSync(path.join(root, file))) continue;
    if (!depsByFile.has(file)) {
      problems.push({
        where: file,
        message: `deferred for ${deferred.get(file).deps}, but no \`prisma: any\` site is there any more: the deferral is stale`,
      });
    }
  }

  const count = (kind) => sites.filter((s) => s.kind === kind).length;
  return {
    files: null,
    sites: sites.length,
    typed: count("typed"),
    contextual: count("contextual"),
    fields: count("field"),
    deferred: count("deps"),
    deferredFiles,
    problems,
    skips: {
      batch: count("batch"),
      reference: count("reference"),
      mention: count("mention"),
      unread: count("unread"),
    },
  };
}

function main() {
  const argv = process.argv.slice(2);
  const rootFlag = argv.indexOf("--root");
  const root = rootFlag === -1 ? process.cwd() : path.resolve(argv[rootFlag + 1]);
  const json = argv.includes("--json");
  const deferralsFlag = argv.indexOf("--deferrals");
  const deferrals =
    deferralsFlag === -1
      ? loadDeferrals(path.join(__dirname, "transaction-callback-deferrals.json"))
      : loadDeferrals(path.resolve(argv[deferralsFlag + 1]));

  const sites = collectSites(root);
  const summary = report(sites, deferrals, root);

  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const problem of summary.problems) {
      process.stdout.write(`${problem.where}: ${problem.message}\n`);
    }
    process.stdout.write(
      [
        `${summary.sites} $transaction call sites: ${summary.typed} typed, ${summary.contextual} contextual (no annotation, typed by the overload).`,
        `${summary.fields} other \`tx: any\` site${summary.fields === 1 ? "" : "s"}.`,
        `${summary.deferred} \`prisma: any\` site${summary.deferred === 1 ? "" : "s"} deferred by name to the deps-object row: ${summary.deferredFiles.join(", ") || "none"}.`,
        `Skipped and counted: ${summary.skips.batch} array-batch form, ${summary.skips.reference} callback passed by reference, ${summary.skips.mention} not a call, ${summary.skips.unread} unreadable.`,
        `${summary.problems.length} problem${summary.problems.length === 1 ? "" : "s"}.`,
      ].join("\n") + "\n",
    );
  }

  if (summary.sites === 0) {
    process.stderr.write("the walk found no $transaction call sites: a scan that read nothing is not a pass\n");
    process.exit(2);
  }
  process.exit(summary.problems.length === 0 ? 0 : 1);
}

if (require.main === module) main();

module.exports = { collectSites, report };
