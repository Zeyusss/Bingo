#!/usr/bin/env node
/**
 * Refuse a landing whose record attributes the work to something other than its author.
 *
 * The rule: no commit message, pull-request title, pull-request body, comment, review or merged
 * message may credit an agent, a tool or a model with the work, and no trailer may name an author
 * other than Zeyad Ali.
 *
 * Why this is a script in the repository rather than a habit in one lane's sandbox: a rule that
 * refuses landings, cannot be read by an author, cannot be diffed and has no spec is not a gate. The
 * version this replaces lived at a path only the landing lane could see, and its pattern matched
 * every lowercase occurrence of several ordinary words. Two measured refusals came from that: a
 * sentence about "a cursor the server closed under it", which is MongoDB paging vocabulary in a
 * codebase whose data layer is Mongo, and the class name cursor-pointer. Both were accurate, both
 * had to be reworded to land, and the record ended up less precise than the code it described.
 *
 * So this matches a name in its identifying context, and leaves ordinary technical prose alone:
 *
 *   - the tool and model names, as whole words, because those credit nobody but the tool;
 *   - Cursor beside the editor it names, or in the phrase that credits it - not the database word
 *     and not the pointer class;
 *   - a claim that something was written, generated or produced by an agent, an assistant, a bot or
 *     a model, because that is the attribution itself whatever noun follows it;
 *   - a co-authored-by trailer, and the robot emoji.
 *
 * What it deliberately does not refuse: the word cursor on its own (paging), the words assistant,
 * agent and bot on their own (a support surface and a background job are both ordinary here), and a
 * capitalised technical word at the start of a sentence.
 *
 * The commit half does not re-check the identity: that is `check-commit-identity.js`, which already
 * refuses a wrong author, a wrong committer, a subject with no (#<pr number>) and a co-authored-by
 * trailer, and it is called from here so a refusal is worded once. What this adds is every field the
 * identity gate never sees - the pull-request title and body, comments, reviews, review comments and
 * the merged message - and the name rules above over the commit messages themselves.
 *
 * It does not scan the diff. Code, comments and test names may name a tool; that is history worth
 * keeping. This reads the record, not the change.
 *
 * Usage:
 *   node scripts/check-attribution-names.js --range <a..b>          # commits in the range
 *   node scripts/check-attribution-names.js --identity-log <path>  # the range the identity step measured
 *   node scripts/check-attribution-names.js --field pr-body --file <path>
 *   node scripts/check-attribution-names.js --field "review 2" --text "..."
 *
 * Exit 0 clean, 1 on any hit - each naming the field, the rule and the substring - and 2 when the
 * input it was given cannot be read, because a run that measured nothing has not established that
 * anything is clean.
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { rangeFromIdentityLog } = require("./lib/identity-range");

// The names that credit a tool wherever they appear as words. Each is a proper name for a product
// or a model; none of them is ordinary vocabulary in this repository.
const TOOL_NAMES = [
  "claude",
  "anthropic",
  "openai",
  "chatgpt",
  "gpt",
  "gemini",
  "sonnet",
  "opus",
  "haiku",
  "copilot",
  "codex",
  "instinct",
  "llm",
  "language model",
];

// The attribution itself, whatever noun it names: a sentence that says the work was produced by
// something other than a person is the claim this gate exists for.
const CREDITED_BY =
  /\b(?:written|generated|authored|created|produced|made|committed|pushed|implemented|reviewed)\s+by\s+(?:an?\s+|the\s+)?(?:ai|a\.i\.|agent|assistant|bot|model|llm|tool)\b/i;

// The two forms a lane actually writes, and neither has a "by" for the rule above to hold onto:
// the noun hyphen-joined to the participle, and the noun in front of the verb. Both credit a tool
// as plainly as the "by" form does, and both passed the rule above, which is why they are here.
//
// These two are limited to the nouns that are never product vocabulary in this repository. This
// product's own components are called agents, assistants and bots, so "the agent generated the
// report" and "the bot created the ledger row" describe what they do here rather than crediting
// anyone, and refusing them would teach every lane to reword accurate prose - the harm this rule
// exists to remove. Those three nouns are caught by the "by" form above, which no ordinary
// sentence about a component takes.
const CREDITED_ATTRIBUTIVE =
  /\b(?:ai|a\.i\.|model|llm|tool)-(?:generated|written|authored|created|produced)\b/i;
const CREDITED_SUBJECT =
  /\b(?:ai|a\.i\.|model|llm|tool)\s+(?:wrote|generated|authored|created|produced|made)\b/i;

// Cursor is the one name that is also ordinary vocabulary here, so it needs context: beside the
// editor it names, or in the phrase that credits it. The database word and the pointer class are
// both lowercase and neither is adjacent to those.
// Capitalised on purpose: the database word, the pointer class and the phrase "by cursor" are all
// lowercase, and a rule that matched them case-insensitively is the one this replaces.
const CURSOR_AS_THE_TOOL =
  /\bCursor\b[^.\n]{0,40}\b(?:IDE|editor|app|tool)\b|\b(?:IDE|editor|app|tool)\b[^.\n]{0,40}\bCursor\b|\b(?:in|with|by|using|from|via)\s+Cursor\b/;

const CO_AUTHORED = /co-authored(?:-by)?/i;
const ROBOT = /\u{1F916}/u;

const rules = [
  {
    name: "a tool or model name",
    find: (text) => {
      for (const name of TOOL_NAMES) {
        const word = new RegExp(`\\b${name.replace(/ /g, "\\s+")}\\b`, "i");
        const hit = word.exec(text);
        if (hit) return hit[0];
      }
      return null;
    },
  },
  { name: "a claim that something else wrote it", find: (text) => CREDITED_BY.exec(text)?.[0] ?? null },
  {
    name: "a claim that something else wrote it, with no 'by'",
    find: (text) => CREDITED_ATTRIBUTIVE.exec(text)?.[0] ?? CREDITED_SUBJECT.exec(text)?.[0] ?? null,
  },
  { name: "the editor's name in its own context", find: (text) => CURSOR_AS_THE_TOOL.exec(text)?.[0] ?? null },
  { name: "a co-authored-by trailer", find: (text) => CO_AUTHORED.exec(text)?.[0] ?? null },
  { name: "the robot emoji", find: (text) => ROBOT.exec(text)?.[0] ?? null },
];

/** Every hit in one field, as { rule, matched }. */
const scan = (text) => {
  const hits = [];
  for (const rule of rules) {
    const matched = rule.find(String(text ?? ""));
    if (matched) hits.push({ rule: rule.name, matched });
  }
  return hits;
};

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1] ?? null;
};

