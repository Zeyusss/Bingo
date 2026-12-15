// What the case screen says when the balance behind it cannot be read.
//
// The balance guard's sentence is written for the withdrawals page - "we cannot price a withdrawal" -
// and the admin's case screen is not a withdrawal. Read alone it tells an operator about a different
// screen, and it carries no code, which is the one thing support acts on.
//
// The decisions this holds: the server's sentence is kept and a sentence keyed to this path is added,
// with the code in it; the code is drawn as a token, so the message is divided into three parts and the
// middle one is the code; and the dividing matches a whole token rather than a substring, because a
// token that names a code the server did not send is worse than no token at all.
import { readFileSync } from "fs";
import { join } from "path";
import {
  caseRefusalCopy,
  refusalCodeOf,
  splitRefusalText,
} from "../../apps/admin-ui/src/app/order/[id]/case-refusal-copy";

const GUARD_SENTENCE =
  "Part of your balance could not be read, so we cannot price a withdrawal. Trying again will not clear it: a record behind this balance has to be repaired, so please contact support.";

const copy = () => caseRefusalCopy(GUARD_SENTENCE, "WALLET_FIGURES_UNREADABLE", "reopen");

it("adds only what the server's sentence cannot know, and names the code once", () => {
  const text = copy();
  expect(text.startsWith(GUARD_SENTENCE)).toBe(true);
  // What this screen was doing, and what it means for the action just attempted.
  expect(text).toContain("re-holding the order");
  expect(text).toContain("was not reopened");
  expect(text).toContain("nothing was changed");
  // Nothing the guard already said is said again: retry, repair, support.
  expect(text.split("will not clear it").length - 1).toBe(1);
  expect(text.toLowerCase().split("repaired").length - 1).toBe(1);
  expect(text.split("contact support").length - 1).toBe(1);
  // And the code appears exactly once, in the words an operator reads out.
  expect(text.split("WALLET_FIGURES_UNREADABLE").length - 1).toBe(1);
});

it("does not quote the code again when the server's own sentence already names it", () => {
  // The dedupe is on the code, not on the added sentence: a server message that names the code must
  // not have "Quote WALLET_FIGURES_UNREADABLE when you report it." appended after it.
  const serverSaysIt = `${GUARD_SENTENCE} The code is WALLET_FIGURES_UNREADABLE.`;
  const text = caseRefusalCopy(serverSaysIt, "WALLET_FIGURES_UNREADABLE", "reopen");
  expect(text.split("WALLET_FIGURES_UNREADABLE").length - 1).toBe(1);
  // The sentence that says what this screen was doing is still added - that part is new information.
  expect(text).toContain("re-holding the order");
});

it("leaves a refusal it has no words for exactly as the server sent it", () => {
  expect(caseRefusalCopy("The case was not reopened.", null, "reopen")).toBe("The case was not reopened.");
  expect(caseRefusalCopy("The case was not reopened.", "SOMETHING_ELSE", "reopen")).toBe("The case was not reopened.");
  const fallback = "The case was not reopened. Nothing was changed; reload the page and try again.";
  expect(caseRefusalCopy(fallback, undefined, "reopen")).toBe(fallback);
});

it("divides the message so the code can be drawn as a token, without changing a character", () => {
  const text = copy();
  const parts = splitRefusalText(text);
  expect(parts).not.toBeNull();
  expect(parts!.code).toBe("WALLET_FIGURES_UNREADABLE");
  // Byte for byte: the render draws three pieces and the operator reads the message it started as.
  expect(`${parts!.before}${parts!.code}${parts!.after}`).toBe(text);
  expect(parts!.before.length).toBeGreaterThan(0);
  expect(parts!.after).toContain("when you report it");
  expect(refusalCodeOf(text)).toBe("WALLET_FIGURES_UNREADABLE");
});

it("draws no token when there is no code, and none for a code that only starts with one", () => {
  expect(splitRefusalText(GUARD_SENTENCE)).toBeNull();
  expect(refusalCodeOf(GUARD_SENTENCE)).toBeNull();
  // A longer code that begins with a known one is not that code: a token naming a code the server did
  // not send is a code support cannot find, quoted by an operator who copied it in good faith.
  const v2 = `${GUARD_SENTENCE} The code is WALLET_FIGURES_UNREADABLE_V2.`;
  expect(splitRefusalText(v2)).toBeNull();
  expect(refusalCodeOf(v2)).toBeNull();
  // And a longer identifier that ENDS with a known code is not that code either: checking only the
  // trailing side left the prefix in the prose and tokenized the rest.
  expect(splitRefusalText("Blocked: NOT_WALLET_FIGURES_UNREADABLE - x")).toBeNull();
  expect(refusalCodeOf("Blocked: NOT_WALLET_FIGURES_UNREADABLE - x")).toBeNull();
});

it("finds the clean code when a longer identifier comes first", () => {
  // Giving up at the first rejected match loses a code that is right there later in the message, and a
  // miss is worse than a wrong token: a wrong token invites a copy, a miss drops what the operator needs.
  const both = "Saw WALLET_FIGURES_UNREADABLE_V2 first, then WALLET_FIGURES_UNREADABLE.";
  const parts = splitRefusalText(both);
  expect(parts).not.toBeNull();
  expect(parts!.code).toBe("WALLET_FIGURES_UNREADABLE");
  expect(`${parts!.before}${parts!.code}${parts!.after}`).toBe(both);
  // Exactly one token: the longer identifier stays in the prose it came in.
  expect(parts!.before).toContain("WALLET_FIGURES_UNREADABLE_V2");
});

it("is what the panel's reopen action uses, and the close action does not carry it", () => {
  // The close path does not read the shop's balance, so this code cannot arrive on it. One call site,
  // with the action named; a second wiring would be a sentence nothing can reach, and a diff that
  // shows two looks like coverage of two.
  const source = readFileSync(
    join(__dirname, "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel.tsx"),
    "utf8"
  );
  expect(source.split("caseRefusalCopy(").length - 1).toBe(1);
  expect(source).toContain('import { caseRefusalCopy, splitRefusalText } from "./case-refusal-copy";');
  const actions = [...source.matchAll(/caseRefusalCopy\(([\s\S]{0,400}?)\)\s*\)/g)].map(
    (match) => /"(close|reopen)"/.exec(match[1])?.[1] ?? null
  );
  expect(actions).toEqual(["reopen"]);
});

it("draws the token through the panel, in a neutral chip rather than red on red", () => {
  // The paragraph is already the alarm; the code is an identifier to quote, not a second alarm. And it
  // is drawn by the shared divider, not by slicing inside the component.
  const source = readFileSync(
    join(__dirname, "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel.tsx"),
    "utf8"
  );
  expect(source).toContain("<code className=");
  expect(source).toContain("font-mono");
  // Darker than the card, not brighter: a near-white chip in a dark sentence is the loudest thing
  // in the alert, which is the opposite of an identifier sitting inside it.
  expect(source).toContain("bg-gray-700");
  expect(source).toContain("text-gray-100");
  expect(source).not.toContain("bg-gray-100");
  expect(source).not.toContain("bg-red-100");
  expect(source).toContain("splitRefusalText(");
  expect(source.split("<RefusalText").length - 1).toBe(1);
  expect(source).not.toMatch(/navigator\.clipboard/);
});
