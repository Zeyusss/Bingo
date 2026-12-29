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
  /**
   * The keys under the pull_request trigger, or null when there is no pull_request trigger.
   *
   * `null` and `[]` are different answers and that distinction is the point: `[]` means the trigger
   * is there with nothing under it, `null` means there is nothing to read. A reader that returned
   * `[]` for both made an inline `pull_request: {paths: [...]}` read as "no keys" - absence inferred
   * from a failed search, which is the defect row 3508's sibling row is about.
   */
  pullRequestKeys: string[] | null;
};

/**
 * The pieces of a flow collection, split at the commas that separate them.
 *
 * A comma inside a nested `{...}`, `[...]` or a quoted string separates that collection's own
 * items, so splitting on every comma would cut `push: {branches: [master, 'merge/**']}` in two and
 * lose the second pattern.
 */
const splitFlow = (body: string): string[] => {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  for (const char of body) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "{" || char === "[") depth += 1;
    if (char === "}" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
};

/** The `key: value` entries of a `{...}` flow mapping, at its own depth. */
const flowEntries = (flow: string): { key: string; value: string }[] =>
  splitFlow(flow.trim().replace(/^\{/, "").replace(/\}$/, "")).map((pair) => {
    const at = pair.indexOf(":");
    const key = (at === -1 ? pair : pair.slice(0, at)).trim().replace(/^["']|["']$/g, "");
    return { key, value: at === -1 ? "" : pair.slice(at + 1).trim() };
  });

/**
 * The keys under a flow-mapping trigger.
 *
 * `{paths: ['apps/**']}` answers `["paths"]` and a bare `pull_request:` answers `[]`, which is the
 * same distinction the block spelling draws: `[]` means the trigger is there with nothing under it,
 * `null` means there is no trigger to read.
 */
const flowMappingKeys = (value: string): string[] =>
  value.startsWith("{") ? flowEntries(value).map((entry) => entry.key).filter(Boolean) : [];

/** The branch patterns of a flow-mapping push trigger, or `[]` when it carries none (every branch). */
const flowBranchPatterns = (value: string): string[] => {
  if (!value.startsWith("{")) return [];
  const branches = flowEntries(value).find((entry) => entry.key === "branches");
  if (!branches) return [];
  return branches.value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((branch) => branch.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
};

/**
 * The `on:` block of one workflow, as the two facts this row is about.
 *
 * `on` can be a bare string (`on: push`), an inline list (`on: [push, pull_request]`) or a map,
 * and the map can be written two ways: as a block, or as one flow mapping on the `on:` line
 * (`on: {push: {branches: [master]}, pull_request:}`). Only in the map form can a trigger carry
 * `branches:`, and that key belongs to the trigger it is nested under - which is why the block is
 * read by indent rather than by "the first `branches:` after `push:`".
 *
 * The flow mapping is read here rather than refused, because a workflow written that way is a
 * correct workflow: it runs on every pull request. Reading it as a bare scalar - which is what
 * anything that only knows the two single-token spellings does - named it silent, and a guard that
 * reds on valid input teaches people to stop reading it. Row 3508's sibling.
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
      const onPullRequest = names.includes("pull_request");
      return {
        pushBranches: names.includes("push") ? [] : null,
        pullRequest: onPullRequest,
        // Flow style carries no child keys, so a workflow written this way has a pull_request
        // trigger with nothing under it - and it does run on pull requests.
        pullRequestKeys: onPullRequest ? [] : null,
      };
    }
    if (value.startsWith("{")) {
      // The flow mapping: every trigger on one line, with commas inside the nested braces and
      // brackets that belong to the trigger they sit in, not to the map.
      const entries = flowEntries(value);
      const pullRequestEntry = entries.find((entry) => entry.key === "pull_request");
      const pushEntry = entries.find((entry) => entry.key === "push");
      return {
        pushBranches: pushEntry ? flowBranchPatterns(pushEntry.value) : null,
        pullRequest: Boolean(pullRequestEntry),
        // `pull_request:` with nothing after it is the same answer as a block trigger with nothing
        // under it: present, no keys. `pull_request: {paths: [...]}` carries the keys the block
        // spelling would have put on their own lines.
        pullRequestKeys: pullRequestEntry ? flowMappingKeys(pullRequestEntry.value) : null,
      };
    }
    // A bare scalar: `on: push`. One trigger, no filters.
    return {
      pushBranches: value === "push" ? [] : null,
      pullRequest: value === "pull_request",
      pullRequestKeys: value === "pull_request" ? [] : null,
    };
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
  let pullRequestKeys: string[] | null = null;
  for (const trigger of triggers) {
    if (trigger.key === "pull_request") {
      pullRequest = true;
      // The inline mapping spelling: `pull_request: {paths: ['apps/**']}`. Reading only a block
      // would report "no keys" for it, which is the false answer this extension exists to stop.
      const inlineMap = /^pull_request:\s*\{(.*)\}\s*(#.*)?$/.exec(lines[trigger.from].trim());
      if (inlineMap) {
        pullRequestKeys = inlineMap[1]
          .split(",")
          .map((pair) => pair.trim().replace(/:.*$/, "").replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      } else {
        pullRequestKeys = [];
        // Only the keys at the trigger's own child indent: the block-list items under `paths:` are a
        // deeper indent and are values, not keys.
        let childIndent: number | null = null;
        for (let j = trigger.from + 1; j < lines.length; j += 1) {
          const line = lines[j];
          if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
          const indent = line.length - line.replace(/^\s*/, "").length;
          if (indent <= trigger.indent) break;
          if (childIndent === null) childIndent = indent;
          if (indent !== childIndent) continue;
          const key = line.trim().replace(/:.*$/, "").replace(/^["']|["']$/g, "");
          if (key) pullRequestKeys.push(key);
        }
      }
    }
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
  return { pushBranches, pullRequest, pullRequestKeys };
};

