// The case-photo sweep holds photos whose order is in an open dispute, and the hold only exists if
// the run passes the disputed order ids into `planSweep`. #2430's cases prove the RULE - given a set
// of ids, a case on one is held and reported - and nothing pinned that the script passes the set at
// all: deleting the `loadOpenDisputeOrderIds()` call and its argument left the whole suite green,
// with the entire hold gone from the run.
//
// **What this can and cannot establish, said here rather than left to be discovered.** It reads the
// script's source, so it catches the hold being UNHOOKED - the call removed, the argument dropped,
// the result thrown away - which is the failure that shipped and the one a refactor repeats. It
// cannot catch the read answering nothing: the where clause is asserted as text here, and whether
// the collection holds such rows, or whether the state column carries those values in the deployed
// schema, is not something a source read can see. A Prisma double watching a held photo survive is
// the instrument for that, and it needs `runSweep` extracted from `main` (tracked with #2430); this
// case is the stopgap until then, and the body says so.

// The decided-state list is imported from the sweep's own module so the script's copy is compared
// against the shared one; that module builds a Prisma client on load, so the client is doubled here.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DISPUTE_DECIDED_STATES } from "../../apps/order-service/src/utils/chargeback-writes-sweep";

const SCRIPT = readFileSync(join(__dirname, "../../scripts/purge-case-photos.mjs"), "utf8");

/** The text between a call's opening parenthesis and its matching one. */
const argumentOf = (source: string, openParen: number): string | null => {
  let depth = 0;
  for (let index = openParen; index < source.length; index += 1) {
    const char = source[index];
    if ("({[".includes(char)) depth += 1;
    else if (")}]".includes(char)) {
      depth -= 1;
      if (depth === 0) return source.slice(openParen, index + 1);
    }
  }
  return null;
};

const callTo = (source: string, name: string): string | null => {
  const at = source.indexOf(`${name}(`);
  if (at < 0) return null;
  return argumentOf(source, at + name.length);
};

/** The name `loadOpenDisputeOrderIds()`'s answer is bound to, or null when it is not bound. */
const heldSetBinding = (source: string): string | null => {
  const match = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+loadOpenDisputeOrderIds\s*\(\s*\)/.exec(source);
  return match ? match[1] : null;
};

describe("the case-photo sweep passes the disputed orders into the plan", () => {
  it("binds the read's answer and hands that name to planSweep", () => {
    const bound = heldSetBinding(SCRIPT);
    expect(bound).not.toBeNull();

    const planCall = callTo(SCRIPT, "planSweep");
    expect(planCall).not.toBeNull();
    // The argument is the name the read was bound to - not merely the word `heldOrderIds`
    // somewhere in the file, and not a second, empty set built beside it.
    const passed = new RegExp(`(?:^|[{,\\s])${bound}(?::|\\s*[,}])`).test(planCall ?? "");
    expect(passed).toBe(true);
  });

  it("reads the disputes the hold is about, and asks for the undecided ones by the shared list", () => {
    // NOT the phrase `state: "open"`: master's script asks `state: { notIn: DISPUTE_DECIDED_STATES }`,
    // and the only `state: "open"` left in the file is the comment explaining why it is not that. An
    // assertion on the phrase passes on a comment, and it stays green with the query broken to
    // `notIn: []` - a hold that can never fire.
    const read = callTo(SCRIPT, "loadOpenDisputeOrderIds");
    expect(read).not.toBeNull();
    expect(SCRIPT).toContain("chargeback_disputes");

    // The list the query names is the shared one, value for value: `won`, `lost` and `closed_other`
    // are the three answers, so what the hold reads is the question. A local copy that drifted would
    // hold the wrong rows while this file's own name said otherwise.
    const declared = /const\s+DISPUTE_DECIDED_STATES\s*=\s*\[([^\]]*)\]/.exec(SCRIPT)?.[1] ?? "";
    const listed = [...declared.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(listed).toEqual([...DISPUTE_DECIDED_STATES]);

    // And the where reads `notIn` over that constant - not an empty list, not an `in`.
    const where = /where:\s*\{\s*state:\s*\{([^}]*)\}/.exec(SCRIPT)?.[1] ?? "";
    expect(where.replace(/\s+/g, " ").trim()).toBe("notIn: DISPUTE_DECIDED_STATES");
  });

  it("reds when the wiring is removed, which is the failure that shipped", () => {
    // The mutation the reviewer ran by hand: the call and the argument gone, everything else intact.
    const unhooked = SCRIPT.replace(
      /(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*await\s+loadOpenDisputeOrderIds\s*\(\s*\)\s*;?/,
      "",
    ).replace(/,?\s*heldOrderIds\s*\}/, " }");
    expect(unhooked).not.toBe(SCRIPT);
    expect(heldSetBinding(unhooked)).toBeNull();
    expect(callTo(unhooked, "planSweep")).not.toContain("heldOrderIds");
  });
});
