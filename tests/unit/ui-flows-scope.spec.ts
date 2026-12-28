// The decision that lets a spec-only pull request skip the browser checks, and - the part that
// matters more - the cases where it must not. tests/ui selects by DOM, so a component change is
// exactly what those checks exist to catch; every case below that names a production file is the
// proof that the filter cannot swallow one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(__dirname, "../../scripts/ui-flows-scope.mjs");
const WORKFLOW = path.join(__dirname, "../../.github/workflows/ui-e2e.yml");

// What a `pull_request:` trigger may carry, read as a trigger rather than as text. A trigger with no
// content is the only shape that cannot filter: every key GitHub accepts there - `paths`,
// `paths-ignore`, `types`, `branches` - decides whether the run exists at all, which is the defect.
// Written by hand because no YAML parser is a declared dependency of this repository and the two
// workflow readers here (`scripts/master-flows-alert.js`, this file) already read them as text; the
// reader is held to the cases below rather than to its own confidence, and it has now been broken
// twice by shapes those cases did not name - a sibling key, then an indentation.
const triggerProblem = (workflow: string) => {
  const lines = workflow.split("\n");
  const at = lines.findIndex((line) => /^ {2}pull_request:/.test(line));
  if (at < 0) return "the workflow has no pull_request trigger";
  const inline = lines[at].slice("  pull_request:".length).trim();
  // A trigger written in one line is a trigger with keys on it, whatever they are.
  if (inline !== "") return `the trigger carries keys inline: ${inline}`;
  // No depth is hard-coded here, because the depth is not what decides. A sibling key under `on:`
  // (`push:`, `workflow_dispatch:`) sits at two spaces or less and ends the block; everything deeper
  // than that is the trigger's content, at whatever indentation it was written. Recording a value
  // line as if it were a key costs nothing and fails closed: the question is only whether the
  // trigger has content at all, and an empty trigger has none.
  const content: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.length - line.trimStart().length <= 2) break;
    content.push(trimmed.split(":")[0]);
  }
  return content.length === 0 ? null : `the trigger carries ${content.join(", ")}`;
};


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

  it("skips them for a unit spec, which is the same argument as an app spec: the bundle does not contain it", () => {
    // This case used to assert the opposite - a spec outside apps/ and packages/ ran the checks - and
    // it was free to be conservative then, because a pull request that touched only such a spec
    // created no run at all: the workflow was filtered on paths. With that filter gone (see the
    // workflow case below) the conservative answer stops being free: every unit-spec-only pull
    // request would pay eleven to thirteen minutes of stack startup. The reason a spec cannot reach
    // the browser is that it is not in the bundle, and tests/unit is as far outside the bundle as
    // apps/user-ui/src is.
    expect(decide(["tests/unit/button.spec.ts"]).needed).toBe(false);
    expect(decide(["tests/unit/button.spec.ts", "packages/utils/src/money.spec.ts"]).needed).toBe(false);
  });

  it("skips them for documentation, which no bundle imports", () => {
    const { needed, stdout } = decide(["docs/commit-identity.md", "README.md"]);
    expect(needed).toBe(false);
    expect(stdout).toContain("documentation");
    // A doc beside a unit spec is still documentation and a spec.
    expect(decide(["docs/commit-identity.md", "tests/unit/button.spec.ts"]).needed).toBe(false);
  });

  it("runs them for an mdx file, because mdx is a page and markdown is not", () => {
    expect(decide(["apps/user-ui/src/app/about.mdx"]).needed).toBe(true);
  });

  it("runs them for a doc beside one production file", () => {
    expect(decide(["docs/commit-identity.md", "apps/user-ui/src/app/about-us/page.tsx"]).needed).toBe(true);
  });

  it("runs them for a spec under tests/ui, because that is the check itself", () => {
    expect(decide(["tests/ui/button.spec.ts"]).needed).toBe(true);
    expect(decide(["tests/e2e/flows.mjs"]).needed).toBe(true);
  });

  it("no longer filters the workflow, so the check cannot be absent", () => {
    // The defect this cut exists for: a filter on `pull_request` means a pull request that touches
    // nothing in it creates no run, so `ui-flows` does not appear as skipped - it does not appear at
    // all, and an absent check reads as a passing one on the PR page. The decision belongs inside the
    // run, where a skip is visible and says why.
    const workflow = fs.readFileSync(WORKFLOW, "utf8");
    expect(triggerProblem(workflow)).toBeNull();
  });

  it("catches the filter by its effect rather than by one spelling of it", () => {
    // The first version of the case above asserted `not.toMatch(/^\s+paths:/m)`, and the reviewer
    // mutated the workflow to `paths-ignore: ["**/*.md"]`: the trigger filtered pull requests again,
    // a docs-only pull request created no run again, and that assertion stayed green - it binds one
    // key of an object with siblings that produce exactly the absence it was meant to forbid, and
    // `types:` defeats it the same way. The old assertion is kept here, beside the new one, so the
    // hole lives in a case rather than in a comment about one.
    //
    // The second version read keys at exactly four spaces and was broken the same way by indentation:
    // `paths:` at three, five, six or eight spaces is legal YAML, one keystroke from the file's own
    // style, honoured by GitHub as a filter - and the reader recorded no key and did not break, so it
    // returned null and this case stayed green. That is why every indentation is a case below: a
    // reader held to the shapes someone thought of is only held to those shapes.
    const workflow = fs.readFileSync(WORKFLOW, "utf8");
    const trigger = "  pull_request:\n";
    const mutations: Array<[string, string]> = [
      ["paths-ignore", '  pull_request:\n    paths-ignore:\n      - "**/*.md"\n'],
      ["paths", '  pull_request:\n    paths:\n      - "apps/**"\n'],
      ["types", "  pull_request:\n    types:\n      - opened\n"],
      ["paths", '  pull_request: { paths: ["**/*.md"] }\n'],
      ...([3, 4, 5, 6, 8] as const).map((indent): [string, string] => {
        const pad = " ".repeat(indent);
        return ["paths", `  pull_request:\n${pad}paths:\n${pad}  - "**/*.md"\n`];
      }),
    ];
    for (const [name, replacement] of mutations) {
      const mutated = workflow.replace(trigger, replacement);
      expect(mutated).not.toBe(workflow);
      // The new guard, which reads the trigger rather than one key of it.
      expect(triggerProblem(mutated)).toContain(name);
    }
    // The hole, spelled out: on the two mutations the old regex was blind to, it stays green.
    for (const replacement of [mutations[0][1], mutations[2][1]]) {
      expect(workflow.replace(trigger, replacement)).not.toMatch(/^\s+paths:/m);
    }
  });

  it("keeps the browser job running when the scope job failed, was cancelled, or said nothing", () => {
    // The gate on `ui-flows`, which is `always() && needs.ui-scope.outputs.needed != 'false'` in
    // `.github/workflows/ui-e2e.yml`. Two clauses, and both are load-bearing in a way the string
    // alone does not show: GitHub skips a dependent job by default when the job it needs did not
    // succeed, so `always()` is what keeps a failed or cancelled scope from taking the browser
    // checks down with it; and a cancelled scope writes no output at all, so `needed` is empty, and
    // `!= 'false'` is what makes an empty output run the job instead of skipping it.
    //
    // The identical gate in `e2e.yml` is named by a case in `flows-scope.spec.ts`. This one had
    // none: it could be flipped to `== 'false'`, or lose `always()`, with every case in this file
    // green - which is the shape the register row about a cancelled scope still starting the heavy
    // job is about, one workflow over.
    const workflow = fs.readFileSync(WORKFLOW, "utf8");
    const gateOf = (source: string) => {
      const lines = source.split("\n");
      const at = lines.findIndex((line) => /^ {2}ui-flows:$/.test(line));
      expect(at).toBeGreaterThan(-1);
      const block: string[] = [];
      for (const line of lines.slice(at + 1)) {
        if (/^ {2}\S/.test(line)) break;
        block.push(line);
      }
      const condition = block.find((line) => /^ {4}if: /.test(line));
      expect(condition).toBeTruthy();
      return condition!.replace(/^ {4}if: /, "");
    };
    // The job still has to name the job it depends on. Without `needs: ui-scope` the expression
    // `needs.ui-scope.outputs.needed` stops being a context GitHub fills at all: the gate goes
    // quiet and the browser job runs on every pull, which is exactly the saving this case exists to
    // protect. Every assertion about the condition's text stays true while that happens - measured,
    // 17 of 17 green with the line removed - so the dependency is asserted here rather than assumed.
    const uiFlows = workflow.split("\n");
    const flowsAt = uiFlows.findIndex((line) => /^ {2}ui-flows:$/.test(line));
    expect(flowsAt).toBeGreaterThan(-1);
    const flowsBlock: string[] = [];
    for (const line of uiFlows.slice(flowsAt + 1)) {
      if (/^ {2}\S/.test(line)) break;
      flowsBlock.push(line);
    }
    expect(flowsBlock.join("\n")).toMatch(/^ {4}needs: ui-scope$/m);
    const clauses = gateOf(workflow).split("&&").map((clause) => clause.trim());
    expect(clauses).toContain("always()");
    expect(clauses).toContain("needs.ui-scope.outputs.needed != 'false'");

    // The behaviour those two clauses produce, over every value the output can carry. An unknown
    // clause throws rather than passing, so a rewrite of the condition has to come here.
    const runs = (needed: string | undefined) =>
      clauses.every((clause) => {
        if (clause === "always()") return true;
        if (clause === "needs.ui-scope.outputs.needed != 'false'") return needed !== "false";
        throw new Error(`the gate carries a clause this case does not know: ${clause}`);
      });
    expect(runs(undefined)).toBe(true);
    expect(runs("")).toBe(true);
    expect(runs("true")).toBe(true);
    expect(runs("false")).toBe(false);

    // And the output it reads is declared by the job it names. Without this line the expression is
    // empty on every run: the job then always runs, which is safe, and the saving is gone with no
    // case to say so.
    expect(workflow).toMatch(/^ {4}outputs:\n {6}needed: \$\{\{ steps\.scope\.outputs\.needed \}\}$/m);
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