const readWorkflow = (file: string) => readTriggers(readFileSync(join(workflowsDir, file), "utf8"));

describe("the workflow trigger reader", () => {
  // The shapes, as cases rather than as a claim in a comment. Each is a string a workflow in
  // this repository could be written as, and the two that have broken earlier readers are the
  // last two.
  it("reads a bare scalar trigger", () => {
    expect(readTriggers("on: push\njobs: {}\n")).toEqual({ pushBranches: [], pullRequest: false, pullRequestKeys: null });
  });

  it("reads an inline list of triggers", () => {
    expect(readTriggers("on: [push, pull_request]\njobs: {}\n")).toEqual({
      pushBranches: [],
      pullRequest: true,
      pullRequestKeys: [],
    });
  });

  it("reads a block list of branch patterns", () => {
    const text = ["on:", "  push:", "    branches:", "      - master", "      - 'merge/**'", "  pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master", "merge/**"], pullRequest: true, pullRequestKeys: [] });
  });

  it("reads an inline list of branch patterns", () => {
    const text = ["on:", "  push:", "    branches: [master]", "  pull_request:", "    branches: [master]", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true, pullRequestKeys: ["branches"] });
  });

  it("does not take a sibling trigger's branches: for push", () => {
    // The shape that broke a reader: `pull_request` carries a `branches:` key, and a reader
    // that looks for "the next branches:" after `push:` finds this one.
    const text = ["on:", "  push:", "  pull_request:", "    branches: [master]", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: [], pullRequest: true, pullRequestKeys: ["branches"] });
  });

  it("does not depend on the triggers being indented two spaces", () => {
    // The other shape that broke a reader: the first key sits at an indent a hardcoded depth
    // does not expect. The reader takes the indent of the first non-comment line.
    const text = ["on:", "    push:", "      branches:", "        - master", "    pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true, pullRequestKeys: [] });
  });

  it("ignores comments and blank lines inside the block", () => {
    const text = ["on:", "  # a comment at the trigger indent", "  push:", "    branches:", "      # why this branch", "      - master", "", "  pull_request:", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master"], pullRequest: true, pullRequestKeys: [] });
  });

  it("keeps a pull_request trigger that has paths and types", () => {
    const text = ["on:", "  pull_request:", "    types: [opened, edited]", "    paths:", "      - 'apps/**'", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: null, pullRequest: true, pullRequestKeys: ["types", "paths"] });
  });

  it("reads one trigger written three ways as one behaviour, not three that happen to agree", () => {
    // The three spellings of the same workflow: a block map, a flow sequence, and a flow mapping.
    // They are asserted together because the row that added the flow mapping was a reader that knew
    // the other two and answered "no pull_request trigger" for this one - a false red on a correct
    // workflow, which is worse than no guard, because it teaches people the guard is noise. One
    // table, so a fourth spelling has one place to join.
    const spellings = [
      { form: "block", text: ["on:", "  push:", "    branches: [master]", "  pull_request:", "jobs: {}"].join("\n") },
      { form: "flow sequence", text: ["on: [push, pull_request]", "jobs: {}"].join("\n") },
      { form: "flow mapping", text: ["on: {push: {branches: [master]}, pull_request:}", "jobs: {}"].join("\n") },
    ];
    for (const { form, text } of spellings) {
      const triggers = readTriggers(text);
      expect({ form, pullRequest: triggers.pullRequest, keys: triggers.pullRequestKeys }).toEqual({
        form,
        pullRequest: true,
        keys: [],
      });
      expect({ form, silent: !triggers.pullRequest }).toEqual({ form, silent: false });
    }
    // And the push filter is the same fact in the two spellings that can carry one. The flow
    // sequence cannot: it has no room for a nested key, which is a fact about the spelling rather
    // than a different answer from this reader.
    expect(spellings.slice(0, 1).map(({ text }) => readTriggers(text).pushBranches)).toEqual([["master"]]);
    expect(spellings.slice(2).map(({ text }) => readTriggers(text).pushBranches)).toEqual([["master"]]);
    expect(spellings.slice(1, 2).map(({ text }) => readTriggers(text).pushBranches)).toEqual([[]]);
  });

  it("reads a branch filter inside the flow mapping, commas and quotes included", () => {
    // The commas inside the nested brackets belong to the list, not to the map: a splitter that cut
    // on every comma would read `branches: [master` and drop the second pattern, and the branch
    // sentence derived from it would then be a sentence about one branch.
    const text = ["on: {push: {branches: [master, 'merge/**']}, pull_request:}", "jobs: {}"].join("\n");
    expect(readTriggers(text)).toEqual({ pushBranches: ["master", "merge/**"], pullRequest: true, pullRequestKeys: [] });
  });

  it("still names a flow mapping that carries no pull_request key", () => {
    // The failure direction that matters for a parser fix: becoming permissive. A flow mapping with
    // only a push trigger runs on no pull request, and must be named by the same predicate the rule
    // below uses - not excused because the line happened to contain a brace.
    const text = ["on: {push: {branches: [master]}}", "jobs: {}"].join("\n");
    const triggers = readTriggers(text);
    expect({ pullRequest: triggers.pullRequest, keys: triggers.pullRequestKeys }).toEqual({ pullRequest: false, keys: null });
    const named = [{ name: "probe-shape.yml", triggers }]
      .filter((workflow) => !workflow.triggers.pullRequest && !Object.keys(NOT_ON_PULL_REQUESTS).includes(workflow.name))
      .map((workflow) => workflow.name);
    expect(named).toEqual(["probe-shape.yml"]);
  });

  it("reads a pull_request filter written inside the flow mapping", () => {
    // The same distinction the block spelling draws, in one line: `{paths: [...]}` carries a key,
    // and a bare `pull_request:` carries none. Both are present triggers, which is the answer that
    // decides the silent rule.
    const filtered = ["on: {pull_request: {paths: ['apps/**']}}", "jobs: {}"].join("\n");
    const bare = ["on: {push: {branches: [master]}, pull_request: }", "jobs: {}"].join("\n");
    expect(readTriggers(filtered).pullRequestKeys).toEqual(["paths"]);
    expect(readTriggers(bare).pullRequestKeys).toEqual([]);
    expect(readTriggers(bare).pullRequest).toBe(true);
  });
});

