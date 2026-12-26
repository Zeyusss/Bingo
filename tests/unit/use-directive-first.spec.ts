// The guard's own cases. Each one builds a small tree and runs the check against it, so a red here
// is the same code path CI takes rather than a description of it.
//
// The pair that matters is the third and fourth case: a directive under a comment passes and a
// directive under an import does not. A guard that demanded the directive on line 1 literally would
// red half this tree, where a licence header sits above it; a guard that accepted any position would
// have passed the file the reviewer refused.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(__dirname, "../../scripts/check-use-directive-first.mjs");

const run = (files: Record<string, string>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "use-directive-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), body);
    }
    const stdout = execFileSync("node", [SCRIPT, "--root", root], { encoding: "utf8" });
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? "") };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const IMPORT_ABOVE = `import { useState } from "react";

'use client';

export const useThing = () => useState(0);
`;

const DIRECTIVE_FIRST = `'use client';

import { useState } from "react";

export const useThing = () => useState(0);
`;

const COMMENT_ABOVE = `// The hook a case drives directly, so the module is a client one.
/*
 * Two comment forms, because a reader who fixes one and not the other has not fixed it.
 */
'use client';

import { useState } from "react";

export const useThing = () => useState(0);
`;

const SERVER_ACTION = `import { save } from "./save";

export const saveThing = async (input: string) => {
  'use server';
  return save(input);
};
`;

const SERVER_DIRECTIVE_AFTER_CONST = `const TIMEOUT_MS = 30_000;

'use server';

export const load = async () => TIMEOUT_MS;
`;

const BOTH_DIRECTIVES = `'use client';

import { save } from "./save";

export const saveThing = async (input: string) => {
  'use server';
  return save(input);
};
`;

const ACTION_IMPORT_ABOVE_ITS_MARKER = `import { save } from "./save";

export const saveThing = async (input: string) => {
  const helper = await import("./helper");
  'use server';
  return save(helper);
};
`;

describe("use-directive-first guard", () => {
  it("fails a module that puts an import above the directive", () => {
    const { code, stdout } = run({ "apps/user-ui/src/hooks/useThing.ts": IMPORT_ABOVE });
    expect(code).toBe(1);
    expect(stdout).toContain("D1");
    expect(stdout).toContain("apps/user-ui/src/hooks/useThing.ts:3");
    expect(stdout).toContain("an import at line 1");
    expect(stdout).toContain("1 finding(s)");
  });

  it("passes the same module once the directive is the first statement", () => {
    const { code, stdout } = run({ "apps/user-ui/src/hooks/useThing.ts": DIRECTIVE_FIRST });
    expect(code).toBe(0);
    expect(stdout).toContain("0 finding(s)");
  });

  it("passes a directive under a comment, because a comment is not a statement", () => {
    const { code, stdout } = run({ "apps/user-ui/src/hooks/useThing.ts": COMMENT_ABOVE });
    expect(code).toBe(0);
    expect(stdout).toContain("1 module(s) carry a module directive");
  });

  it("fails a use server directive that a declaration displaced, and names what displaced it", () => {
    const { code, stdout } = run({ "apps/order-service/src/load.ts": SERVER_DIRECTIVE_AFTER_CONST });
    expect(code).toBe(1);
    expect(stdout).toContain("'use server' is not the module's first statement");
    expect(stdout).toContain("a variable declaration at line 1");
  });

  it("leaves a server action marker inside a function body alone", () => {
    const { code, stdout } = run({
      "apps/order-service/src/saveThing.ts": SERVER_ACTION,
      "apps/order-service/src/other.ts": DIRECTIVE_FIRST,
    });
    expect(code).toBe(0);
    expect(stdout).toContain("0 finding(s)");
  });

  it("refuses a run that found no directive at all, rather than reporting a clean one", () => {
    const { code, stdout } = run({ "apps/order-service/src/plain.ts": "export const x = 1;\n" });
    expect(code).toBe(2);
    expect(stdout).toContain("measured nothing");
  });

  it("refuses a run that read no file", () => {
    const { code, stdout } = run({ "README.md": "nothing to read here\n" });
    expect(code).toBe(2);
    expect(stdout).toContain("measured nothing");
  });
  it("leaves a module alone when it carries a module directive and a function-body one", () => {
    // The shape the guard has to tell apart inside one file, and the one nothing watched: a client
    // module whose action marks itself with 'use server' in the function body. The rule is about the
    // module's first statement, so the second directive is out of scope and must not be a finding.
    const { code, stdout } = run({ "apps/user-ui/src/hooks/saveThing.ts": BOTH_DIRECTIVES });
    expect(code).toBe(0);
    expect(stdout).toContain("1 module(s) carry a module directive");
    expect(stdout).toContain("0 finding(s)");
  });

  it("leaves a function-body directive alone when an import inside that function precedes it", () => {
    // The mirror: a dynamic import above a function-body 'use server' is not a statement that
    // displaced a module directive, because a function body carries none of the module's statements.
    // A reader that walked into function bodies would red this file, and the module carries no
    // module-level directive at all, so the second file is what keeps the run honest rather than
    // reporting that it measured nothing.
    const { code, stdout } = run({
      "apps/order-service/src/saveThing.ts": ACTION_IMPORT_ABOVE_ITS_MARKER,
      "apps/order-service/src/other.ts": DIRECTIVE_FIRST,
    });
    expect(code).toBe(0);
    expect(stdout).toContain("0 finding(s)");
  });

});
