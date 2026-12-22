// The decision that lets a spec-only pull request skip the browser checks, and - the part that
// matters more - the cases where it must not. tests/ui selects by DOM, so a component change is
// exactly what those checks exist to catch; every case below that names a production file is the
// proof that the filter cannot swallow one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(__dirname, "../../scripts/ui-flows-scope.mjs");

const decide = (files: string[], event = "pull_request") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-flows-scope-"));
  try {
    const listFile = path.join(dir, "files.txt");
    fs.writeFileSync(listFile, files.join("\n"));
    const stdout = execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", event], { encoding: "utf8" });
    return { needed: !stdout.includes("ui-flows scope: skip"), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("whether the browser checks run", () => {
  it("runs them for a component change, because a page's DOM is what they read", () => {
    const { needed, stdout } = decide(["apps/user-ui/src/components/button.tsx"]);
    expect(needed).toBe(true);
    expect(stdout).toContain("button.tsx is not a jest test");
  });

  it("runs them for a component and its spec, which is the cut the saving was asked about", () => {
    expect(decide(["apps/user-ui/src/components/button.tsx", "apps/user-ui/src/components/button.spec.tsx"]).needed).toBe(true);
  });

  it("skips them when every changed file is a jest spec under apps/ or packages/", () => {
    const { needed, stdout } = decide([
      "apps/user-ui/src/components/button.spec.tsx",
      "packages/ui/src/card.test.ts",
      "apps/seller-ui/src/__tests__/helpers.ts",
    ]);
    expect(needed).toBe(false);
    expect(stdout).toContain("every changed file is a jest test");
  });

  it("runs them for a production file renamed to a spec name, which a plain diff reports as a spec", () => {
    // The hole this case exists for: `git diff --name-only` reports a pure rename as its NEW path
    // alone, so a page renamed to `page.spec.tsx` is the whole changed-file list and the PR decides
    // skip - the checks never run on a real UI change. The script asks for `--no-renames`, so the
    // old path arrives as a deletion beside the new one and the old path is not a spec.
    //
    // Driven against a real repository rather than a file list, because the defect is in what git
    // reports, not in the predicate: a list handed to the script would already be the answer.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ui-flows-rename-"));
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const commit = (message: string) =>
      git(["-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "-qm", message]);
    try {
      const page = path.join(repo, "apps/user-ui/src/app/(routes)/about-us/page.tsx");
      fs.mkdirSync(path.dirname(page), { recursive: true });
      fs.writeFileSync(page, "export default function Page() { return null; }\n");
      git(["init", "-q"]);
      git(["add", "-A"]);
      commit("a page");
      git([
        "mv",
        "apps/user-ui/src/app/(routes)/about-us/page.tsx",
        "apps/user-ui/src/app/(routes)/about-us/page.spec.tsx",
      ]);
      commit("renamed to a spec name");
      // The rename is a rename to git, which is what makes the plain read wrong.
      expect(git(["diff", "--name-only", "HEAD~1...HEAD"]).trim()).toBe(
        "apps/user-ui/src/app/(routes)/about-us/page.spec.tsx",
      );
      const stdout = execFileSync(process.execPath, [SCRIPT, "--base", "HEAD~1", "--event", "pull_request"], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(stdout).toContain("ui-flows scope: run");
      expect(stdout).toContain("page.tsx is not a jest test");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs them for a change to the browser checks themselves", () => {
    expect(decide(["tests/ui/click-flows.mjs"]).needed).toBe(true);
    expect(decide(["tests/ui/click-flows.mjs", "apps/user-ui/src/x.spec.tsx"]).needed).toBe(true);
  });

  it("runs them for a dependency, config or workflow change", () => {
    for (const file of ["package.json", "prisma/schema.prisma", ".github/workflows/ui-e2e.yml", "tsconfig.base.json"]) {
      expect(decide([file]).needed).toBe(true);
    }
  });

  it("runs them for a spec outside apps/ and packages/, rather than guessing that it is unrelated", () => {
    expect(decide(["tests/unit/button.spec.ts"]).needed).toBe(true);
  });

  it("runs them on a push to master, where the run is the record that the sha passed", () => {
    expect(decide(["apps/user-ui/src/components/button.spec.tsx"], "push").needed).toBe(true);
  });

  it("runs them when the diff is empty, because an unread diff is not evidence", () => {
    expect(decide([]).needed).toBe(true);
  });

  it("writes needed=true when the diff cannot be read, rather than only saying so in prose", () => {
    // The path that matters: a base that does not resolve. The workflow gates the browser job on the
    // output, and an empty output is not `false`, so today the job runs by accident. This case holds
    // the file to saying it in the output the workflow reads - the same omission the exit code has,
    // since the documented exit 1 on this path was never produced.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-flows-scope-"));
    try {
      const outputFile = path.join(dir, "output.txt");
      const stdout = execFileSync(
        process.execPath,
        [SCRIPT, "--base", "no-such-ref-for-this-case", "--event", "pull_request", "--github-output", outputFile],
        { encoding: "utf8" },
      );
      expect(stdout).toContain("could not be read");
      expect(fs.readFileSync(outputFile, "utf8")).toBe("needed=true\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