// The rule this extension adds, and the list that is its only way out. A pull request trigger that
// carries a filter decides which pull requests the workflow EXISTS for, so a change that matches none
// of them produces no run - and an absent check reads as a passing one. `types:` is not a filter: it
// is the default event set spelled out, so it is allowed.
//
// Four spellings, not three. `paths` and `paths-ignore` are the two forms of the path filter and
// `branches` and `branches-ignore` the two forms of the branch filter; GitHub allows one of each pair
// on an event, never both, so a list that carries both path spellings and only one branch spelling
// looks deliberate and misses half the branch rule. That is what happened here: `branches-ignore` on
// `e2e.yml` left every case green until the case below existed.
const FILTER_KEYS = ["paths", "paths-ignore", "branches", "branches-ignore"];

// Two workflows run without a pull request trigger on purpose, and each says why here. The count is
// asserted below: a fourth entry reds, so an addition cannot be made quietly. Neither the count nor
// the reason length can tell a correct fourth exception from an incorrect one - a person still has to
// read it - but together they make one impossible to add by accident.
const NOT_ON_PULL_REQUESTS: Record<string, { reason: string }> = {
  "master-flows-alert.yml": {
    reason: "watches other workflows' runs on master, so there is no pull request for it to run on",
  },
  "objectid-gate.yml": {
    reason: "a manual gate: workflow_dispatch only, run by a person against a database they choose",
  },
};

