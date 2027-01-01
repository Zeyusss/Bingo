// One reader for a workflow's triggers, because three specs were each parsing the same YAML block by
// regex and two of them answered "no pull_request trigger" for a flow-mapping spelling that does run
// on every pull request. A guard that reds on a correct workflow teaches people to stop reading it,
// and three copies of the same reader means a fourth spelling has three places to be wrong in.
//
// `on:` can be a bare string (`on: push`), an inline list (`on: [push, pull_request]`) or a map, and
// the map can be written as a block or as one flow mapping on the `on:` line
// (`on: {push: {branches: [master]}, pull_request:}`). The flow mapping is read rather than refused:
// a workflow written that way is a correct workflow, and it runs on every pull request.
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

/**
 * The items of a flow collection, with the quotes YAML allows around each one removed.
 *
 * A comma inside a quoted item belongs to that item: `branches: ['release,hotfix', master]` is two
 * patterns, not three. Every list in this reader is read through here rather than through
 * `String.split(",")`, because a pattern nobody wrote is the same class of wrong answer as a
 * trigger nobody wrote.
 */
const flowItems = (body: string): string[] =>
  splitFlow(body.replace(/^\[|\]$/g, "")).map((item) => item.replace(/^["']|["']$/g, ""));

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
  return flowItems(branches.value);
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
  // Thrown, and named: a caller that caught this and answered "no pull_request trigger" turned an
  // unreadable workflow into one that does not run on pull requests, which is the same silence the
  // three copies had. `triggerProblem` carries the reason out; nothing here returns an empty read.
  if (onIndex === -1) throw new Error("the document has no `on:` block");

  const inline = /^on:\s*(.+?)\s*(#.*)?$/.exec(lines[onIndex]);
  if (inline) {
    const value = inline[1].trim();
    if (value.startsWith("[")) {
      const names = flowItems(value);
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
    // A block scalar or a value carrying YAML punctuation is not a trigger this reader can name.
    // Reading it as "a trigger that is not pull_request" answers a question the document did not
    // ask, and answers it with absence - so it is refused by name instead.
    if (/^[|>]/.test(value) || /[,\s]/.test(value)) {
      throw new Error(`the \`on:\` value is not a trigger this reader can read: ${value}`);
    }
    // A bare scalar: `on: push`. One trigger, no filters.
    //
    // Quoted, it is the same trigger: `on: "pull_request"` is valid YAML declaring the trigger, and
    // comparing the raw value reported it as a workflow that does not run on pull requests - the
    // exact false answer this reader exists to remove, one spelling out. The flow collections already
    // strip their quotes, so this is the same strip rather than a new capability.
    const name = value.replace(/^["']|["']$/g, "");
    return {
      pushBranches: name === "push" ? [] : null,
      pullRequest: name === "pull_request",
      pullRequestKeys: name === "pull_request" ? [] : null,
    };
  }

  // `on:` with nothing after it and nothing indented under it has no trigger list to read. The map
  // form below would find no keys and answer "no pull_request trigger" for a block that is empty,
  // which is the same absent answer for a different fact.
  const firstChild = lines.slice(onIndex + 1).find((line) => line.trim() && !/^\s*#/.test(line));
  if (!firstChild || !/^\s+/.test(firstChild)) throw new Error("the `on:` block is empty");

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
        pullRequestKeys = flowItems(inlineMap[1])
          .map((pair) => pair.replace(/:.*$/, "").replace(/^["']|["']$/g, ""))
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
        pushBranches = flowItems(inlineList[1]);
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

/**
 * What a `pull_request:` trigger may carry, read as a trigger rather than as text.
 *
 * A trigger with no content is the only shape that cannot filter: every key GitHub accepts there -
 * `paths`, `paths-ignore`, `types`, `branches` - decides whether the run exists at all. `null` means
 * the trigger is present and carries nothing; a string says what it carries, or that there is no
 * trigger at all.
 */
export const triggerProblem = (workflow: string): string | null => {
  let triggers: Triggers;
  try {
    triggers = readTriggers(workflow);
  } catch (error) {
    // Distinct from the line below on purpose. A document this reader could not read is not a
    // workflow without a pull_request trigger, and answering the absence for it is how an
    // unreadable file reads as one that simply does not run on pull requests - the reason travels
    // with the answer so a person can tell which of the two they are looking at.
    return `the workflow could not be read: ${(error as Error).message}`;
  }
  if (!triggers.pullRequest) return "the workflow has no pull_request trigger";
  const keys = triggers.pullRequestKeys ?? [];
  return keys.length === 0 ? null : `the trigger carries ${keys.join(", ")}`;
};

export { readTriggers };
export type { Triggers };
