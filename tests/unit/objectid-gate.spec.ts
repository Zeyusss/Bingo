// The ObjectId gate's runner: what it refuses, what it records, and the code it leaves behind.
//
// The guard itself is proven elsewhere - tests/integration/check-objectid-columns.spec.ts spawns it
// against a real database and shows it red a malformed reference column by name, and the guard's own
// fail-closed was measured at 028e6945 (no DATABASE_URL, an empty one, an unreachable host: exit 2
// each). What is new here is the layer around it, and every case below runs without a database
// because the runner never opens one: it refuses before it gets that far, or it runs a stub in the
// guard's place. That seam is the point - a runner case that needed mongo could not be run where the
// gate's refusal matters most.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCRIPT = path.join(__dirname, "../../scripts/objectid-gate.mjs");
const URL_VARIABLE = "OBJECTID_GATE_DATABASE_URL";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "objectid-gate-"));

/** A stand-in for the guard, so the runner's pass-through is measured without a database. */
const stub = (dir: string, code: number, line = "orders.userId: 51 rows, and 10 of them are not objectIds.") => {
  const file = path.join(dir, `stub-${code}.mjs`);
  fs.writeFileSync(file, `console.error(${JSON.stringify(line)});\nprocess.exit(${code});\n`);
  return file;
};

const run = (options: { url?: string | null; out: string; args?: string[]; env?: Record<string, string> }) => {
  // `ProcessEnv`, not a plain record. Next's global augmentation declares `NODE_ENV` required on
  // `ProcessEnv`, and that augmentation is in the specs program whenever any spec imports a module
  // that imports bare `next` - so a `Record<string, string>` stops matching `execFileSync`'s `env`
  // option and the call is a TS2769. It only appears in the whole program, which is why this file
  // type-checks clean on its own and still reds the specs gate.
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.url === null || options.url === undefined) delete env[URL_VARIABLE];
  else env[URL_VARIABLE] = options.url;
  for (const [key, value] of Object.entries(options.env ?? {})) env[key] = value;
  try {
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT, "--out", options.out, ...(options.args ?? [])],
      { encoding: "utf8", env, cwd: path.resolve(__dirname, "../..") },
    );
    return { code: 0, stdout, stderr: "" };
  } catch (error: any) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
};

const artifacts = (out: string) =>
  fs.existsSync(out)
    ? fs
        .readdirSync(out)
        .filter((name) => name.endsWith(".json"))
        .map((name) => JSON.parse(fs.readFileSync(path.join(out, name), "utf8")))
    : [];

