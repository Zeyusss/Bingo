#!/usr/bin/env node
// Every page that can show an empty state asks the read's status before it states one.
//
// The defect this exists to stop is one shape, repeated: a react-query page guards its empty arm
// with a loading flag (`isLoading ? spinner : "No orders found"`), and `isLoading` is
// `isPending && isFetching`, so it is false for a read that has been paused with nothing behind it.
// The empty sentence then prints about a read nobody has heard from. `!isError` is no better: it is
// true for a paused read as well. The rule and its five answers live in
// packages/utils/query-read-state.ts, and the fix is that a page asks it rather than a boolean.
//
// WHAT THIS COVERS, stated as the population rather than as a verdict. The script prints the
// number of react-query files it read, the number that carry an empty arm, the number of those that
// ask the predicate, and the number exempt with the reason attached. A check that covers two of
// thirty-four arms and prints "ok" is a check that reports success over a population it did not
// examine, which is the defect it is meant to prevent - so the numbers it does not cover are
// printed on every run, not only when it fails.
//
// AN EXEMPTION IS A CLAUSE, NOT A FILE. Each entry names the exact line it excuses, and the entry
// dies when that line changes: a substitution at the same line does not inherit the exemption, and
// an exemption whose clause is gone - because the file was converted, deleted, or edited - is a
// finding rather than a quiet pass. That is what keeps the list from becoming a record of places
// the guard cannot see.
//
// Exit 1 on a file that carries an arm, does not ask the predicate and is not exempt, and on any
// exemption that no longer matches. Exit 0 otherwise.
//
//     node scripts/check-paused-empty-arms.js [--json]
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ROOTS = ["apps/seller-ui/src", "apps/admin-ui/src", "apps/user-ui/src"];
const PREDICATE = "query-read-state";