const filtersOn = (file: string): string[] => {
  const keys = readWorkflow(file).pullRequestKeys;
  return keys === null ? ["<no pull_request trigger>"] : keys.filter((key) => FILTER_KEYS.includes(key));
};

describe("a pull request trigger that filters", () => {
  it("carries no path or branch filter on the two workflows whose comments say so", () => {
    for (const file of ["e2e.yml", "ui-e2e.yml"]) {
      expect({ file, filters: filtersOn(file) }).toEqual({ file, filters: [] });
    }
  });

  it("reads a filter written in an inline mapping, which a block-only reader answers 'no keys' to", () => {
    const inline = ["on:", "  pull_request: {paths: ['apps/**']}", "jobs: {}"].join("\n");
    expect(readTriggers(inline).pullRequestKeys).toEqual(["paths"]);
    expect(readTriggers(inline).pullRequestKeys).not.toBeNull();
  });

  it("does not read a comment as a key, which is what the row that asked for this is about", () => {
    const text = ["on:", "  # No `paths:` on the pull request, on purpose.", "  pull_request:", "jobs: {}"].join("\n");
    expect(text.includes("paths:")).toBe(true);
    expect(readTriggers(text).pullRequestKeys).toEqual([]);
  });

  it("does not read a comment at the block's own indent as a key", () => {
    const text = ["on:", "  pull_request:", "    # no paths here, on purpose", "jobs: {}"].join("\n");
    expect(readTriggers(text).pullRequestKeys).toEqual([]);
  });

  it("lets a flow-style trigger through, because a workflow written that way does run on pull requests", () => {
    const flow = ["on: [push, pull_request]", "jobs: {}"].join("\n");
    const triggers = readTriggers(flow);
    expect({ pullRequest: triggers.pullRequest, keys: triggers.pullRequestKeys }).toEqual({
      pullRequest: true,
      keys: [],
    });
    expect({ filters: (triggers.pullRequestKeys ?? []).filter((key) => FILTER_KEYS.includes(key)) }).toEqual({ filters: [] });
  });

  it("names `branches-ignore` as a filter, the other spelling of the branch filter", () => {
    // The same shape as the `branches` case above, and a separate case on purpose: `branches` and
    // `branches-ignore` are alternatives GitHub does not allow on one event, so a single case cannot
    // hold both. A reader that named `branches` and not this one reported a filtered pull request
    // trigger as carrying no filter.
    const text = ["on:", "  pull_request:", "    branches-ignore: [master]", "jobs: {}"].join("\n");
    expect(readTriggers(text).pullRequestKeys).toEqual(["branches-ignore"]);
    expect((readTriggers(text).pullRequestKeys ?? []).filter((key) => FILTER_KEYS.includes(key))).toEqual(["branches-ignore"]);
  });

  it("lets `types:` through, because it is the default event set spelled out and not a filter", () => {
    const text = ["on:", "  pull_request:", "    types: [opened, synchronize]", "jobs: {}"].join("\n");
    expect(readTriggers(text).pullRequestKeys).toEqual(["types"]);
    expect(readTriggers(text).pullRequestKeys?.filter((key) => FILTER_KEYS.includes(key))).toEqual([]);
  });

  it("finds every workflow that never runs on a pull request, unless the list names it with a reason", () => {
    const names = readdirSync(workflowsDir).filter((f: string) => f.endsWith(".yml"));
    const allowed = Object.keys(NOT_ON_PULL_REQUESTS);
    expect(allowed).toHaveLength(2);
    for (const name of allowed) {
      expect({ name, reason: NOT_ON_PULL_REQUESTS[name].reason.trim().length > 60 }).toEqual({ name, reason: true });
      expect({ name, exists: names.includes(name) }).toEqual({ name, exists: true });
    }
    const silent = names.filter((name: string) => !readWorkflow(name).pullRequest && !allowed.includes(name));
    expect(silent).toEqual([]);
    // And the list does not rot: an exemption on a workflow that has since gained a pull_request
    // trigger is a dead entry, and it silently widens what the list excuses. The UI reviewer's
    // finding, and the assertion that closes it.
    for (const name of allowed) {
      expect({ name, stillExempt: !(readWorkflow(name).pullRequest) }).toEqual({ name, stillExempt: true });
    }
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