describe("the ObjectId gate runner", () => {
  it("refuses without a database URL, names the variable, and records the refusal", () => {
    // The failure this layer exists for: the guard already exits 2 here, and what it printed was
    // Prisma's `Invalid prisma.$runCommandRaw()` - true, and no help to the person who has to set the
    // variable. A refusal nobody wrote down is the same green-that-cannot-fail one layer out.
    const out = tmp();
    const { code, stderr } = run({ url: null, out });

    expect(code).toBe(2);
    expect(stderr).toContain(URL_VARIABLE);
    expect(stderr).toContain("was not run");
    const [recorded] = artifacts(out);
    expect(recorded).toBeTruthy();
    expect(recorded.exitCode).toBe(2);
    expect(recorded.outcome).toBe("refused_no_database");
    expect(recorded.refused).toBe(true);
    // The record says which commit and which variable, so a person reading it later can tell which
    // run this was without the log beside it.
    expect(recorded.urlVariable).toBe(URL_VARIABLE);
    expect(typeof recorded.ranAt).toBe("string");
  });

  it("leaves the guard's exit code as its own, and records the output it printed", () => {
    const dir = tmp();
    const out = tmp();
    const { code, stderr } = run({
      url: "mongodb://reader:secret@replica.example:27017/bingo",
      out,
      args: ["--label", "staging", "--check-script", stub(dir, 1)],
    });

    expect(code).toBe(1);
    expect(stderr).toContain("orders.userId: 51 rows");
    const [recorded] = artifacts(out);
    expect(recorded.exitCode).toBe(1);
    expect(recorded.outcome).toBe("findings");
    expect(recorded.label).toBe("staging");
    expect(recorded.database).toBe("replica.example:27017");
    expect(recorded.databaseName).toBe("bingo");
    const log = fs.readFileSync(path.join(path.resolve(__dirname, "../.."), recorded.log), "utf8");
    expect(log).toContain("orders.userId: 51 rows");
  });

  it("records no credential in the artifact", () => {
    // The artifact is copied out of the run and read by people who should not have the reader's
    // password. Host and database name say which database answered; the user and the password do not.
    const dir = tmp();
    const out = tmp();
    run({
      url: "mongodb://reader:secret@replica.example:27017/bingo?replicaSet=rs0",
      out,
      args: ["--check-script", stub(dir, 1)],
    });

    const raw = fs.readFileSync(path.join(out, fs.readdirSync(out).find((name) => name.endsWith(".json")) as string), "utf8");
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("reader");
    expect(raw).toContain("replica.example:27017");
  });

  it("keeps 2 as undecided, and says so rather than calling it a finding", () => {
    const dir = tmp();
    const out = tmp();
    const { code } = run({
      url: "mongodb://reader@replica.example:27017/bingo",
      out,
      args: ["--check-script", stub(dir, 2, "This database holds residue the baseline does not account for.")],
    });

    expect(code).toBe(2);
    const [recorded] = artifacts(out);
    expect(recorded.outcome).toBe("undecided");
  });

  it("records why the run was made, so the artifact answers it without the dispatch log", () => {
    // The workflow collects a reason from whoever dispatches it. A field the record drops is a field
    // that exists only in a run log nobody keeps.
    const out = tmp();
    const clean = stub(tmp(), 0, "orders.userId: 0 rows to repair.");
    const { code } = run({
      url: "mongodb://reader@replica.example:27017/bingo",
      out,
      args: ["--label", "staging", "--reason", "post-restore check of the replica", "--check-script", clean],
    });

    expect(code).toBe(0);
    const [recorded] = artifacts(out);
    expect(recorded.label).toBe("staging");
    expect(recorded.reason).toBe("post-restore check of the replica");
  });

  it("answers 2 for a guard killed by a signal, which has no exit code at all", async () => {
    // `spawnSync` reports a killed child as `status: null` and `signal: "SIGKILL"`. Anything that
    // compared loosely would read that as success, and a guard that died before printing has not
    // measured anything: the run has no answer, which is what 2 means here.
    const dir = tmp();
    const out = tmp();
    const killed = path.join(dir, "killed.mjs");
    fs.writeFileSync(killed, `process.kill(process.pid, "SIGKILL");\n`);

    const { code } = run({
      url: "mongodb://reader@replica.example:27017/bingo",
      out,
      args: ["--check-script", killed],
    });

    expect(code).toBe(2);
    const [recorded] = artifacts(out);
    expect(recorded.exitCode).toBe(2);
    expect(recorded.outcome).toBe("undecided");
    expect(recorded.signal).toBe("SIGKILL");
  });

  it("exits 2 when it cannot write its record, because a run nobody can read is not an answer", () => {
    const dir = tmp();
    const blocked = path.join(dir, "not-a-directory");
    fs.writeFileSync(blocked, "a file where the artifact directory should be");

    const { code, stderr } = run({
      url: "mongodb://reader@replica.example:27017/bingo",
      out: path.join(blocked, "artifacts"),
      args: ["--check-script", stub(dir, 0, "every column holds objectIds")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("could not write its record");
    expect(stderr).toContain("exit 2");
  });
});

describe("what the artifact may say about the database", () => {
  const describe = (url: string) => {
    const program = `import { describeDatabase } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
      console.log(JSON.stringify(describeDatabase(process.argv[1])));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", program, url], { encoding: "utf8" });
    return JSON.parse(out);
  };

  it("keeps the host and the database, and drops the credentials", () => {
    expect(describe("mongodb://reader:secret@replica.example:27017/bingo?replicaSet=rs0")).toEqual({
      host: "replica.example:27017",
      database: "bingo",
      readable: true,
    });
  });

  it("answers unreadable rather than guessing at a string it does not recognise", () => {
    expect(describe("not a connection string")).toEqual({ host: null, database: null, readable: false });
    expect(describe("")).toEqual({ host: null, database: null, readable: false });
  });
});
