// The surface check fails on a new sentence, on a moved count, and when it reads nothing.
//
// Three ways a guard like this goes quiet: a sentence nobody declared, an allowlist entry whose
// count drifted so the exception now covers a different sentence, and a walk that found no files
// and reported success. Each is driven here against a fixture tree rather than asserted about the
// real one, because the real one is the thing being guarded.
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SCRIPT = join(__dirname, "../../scripts/check-money-refusal-surface.js");

const tree = (files: Record<string, string>, allowlist?: unknown) => {
  const root = mkdtempSync(join(tmpdir(), "money-surface-"));
  mkdirSync(join(root, "apps/order-service/src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    const full = join(root, "apps/order-service/src", name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  if (allowlist) {
    writeFileSync(join(root, "scripts/money-refusal-surface-allowlist.json"), JSON.stringify(allowlist));
  }
  return root;
};

const run = (root: string) => {
  try {
    execFileSync("node", [SCRIPT, "--root", root], { stdio: "pipe" });
    return { code: 0, out: "" };
  } catch (error: any) {
    return { code: error.status, out: String(error.stderr ?? "") };
  }
};

const HANDLER = (sentence: string) => `
export const requestWithdrawal = async (req: any, res: any) => {
  return sendApiError(res, 409, "${sentence}");
};
`;

describe("the money-refusal surface check", () => {
  it("fails on a sentence nobody declared", () => {
    const root = tree({ "handler.ts": HANDLER("Nothing was changed.") });
    const { code, out } = run(root);
    expect(code).toBe(1);
    expect(out).toContain("undeclared");
  });

  it("passes when the same sentence is declared with a reason", () => {
    const root = tree({ "handler.ts": HANDLER("Nothing was changed.") }, {
      entries: {
        "apps/order-service/src/handler.ts::requestWithdrawal::phrase": { count: 1, reason: "admin" },
      },
    });
    expect(run(root).code).toBe(0);
  });

  it("fails when a declared entry no longer covers the same number of sentences", () => {
    const root = tree({ "handler.ts": HANDLER("Nothing was changed. Nothing was changed.") }, {
      entries: {
        "apps/order-service/src/handler.ts::requestWithdrawal::phrase": { count: 1, reason: "admin" },
      },
    });
    const { code, out } = run(root);
    expect(code).toBe(1);
    expect(out).toContain("count moved");
  });

  it("fails when it reads nothing at all", () => {
    const root = mkdtempSync(join(tmpdir(), "money-surface-empty-"));
    mkdirSync(join(root, "apps/order-service/src"), { recursive: true });
    const { code } = run(root);
    expect(code).toBe(2);
  });
});