// A file that carries an empty arm and fetches another way is outside this guard's population, and the
// clean count used to say nothing about it: "0 findings across 73 react-query files" read as a claim
// about the code when it was a claim about 73 files (row 4353). Each entry below records why that file
// cannot carry the failure this guard is about; anything else found outside the population is named
// without a reason, so a reader sees the set this check did not read rather than a number that invites
// them to stop.
// The other half of "fetches another way": a file whose empty arm sits behind a request the page makes
// itself. A component that receives its rows as props carries an empty arm too, and it cannot be paused
// by anything, so naming it would be noise rather than a population.
// The spellings the tree actually uses, named so a reader can see what "fetches for itself" means here
// rather than assuming it means `fetch(`. A spaced `fetch (` and a client of our own - `apiClient.`,
// which is how most pages in these three apps make a request - were both missed by the first version of
// this pattern, and a file it misses is silent in exactly the way this row is about.
const MANUAL_FETCH = /\bfetch\s*\(|axios|apiClient\.|useSWR\s*\(|\.then\s*\(/;

const OUTSIDE = new Map([
  [
    "apps/admin-ui/src/app/dashboard/reconciliation/page.tsx",
    "a manual fetch with a useState loading flag, not react-query: a fetch that never resolves leaves a " +
      "spinner rather than a false empty, so the paused-read failure this guard is about cannot happen " +
      "here (row 4353). Recorded rather than converted, and recorded rather than silently skipped.",
  ],
]);

// The line that carries the empty arm, as it was when the exemption was written.
const ARM_CLAUSE = /length\s*===\s*0|===\s*0\s*\?/;

// Files that carry a matched clause and do not ask the predicate yet, each keyed to the exact line
// it excuses. `unconverted` is debt with a row behind it; `notAnEmptyArm` is the detector matching a
// length check that states no fact about a read, recorded so the match is visible rather than
// silently ignored.
const EXEMPT = new Map([
  [
    "apps/admin-ui/src/app/dashboard/security/page.tsx",
    {
      clauses: [
        {
          clause: "disabled={busy || password.length === 0}",
          kind: "notAnEmptyArm",
          why: "the password field is empty, so the submit button is disabled: a control state, not an empty arm, and it states nothing about a read",
        },
        {
          clause: "disabled={busy || password.length === 0 || code.length === 0}",
          kind: "notAnEmptyArm",
          why: "the password or the code field is empty, so the confirm button is disabled: the same control state as the arm above, not a read that came back empty",
        },
      ],
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/all-events/page.tsx",
    {
      clause: ") : table.getRowModel().rows.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx",
    {
      clause: ") : table.getRowModel().rows.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/create-event/page.tsx",
    {
      clauses: [
        { clause: "return Object.keys(newErrors).length === 0;", kind: "not-an-empty-arm", why: "the length is of the field errors the submit validator collected; it decides whether the form is sent and renders nothing" },
        { clause: ") : allProducts.length === 0 ? (", kind: "unconverted", why: "the product picker on the create-event form shows its empty state without asking whether the read was paused; named for the sweep, not converted here" },
        { clause: ") : filteredProducts.length === 0 ? (", kind: "unconverted", why: "the same picker after the search filter, and it says the same thing for two different facts: nothing matched the filter, or nothing was read; named for the sweep" },
      ],
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx",
    {
      clause: ") : discountCodes.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx",
    {
      clauses: [
        { clause: "if (!ws || ws.readyState !== WebSocket.OPEN || keys.length === 0) return 0;", kind: "not-an-empty-arm", why: "the length is of the message keys a MARK_AS_SEEN frame would name; nothing rendered means nothing was seen, so no frame goes and the helper returns a count" },
        { clause: "if (rows.length === 0) return;", kind: "not-an-empty-arm", why: "an early return in the scroll-anchoring effect, which renders nothing at all" },
        { clause: ") : chats.length === 0 ? (", kind: "unconverted", why: "the seller inbox empty state; named for the sweep" },
      ],
    },
  ],
  [
    "apps/seller-ui/src/app/(routes)/dashboard/notifications/page.tsx",
    {
      clause: "{filteredNotifications.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/seller-ui/src/app/page.tsx",
    {
      clauses: [
        { clause: "{products?.length === 0 && (", kind: "unconverted", why: "the storefront products strip; named for the sweep" },
        { clause: "{events?.length === 0 && (", kind: "unconverted", why: "the storefront events strip; named for the sweep" },
        { clause: "{reviews?.length === 0 && (", kind: "unconverted", why: "the storefront reviews strip; named for the sweep" },
      ],
    },
  ],
  [
    // Row 325 moved the cart's body out of the server page into this client file, so the arm
    // moved with it. Same clause, same arm, same reason: the exemption is a line, and the line
    // lives here now.
    "apps/user-ui/src/app/(routes)/cart/CartClient.tsx",
    {
      clause: "if (!cart || cart.length === 0) {",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/inbox/page.tsx",
    {
      clauses: [
        { clause: "if (!ws || ws.readyState !== WebSocket.OPEN || keys.length === 0) return 0;", kind: "not-an-empty-arm", why: "the same MARK_AS_SEEN helper as the seller inbox; the length is of the keys the frame would name" },
        { clause: "if (rows.length === 0) return;", kind: "not-an-empty-arm", why: "an early return in the scroll-anchoring effect, which renders nothing at all" },
        { clause: ") : chats.length === 0 ? (", kind: "unconverted", why: "the buyer inbox empty state; named for the sweep" },
      ],
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/offers/page.tsx",
    {
      clause: ") : displayedProducts.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/products/page.tsx",
    {
      clause: ") : displayedProducts.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/profile/page.tsx",
    {
      clause: ") : filteredNotifications.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/todays-deals/page.tsx",
    {
      clause: ") : displayedProducts.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/app/(routes)/trending/page.tsx",
    {
      clause: ") : displayedProducts.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/shared/components/notifications/NotificationDropdown.tsx",
    {
      clause: ") : notifications.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/shared/components/profile/FollowingSection.tsx",
    {
      clause: "if (categories.length === 0) return 'General Store';",
      kind: "notAnEmptyArm",
      why: "the match picks a display label from a category list, not an empty state",
    },
  ],
  [
    "apps/user-ui/src/shared/components/shippingAddress/index.tsx",
    {
      clause: ") : addresses.length === 0 ? (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/shared/modules/product/ProductReviews.tsx",
    {
      clause: "{reviews?.length === 0 && (",
      kind: "unconverted",
      why: "not converted yet; the sweep is todo-01MA2FZX8DPXQGAV8196GE0AW1",
    },
  ],
  [
    "apps/user-ui/src/shared/modules/seller/seller-profile.tsx",
    {
      clauses: [
        { clause: ") : products?.length === 0 ? (", kind: "unconverted", why: "the seller profile products tab; named for the sweep" },
        { clause: ") : events?.length === 0 ? (", kind: "unconverted", why: "the seller profile events tab; named for the sweep" },
        { clause: "{reviews?.length === 0 && (", kind: "unconverted", why: "the seller profile reviews tab, in the same file and a different arm from the products tab above; named for the sweep" },
      ],
    },
  ],
]);

const walk = (dir, out = []) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      walk(full, out);
    } else if (/\.(tsx|ts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

// EVERY matching line, not the first one. A file can carry several empty arms, and an exemption
// that names one of them used to excuse the rest by saying nothing about them.
const clausesOf = (source) => {
  const out = [];
  for (const line of source.split("\n")) {
    if (!ARM_CLAUSE.test(line)) continue;
    // Every arm, not every distinct text: two arms in one file can read exactly the same, and a
    // comparison over distinct texts cannot tell the second copy from the first.
    out.push(line.trim());
  }
  return out;
};

const clauseOf = (source) => clausesOf(source)[0] ?? null;

// An entry may name one clause or a list. A single-clause entry is a list of one, so the comparison
// below is the same for both and no hand-written reason has to be rewritten to change shape.
const clausesNamedBy = (entry) => entry.clauses ?? [{ clause: entry.clause, kind: entry.kind, why: entry.why }];

const files = ROOTS.flatMap((r) => walk(path.join(ROOT, r)));
const queryFiles = [];
const outside = [];
const armFiles = [];
const asking = [];
const exempt = [];
const stale = [];
const findings = [];
const seenExempt = new Set();

for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  const source = fs.readFileSync(file, "utf8");
  if (!source.includes("@tanstack/react-query")) {
    // Named, not counted: the summary below says which files carry an empty arm outside the population
    // and why each one is there, so the clean count is a sentence about a stated population.
    const clauses = clausesOf(source);
    if (clauses.length > 0 && MANUAL_FETCH.test(source)) {
      outside.push({ file: rel, clauses, why: OUTSIDE.get(rel) ?? "" });
    }
    continue;
  }
  queryFiles.push(rel);
  const clauses = clausesOf(source);
  if (clauses.length === 0) continue;
  armFiles.push(rel);
  const exemption = EXEMPT.get(rel);
  if (source.includes(PREDICATE)) {
    asking.push(rel);
    // Converted but still exempt: the entry is dead weight and would excuse a future regression.
    if (exemption) stale.push(`${rel}: now asks the predicate, so its exemption is spent`);
    continue;
  }
  if (!exemption) {
    findings.push(`${rel}: carries an empty arm and does not ask ${PREDICATE}`);
    continue;
  }
  seenExempt.add(rel);
  const named = clausesNamedBy(exemption);
  const namedClauses = named.map((n) => n.clause);
  // Sorted and compared with multiplicity. Two identical arms are two arms: a list that dedupes
  // cannot see the second copy, which is the first-match defect wearing a different word.
  const here = [...clauses].sort();
  const namedSorted = [...namedClauses].sort();
  if (here.join("\n") !== namedSorted.join("\n")) {
    const countOf = (list, c) => list.filter((x) => x === c).length;
    const gained = [...new Set(here)].filter((c) => countOf(here, c) > countOf(namedSorted, c));
    const lost = [...new Set(namedSorted)].filter((c) => countOf(namedSorted, c) > countOf(here, c));
    const parts = [];
    if (gained.length) parts.push(`carries ${gained.map((c) => JSON.stringify(c)).join(", ")} with no exemption naming it`);
    if (lost.length) parts.push(`no longer carries ${lost.map((c) => JSON.stringify(c)).join(", ")}`);
    // A clause that was re-described is a gain and a loss in one edit, and reporting only the gain
    // reads as an appended arm. Both sides, or the message misleads the person fixing it.
    if (gained.length) {
      findings.push(`${rel}: ${parts.join(", and ")} - the exemption names ${namedClauses.length} clause(s), the file now carries ${clauses.length}`);
      continue;
    }
    stale.push(`${rel}: ${parts.join(", and ")}`);
    continue;
  }
  exempt.push(rel);
}

// An exemption that matched nothing at all: the file was deleted, renamed, or lost its arm.
for (const rel of EXEMPT.keys()) {
  if (!seenExempt.has(rel)) {
    if (stale.some((s) => s.startsWith(`${rel}:`))) continue;
    stale.push(`${rel}: exempt, and no matching clause was found`);
  }
}

const json = process.argv.includes("--json");
const kindsOf = (rel) => clausesNamedBy(EXEMPT.get(rel)).map((n) => n.kind);
const unconverted = [...EXEMPT.keys()].filter((rel) => kindsOf(rel).includes("unconverted") && exempt.includes(rel));
const notAnEmptyArm = [...EXEMPT.keys()].filter(
  (rel) => exempt.includes(rel) && kindsOf(rel).every((k) => k === "not-an-empty-arm"),
);
const clausesNamed = exempt.reduce((n, rel) => n + clausesNamedBy(EXEMPT.get(rel)).length, 0);
const report = {
  reactQueryFiles: queryFiles.length,
  filesWithAnEmptyArm: armFiles.length,
  asking: asking.length,
  exempt: exempt.length,
  exemptUnconverted: unconverted.length,
  exemptNotAnEmptyArm: notAnEmptyArm.length,
  exemptClauses: clausesNamed,
  staleExemptions: stale.length,
  outsidePopulation: outside.length,
  outsidePaths: outside.map((entry) => entry.file),
  outsideUnrecorded: outside.filter((entry) => !entry.why).map((entry) => entry.file),
  findings: findings.length,
  findingPaths: findings,
  stalePaths: stale,
};

if (json) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  console.log(
    `paused empty arms: ${asking.length} of ${armFiles.length} files that carry a match ask the predicate, ` +
      `${exempt.length} exempt over ${clausesNamed} named clause(s) ` +
      `(${unconverted.length} file(s) still carrying an unconverted arm, ${notAnEmptyArm.length} whose every clause is not an empty arm), ` +
      `${stale.length} stale exemption(s), ${findings.length} finding(s)`,
  );
  console.log(`  population: ${queryFiles.length} react-query files read across ${ROOTS.join(", ")}`);
  // The set this check did not read, by name. A count without it is a sentence about a population the
  // reader was not told, and the silence of a file outside it is indistinguishable from a clean one.
  console.log(
    `  outside that population: ${outside.length} file(s) carry an empty arm and fetch another way`,
  );
  for (const entry of outside.filter((one) => one.why)) {
    console.log(`  outside, recorded: ${entry.file} - ${entry.why}`);
  }
  const unrecorded = outside.filter((entry) => !entry.why).map((entry) => entry.file);
  if (unrecorded.length > 0) {
    // Named rather than counted, and on one line so the list stays readable: these carry an empty arm,
    // fetch for themselves, and nothing here has decided what their silence means.
    console.log(`  outside, not read and not recorded: ${unrecorded.join(", ")}`);
  }
  for (const rel of exempt) {
    for (const n of clausesNamedBy(EXEMPT.get(rel))) {
      console.log(`  ${n.kind}: ${rel} - ${JSON.stringify(n.clause)} - ${n.why}`);
    }
  }
  for (const line of stale) console.log(`  STALE EXEMPTION ${line}`);
  for (const line of findings) console.log(`  FINDING ${line}`);
}

process.exit(findings.length || stale.length ? 1 : 0);
