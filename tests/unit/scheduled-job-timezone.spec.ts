// Row 403: the one daily job with a wall-clock hour had no timezone. node-cron
// reads the expression in the process timezone, which is the container's, which
// nothing in this repo pins - so "3am" was whatever the base image happened to
// be set to, and a base-image change would move the abandoned-order cleanup and
// the digest it triggers without anything saying so.
//
// The cart jobs pass `{ timezone: "UTC" }` explicitly. The rule this enforces is
// the one those four establish: a job scheduled at a fixed hour names its clock.
// Minute-level jobs (`*/15`, `17 * * * *`) do not care and are not asked to.
import fs from "fs";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const APPS = path.join(ROOT, "apps");

const jobFiles = (): string[] => {
  const files: string[] = [];
  for (const app of fs.readdirSync(APPS)) {
    const dir = path.join(APPS, app, "src", "jobs");
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".ts")) files.push(path.join(dir, name));
    }
  }
  return files;
};

// The arguments of the call whose "(" is at openIndex, split at the top level so
// a handler such as trackedRun('id', fn) stays one argument.
const splitArgs = (text: string, openIndex: number): string[] => {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        args.push(current);
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  return args;
};

type Call = { file: string; line: number; args: string[] };

const calls = (): Call[] => {
  const found: Call[] = [];
  for (const file of jobFiles()) {
    const text = fs.readFileSync(file, "utf8");
    const re = /scheduleJob\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      found.push({
        file: path.relative(ROOT, file),
        line: text.slice(0, match.index).split("\n").length,
        args: splitArgs(text, text.indexOf("(", match.index)),
      });
    }
  }
  return found;
};

const expression = (call: Call): string | null => {
  const raw = (call.args[1] ?? "").trim();
  const quoted = raw.match(/^['"](.+?)['"]$/);
  return quoted ? quoted[1].trim() : null;
};

const namesAClock = (call: Call): boolean =>
  (call.args[3] ?? "").match(/timezone\s*:/) !== null;

const fixedHour = (cron: string): boolean => {
  const fields = cron.split(/\s+/);
  if (fields.length < 5) return false;
  const hour = fields[1];
  return /^\d+(\/\d+)?$/.test(hour) || /^\d+-\d+/.test(hour);
};

it("reads the job files, so a rename cannot silently empty this check", () => {
  const found = calls();
  expect(found.length).toBeGreaterThan(10);
});

it("every job scheduled at a fixed hour names its clock", () => {
  const offenders = calls()
    .filter((call) => {
      const cron = expression(call);
      return cron !== null && fixedHour(cron) && !namesAClock(call);
    })
    .map((call) => `${call.file}:${call.line} ${expression(call)}`);

  expect(offenders).toEqual([]);
});

it("the abandoned-order cleanup runs on UTC, not on the container's clock", () => {
  const call = calls().find((c) => (c.args[0] ?? "").includes("order-cleanup-abandoned"));
  expect(call).toBeDefined();
  expect(expression(call as Call)).toBe("0 3 * * *");
  expect((call as Call).args[3]).toContain('timezone: "UTC"'.replace(/"/g, "'"));
});
