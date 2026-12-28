// The run of check-objectid-columns.mjs that leaves a record, against a database where the shape it
// looks for can actually exist.
//
// The guard is correct and it fails closed on its own: measured at 028e6945, no DATABASE_URL, an
// empty one and an unreachable host each exit 2, and `tests/integration/check-objectid-columns.spec.ts`
// seeds a plain string into an ObjectId column and proves the guard reds and names it. What was
// missing is not correctness and not fail-closed - it is that the only thing that ever ran the guard
// was a line in DEPLOY.md that nothing enforced, so a run against a real database left nothing behind
// and no one could tell a deploy that ran it from one that did not.
//
// So this runner does three things the guard does not, and nothing to the guard itself:
//
//   it names the variable. A gate with no database URL answered with Prisma's `Invalid
//   prisma.$runCommandRaw()` line, which is true and tells a person nothing about what to set. This
//   refuses first, in a sentence naming OBJECTID_GATE_DATABASE_URL, and still records the refusal -
//   an unrecorded refusal is the same green-that-cannot-fail one layer out.
//
//   it records the run. Every run writes a `.log` with the guard's own output and a `.json` with the
//   exit code, the commit, the database's host and database name (never the credentials), the time and
//   the log's path. The pair is the artifact, and the exit code in the JSON is the one the process
//   ends on, so a person reading the artifact sees what the gate answered rather than inferring it.
//
//   it exits 2 when it cannot record. A run whose record could not be written has produced nothing
//   anyone can read afterwards, and answering 0 or 1 there would claim an answer this run cannot
//   leave behind.
//
//   OBJECTID_GATE_DATABASE_URL='mongodb://reader@replica:27017/bingo' \
//     node scripts/objectid-gate.mjs [--out artifacts] [--label staging] [--reason "why"] [--check-script <path>]
//
// Exit codes are the guard's: 0 clean, 1 findings, 2 an unrecorded unaddressable row or an unreadable
// baseline - plus 2 for a refusal this runner makes itself (no URL, a record it could not write).
// Read-only by construction: the guard only reads, and this process never opens the database at all.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DEFAULT_CHECK = path.join(HERE, "check-objectid-columns.mjs");
const URL_VARIABLE = "OBJECTID_GATE_DATABASE_URL";

const argOf = (args, flag, fallback = null) => {
  const at = args.indexOf(flag);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

/**
 * What a person may read about the database, which is not the whole connection string.
 *
 * A host and a database name say which database this run answered about; the user and password in
 * the same string are credentials, and an artifact is copied out of the run and read by people who
 * should not have them. Anything this cannot parse is named as unreadable rather than echoed - a
 * string this does not recognise is not one to guess at.
 */
export const describeDatabase = (url) => {
  if (typeof url !== "string" || url.trim() === "") return { host: null, database: null, readable: false };
  try {
    const parsed = new URL(url);
    const database = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/^\//, "") : null;
    return { host: parsed.host || null, database, readable: Boolean(parsed.host) };
  } catch {
    return { host: null, database: null, readable: false };
  }
};

const commitOf = () => {
  const answer = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const sha = String(answer.stdout ?? "").trim();
  return answer.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
};

/** The stamp is UTC and sortable, so two runs of one day are two files a person can order. */
const stampOf = (now) => now.toISOString().replace(/[:.]/g, "-");

/**
 * Write the pair, and say whether it landed. The caller turns a false into exit 2: a record nobody
 * can read is not a run.
 */
const record = ({ outDir, stamp, log, summary }) => {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const base = path.join(outDir, `objectid-gate-${stamp}`);
    fs.writeFileSync(`${base}.log`, log.endsWith("\n") || log === "" ? log : `${log}\n`);
    fs.writeFileSync(`${base}.json`, `${JSON.stringify({ ...summary, log: path.relative(ROOT, `${base}.log`) }, null, 2)}\n`);
    return { recorded: true, base };
  } catch (error) {
    console.error(
      `The ObjectId gate could not write its record in ${outDir}: ${String(error?.message ?? error).split("\n")[0]}. A run nobody can read afterwards is not an answer, so this is exit 2.`,
    );
    return { recorded: false, base: null };
  }
};

const main = () => {
  const args = process.argv.slice(2);
  const outDir = path.resolve(ROOT, argOf(args, "--out", "artifacts"));
  const label = argOf(args, "--label", null);
  // Why a person ran this against that database. A gate against production is a decision, and the
  // record is where the next reader finds it - an input a dispatcher fills in that nothing carries
  // would be a field that goes nowhere.
  const reason = argOf(args, "--reason", null);
  const checkScript = path.resolve(ROOT, argOf(args, "--check-script", DEFAULT_CHECK));
  const now = new Date();
  const stamp = stampOf(now);
  const database = describeDatabase(process.env[URL_VARIABLE]);
  const summary = {
    ranAt: now.toISOString(),
    commit: commitOf(),
    label,
    reason,
    database: database.host,
    databaseName: database.database,
    urlVariable: URL_VARIABLE,
    checkScript: path.relative(ROOT, checkScript),
  };

  // The refusal this runner exists to make: a gate that cannot say which database it answered about
  // has not answered, and Prisma's message does not name the variable to set.
  if (!database.readable) {
    const refusal =
      typeof process.env[URL_VARIABLE] === "string" && process.env[URL_VARIABLE].trim() !== ""
        ? `${URL_VARIABLE} is set but is not a connection string this runner can read, so the gate was not run.`
        : `${URL_VARIABLE} is not set, so the gate was not run. Set it to a read-only connection string for staging or a read replica of production.`;
    console.error(refusal);
    const log = `${refusal}\n`;
    // 2 whether or not the refusal was written down: the gate was not run either way, and a record
    // that failed to land is the same answer about the database - nobody knows.
    record({
      outDir,
      stamp,
      log,
      summary: { ...summary, exitCode: 2, outcome: "refused_no_database", refusal, refused: true },
    });
    return 2;
  }

  const run = spawnSync(process.execPath, [checkScript], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: process.env[URL_VARIABLE] },
  });
  // A process killed by a signal has no exit code, and `status === null` would otherwise be read as
  // success by anything comparing loosely: that is a run with no answer, so it is 2.
  const exitCode = typeof run.status === "number" ? run.status : 2;
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");

  const outcome =
    exitCode === 0 ? "clean" : exitCode === 1 ? "findings" : exitCode === 2 ? "undecided" : "unknown_exit_code";
  const { recorded, base } = record({
    outDir,
    stamp,
    log,
    summary: { ...summary, exitCode, outcome, signal: run.signal ?? null },
  });
  if (!recorded) return 2;
  console.log(
    `ObjectId gate: ${outcome} (exit ${exitCode}) against ${database.host}/${database.database ?? "(no database named)"}; recorded in ${path.relative(ROOT, `${base}.json`)}.`,
  );
  return exitCode;
};

// Imported rather than run when a spec asks for describeDatabase: this file ends a process, and a
// module that ends the importing one cannot be tested.
const invokedDirectly = () => {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === path.resolve(fileURLToPath(import.meta.url));
};

if (invokedDirectly()) process.exit(main());
