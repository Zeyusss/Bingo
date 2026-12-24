// Row 3508. `docs/WORKFLOW.md` tells a reader which workflows start on what:
//
//   "`ci.yml` pushes on `master` and `merge/**` only, and `e2e.yml` and `ui-e2e.yml` are
//    `pull_request`-triggered, so a push to a lane branch runs nothing until a PR exists."
//
// That paragraph is load-bearing: it is what a person reads before deciding that an empty
// checks page means "no PR yet" rather than "something is broken", and it is the reason the
// push and the PR are one step. Nothing read the workflow files, so the day `ci.yml` gained a
// branch pattern - or a new workflow pushed on every branch - the sentence would keep saying
// what it said, and the reader would believe it.
//
// So this reads the `on:` block of every workflow and compares it with the paragraph. The
// facts are derived from the YAML, not restated: the ci.yml sentence is assembled from the
// patterns the file actually lists, so a new pattern changes the string the doc has to contain.
//
// The reader is deliberately small and covers only what a workflow's `on:` block can be. It is
// not a YAML parser and does not pretend to be one: it is tested below against the shapes this
// repository's workflows use, including the two that broke earlier readers of these files - a
// `branches:` key belonging to a sibling trigger, and a block list at a depth that is not the
// one the first key happened to sit at.
const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const workflowsDir = join(root, ".github/workflows");

type Triggers = {
  /** The branch patterns a push is filtered to, or null when the workflow has no push trigger. */
  pushBranches: string[] | null;
  /** Whether the workflow runs on pull_request at all. */
  pullRequest: boolean;
};

/**
 * The `on:` block of one workflow, as the two facts this row is about.
 *
 * `on` can be a bare string (`on: push`), an inline list (`on: [push, pull_request]`) or a map.
 * Only in the map form can a trigger carry `branches:`, and that key belongs to the trigger it
 * is nested under - which is why the block is read by indent rather than by "the first
 * `branches:` after `push:`".
 */