const failures = [];
const unreadable = [];

const scanField = (label, text) => {
  for (const hit of scan(text)) failures.push({ field: label, ...hit });
};

let range = option("--range");
const field = option("--field");
const identityLog = option("--identity-log");

// The range normally arrives as a step output from the identity step, and this is the fallback for
// a job that could not read it. It is lifted here rather than in a `sed` in the workflow so that a
// log whose shape changed says so - naming the line it read - instead of reporting that nothing was
// measured, which sends a reader to look at commits that were fine.
if (!range && identityLog) {
  let text;
  try {
    text = fs.readFileSync(identityLog, "utf8");
  } catch (error) {
    console.error(
      `check-attribution-names: ${identityLog} could not be read (${String(error?.message ?? error).split("\n")[0]}), so the range the identity step measured is not available and this run has measured nothing.`,
    );
    process.exit(2);
  }
  const lifted = rangeFromIdentityLog(text);
  if (!lifted.range) {
    console.error(
      `check-attribution-names: no range in ${identityLog}. The last line it holds reads "${lifted.line}", and a range is read from a line shaped "<n> commit(s) in <a>..<b> ok". ` +
        "A refusal there means the identity step failed and this step is reading a gate that never passed; a summary in different words means this reader is out of date. Neither is a statement about the commits.",
    );
    process.exit(2);
  }
  range = lifted.range;
}

if (range) {
  // The identity half, delegated so the wording lives in one place.
  try {
    // Resolved beside this file, not from the working directory: this runs against a worktree the
    // caller names, and a relative path would read whichever repository happened to be underfoot.
    execFileSync(process.execPath, [path.join(__dirname, "check-commit-identity.js"), "--no-fetch", range], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const said = String(error?.stderr ?? error?.message ?? "").trim();
    // Classified on the code the gate documents, not on its prose. 0 ok, 1 refused, 2 could not
    // check is that gate's own contract, and matching sentences here meant every message it ever
    // added had to be taught to this file - and the cost of forgetting was that "I could not check"
    // was reported as "found a problem", which is the one misreport this file exists to avoid.
    // A process that could not run at all has no code, and that is not a refusal either.
    if (error?.status === 1) {
      failures.push({ field: "commit identity", rule: "check-commit-identity.js", matched: said.split("\n").slice(0, 4).join(" | ") });
    } else {
      unreadable.push(said.split("\n")[0]);
    }
  }
  let log = "";
  try {
    log = execFileSync("git", ["log", "--format=%H%x1f%s%x1f%B%x1e", range], { encoding: "utf8" });
  } catch (error) {
    unreadable.push(`cannot read the range ${range}: ${String(error?.message ?? error).split("\n")[0]}`);
  }
  for (const record of log.split("\x1e").filter((entry) => entry.trim().length > 0)) {
    const [sha, subject, body] = record.replace(/^\n/, "").split("\x1f");
    scanField(`commit message ${String(sha ?? "").slice(0, 8)}`, `${subject ?? ""}\n${body ?? ""}`);
  }
} else if (field) {
  const path = option("--file");
  const text = option("--text");
  if (path) {
    try {
      scanField(field, fs.readFileSync(path, "utf8"));
    } catch (error) {
      unreadable.push(`cannot read ${path}: ${String(error?.message ?? error).split("\n")[0]}`);
    }
  } else if (text !== null) {
    scanField(field, text);
  } else {
    unreadable.push(`--field ${field} needs --file or --text`);
  }
} else {
  unreadable.push("nothing to check: pass --range <a..b>, or --field <label> with --file or --text");
}

for (const message of unreadable) console.error(`check-attribution-names: ${message}`);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`NAME GATE FAIL [${failure.field}]: matched '${failure.matched}' (${failure.rule})`);
  }
  console.error(`check-attribution-names: ${failures.length} hit(s) refused`);
}
if (unreadable.length > 0) process.exit(2);
process.exit(failures.length > 0 ? 1 : 0);