const readTriggers = (text: string): Triggers => {
  const lines = text.split("\n");
  const onIndex = lines.findIndex((line) => /^on:/.test(line));
  if (onIndex === -1) throw new Error("no on: block");

  const inline = /^on:\s*(.+?)\s*(#.*)?$/.exec(lines[onIndex]);
  if (inline) {
    const value = inline[1].trim();
    if (value.startsWith("[")) {
      const names = value.replace(/^\[|\]$/g, "").split(",").map((n) => n.trim().replace(/^["']|["']$/g, ""));
      return { pushBranches: names.includes("push") ? [] : null, pullRequest: names.includes("pull_request") };
    }
    // A bare scalar: `on: push`. One trigger, no filters.
    return { pushBranches: value === "push" ? [] : null, pullRequest: value === "pull_request" };
  }

  // The map form. Keys of the map are the first non-blank, non-comment lines deeper than `on:`.
  let keyIndent: number | null = null;
  const triggers: { key: string; indent: number; from: number }[] = [];
  for (let i = onIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const indent = line.length - line.replace(/^\s*/, "").length;
    if (indent === 0) break; // the next top-level key ends the block
    if (keyIndent === null) keyIndent = indent;
    if (indent !== keyIndent) continue;
    const key = line.trim().replace(/:.*$/, "").replace(/^["']|["']$/g, "");
    triggers.push({ key, indent, from: i });
  }

  let pushBranches: string[] | null = null;
  let pullRequest = false;
  for (const trigger of triggers) {
    if (trigger.key === "pull_request") pullRequest = true;
    if (trigger.key !== "push") continue;
    pushBranches = [];
    // Everything nested under this trigger, until the next key at the same indent.
    for (let j = trigger.from + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
      const indent = line.length - line.replace(/^\s*/, "").length;
      if (indent <= trigger.indent) break;
      const inlineList = /^\s*branches:\s*\[(.*?)\]\s*(#.*)?$/.exec(line);
      if (inlineList) {
        pushBranches = inlineList[1].split(",").map((b) => b.trim().replace(/^["']|["']$/g, ""));
        break;
      }
      if (/^\s*branches:\s*(#.*)?$/.test(line)) {
        const branchesIndent = indent;
        for (let k = j + 1; k < lines.length; k += 1) {
          const item = lines[k];
          if (/^\s*$/.test(item) || /^\s*#/.test(item)) continue;
          const itemIndent = item.length - item.replace(/^\s*/, "").length;
          if (itemIndent <= branchesIndent) break;
          const value = /^\s*-\s*(.+?)\s*(#.*)?$/.exec(item);
          if (value) pushBranches.push(value[1].replace(/^["']|["']$/g, ""));
        }
        break;
      }
    }
  }
  return { pushBranches, pullRequest };
};

const readWorkflow = (file: string) => readTriggers(readFileSync(join(workflowsDir, file), "utf8"));

describe("the workflow trigger reader", () => {
  // The shapes, as cases rather than as a claim in a comment. Each is a string a workflow in
  // this repository could be written as, and the two that have broken earlier readers are the
  // last two.
  it("reads a bare scalar trigger", () => {
    expect(readTriggers("on: push\njobs: {}\n")).toEqual({ pushBranches: [], pullRequest: false });
  });

  it("reads an inline list of triggers", () => {
    expect(readTriggers("on: [push, pull_request]\njobs: {}\n")).toEqual({
      pushBranches: [],
      pullRequest: true,
    });
  });

  it("reads a block list of branch patterns", () => {
    const text = ["on:", "  push:", "    branches:", "      - master", "      - 'merge/**'", "  pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master", "merge/**"], pullRequest: true });
  });

  it("reads an inline list of branch patterns", () => {
    const text = ["on:", "  push:", "    branches: [master]", "  pull_request:", "    branches: [master]", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true });
  });

  it("does not take a sibling trigger's branches: for push", () => {
    // The shape that broke a reader: `pull_request` carries a `branches:` key, and a reader
    // that looks for "the next branches:" after `push:` finds this one.
    const text = ["on:", "  push:", "  pull_request:", "    branches: [master]", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: [], pullRequest: true });
  });

  it("does not depend on the triggers being indented two spaces", () => {
    // The other shape that broke a reader: the first key sits at an indent a hardcoded depth
    // does not expect. The reader takes the indent of the first non-comment line.
    const text = ["on:", "    push:", "      branches:", "        - master", "    pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true });
  });

  it("ignores comments and blank lines inside the block", () => {
    const text = ["on:", "  # a comment at the trigger indent", "  push:", "    branches:", "      # why this branch", "      - master", "", "  pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true });
  });

  it("keeps a pull_request trigger that has paths and types", () => {
    const text = ["on:", "  pull_request:", "    types: [opened, edited]", "    paths:", "      - 'apps/**'", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: null, pullRequest: true });
  });
});

describe("what WORKFLOW.md says the workflows trigger on", () => {
  const doc = readFileSync(join(root, "docs/WORKFLOW.md"), "utf8");
  // The paragraph, located by the two things it is about rather than by its line number: a
  // reflow that moves it is not a lie, and a rewrite that deletes it must fail.
  const paragraph = doc
    .split(/\n\s*\n/)
    .find((block: string) => block.includes("pushes on") && block.includes("lane branch"));
  const flat = (paragraph ?? "").replace(/\s+/g, " ");

  it("is still the paragraph this spec reads", () => {
    expect(paragraph).toBeTruthy();
    expect(flat).toContain("a push to a lane branch runs nothing");
  });

  it("names ci.yml's push patterns as the file lists them", () => {
    const ci = readWorkflow("ci.yml");
    expect(ci.pushBranches).not.toBeNull();
    // A push trigger with no `branches:` key derives the empty sentence "`ci.yml` pushes on ",
    // which is a substring of the doc and would pass for the wrong reason. The list has to be
    // non-empty for the sentence below to mean anything.
    expect((ci.pushBranches ?? []).length).toBeGreaterThan(0);
    // Assembled from the YAML: a pattern added to ci.yml changes this string, and the doc no
    // longer contains it.
    const sentence = `\`ci.yml\` pushes on ${(ci.pushBranches ?? []).map((b) => `\`${b}\``).join(" and ")}`;
    expect(flat).toContain(sentence);
  });

  it("is true when it says a push to a lane branch runs nothing", () => {
    // Every push trigger in the directory, not only ci.yml's: a new workflow that pushes on
    // every branch makes the sentence false however ci.yml is written. A push trigger with no
    // `branches:` key is the worst case of that - it runs on every branch - so an empty list is
    // a violation rather than a pass, which is the shape a reader of this case should see.
    const allowed = new Set(["master", "merge/**"]);
    const outside: string[] = [];
    for (const file of readdirSync(workflowsDir).filter((f: string) => f.endsWith(".yml"))) {
      const pushBranches = readWorkflow(file).pushBranches;
      if (pushBranches === null) continue;
      if (pushBranches.length === 0) outside.push(`${file}: every branch`);
      for (const branch of pushBranches) {
        if (!allowed.has(branch)) outside.push(`${file}: ${branch}`);
      }
    }
    expect(outside).toEqual([]);
  });

  it("names the two workflows it calls pull_request-triggered, and both are", () => {
    for (const file of ["e2e.yml", "ui-e2e.yml"]) {
      expect({ file, pullRequest: readWorkflow(file).pullRequest }).toEqual({ file, pullRequest: true });
      expect(flat).toContain(`\`${file}\``);
    }
    expect(flat).toContain("are `pull_request`-triggered");
  });
});
