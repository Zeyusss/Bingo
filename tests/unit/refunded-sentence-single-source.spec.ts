// One refunded sentence and one refunded title, in one place, on every surface that shows them.
//
// The buyer was told "The refund has been issued to your payment method" - a completed claim -
// while the provider might be holding less than the order committed and every case on it was
// held for a person to check. The fix is the shape rather than the end state, and it is only a
// fix if there is one sentence: the same claim lived in two buyer modules, so correcting one
// would have left the other saying the old thing on a different screen.
//
// So this spec counts the sentence in the whole source tree, the way the waiting-time spec
// counts "5 to 10 business days": a count over the files someone remembered guards those files,
// and the next copy lands in the third one and stays green.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  refundLineFor,
  refundedCardSentence,
  refundedCardTitle,
  refundedCashTitle,
} from "../../packages/utils/refund-copy";
import { buyerRefundCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";

const root = join(__dirname, "..", "..");
const sourceFiles = (dir: string): string[] => {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (/\.(ts|tsx|ejs)$/.test(entry.name)) found.push(path);
  }
  return found;
};
const tree = () => sourceFiles(join(root, "packages")).concat(sourceFiles(join(root, "apps")));
// The title scan is over TypeScript only. The buyer emails say "Your refund is being processed"
// too, in EJS, where there is no import path to the module - and that is the right direction for
// this cut rather than a violation of it: the screens now agree with the emails instead of
// claiming something the emails never did.
const tsTree = () => tree().filter((file) => /\.(ts|tsx)$/.test(file));
const filesMatching = (needle: RegExp, files: string[] = tree()) =>
  files
    .filter((file) => needle.test(readFileSync(file, "utf8")))
    .map((file) => file.replace(root + "/", ""));

const cardBuyer = (extra: Record<string, unknown> = {}) =>
  buyerRefundCopy.refunded({ orderId: "o1", orderNumber: "ORD-1042", method: "card", ...extra });

describe("the refunded sentence", () => {
  it("is written once in the source tree, in the module that owns the buyer's refund words", () => {
    expect(filesMatching(/is being processed, and the amount will show/)).toEqual([
      "packages/utils/refund-copy.ts",
    ]);
  });

  it("claims no completion, in either shape it has been written in", () => {
    for (const sentence of [refundedCardSentence(), refundedCardSentence("agreed")]) {
      expect(sentence).not.toMatch(/has been issued|was issued|was refunded/i);
    }
    // Both say a process, not an outcome - the whole payment and the agreed amount.
    expect(refundedCardSentence()).toContain("being processed");
    expect(refundedCardSentence("agreed")).toContain("being refunded");
  });

  it("is what the order page's status line says", () => {
    expect(refundLineFor("refunded")).toBe(refundedCardSentence());
    expect(refundLineFor("refunded", "card")).toBe(refundedCardSentence());
  });

  it("is what the buyer's message says, for the whole payment and for an agreed amount", () => {
    expect(cardBuyer().message).toContain(refundedCardSentence());
    expect(cardBuyer({ scope: "agreed" }).message).toContain(refundedCardSentence("agreed"));
  });

  it("keeps the agreed amount distinct from the whole payment without claiming completion", () => {
    // The old card copy carried the distinction in a prefix that also claimed the payment had
    // been refunded. Dropping the distinction would have told a buyer of an agreed partial
    // refund that the whole payment came back, which is a new false statement in place of the
    // old one; keeping the old prefix would have kept the claim.
    expect(cardBuyer({ scope: "agreed" }).message).not.toBe(cardBuyer().message);
    expect(cardBuyer({ scope: "agreed" }).message).toContain("amount you agreed");
  });
});

describe("the refunded title", () => {
  it("is the module's string, not a literal anywhere else", () => {
    // The assignment shape, not the words: a comment quoting the old title is not a copy of it,
    // and matching the bare string would fail on the explanation of what was removed.
    expect(filesMatching(/title:\s*"Your refund was issued"/, tsTree())).toEqual([]);
    expect(filesMatching(/Your refund is being processed/, tsTree())).toEqual([
      "packages/utils/refund-copy.ts",
    ]);
  });

  it("is what the buyer's message is headed with, on the card path", () => {
    expect(cardBuyer().title).toBe(refundedCardTitle());
  });

  it("claims nothing the page can see, which is why the words are asserted absent", () => {
    expect(refundedCardTitle()).not.toMatch(/issued|refunded|sent/i);
  });

  it("is pinned by its words, not only by the wiring", () => {
    // The gap the money review measured: every other assertion here compares the rendered title
    // against `refundedCashTitle()`, which proves the screen calls the module and says nothing
    // about what the module returns. Replacing the cash title with "Your money is back in your
    // hands" - a completion claim with no "issued" in it - left 603 of 603 green. The cash title
    // is the least guarded sentence on a money screen, so it gets the card title's two guards:
    // the words asserted here, and the single-source scan below.
    expect(refundedCashTitle()).toBe("Your refund was handed back");
  });

  it("is written once in the tree, like the card title", () => {
    // Bare, not quoted: a pattern carrying quotes only catches the copy written with them, so a
    // second copy in single quotes or in a template literal would pass. The reach of a guard must
    // not depend on how the next author types the string - which is the defect this cut exists to
    // prevent, one level up. The card title's scan is bare for the same reason.
    expect(filesMatching(/Your refund was handed back/, tsTree())).toEqual([
      "packages/utils/refund-copy.ts",
    ]);
  });

  it("does not put a provider claim over the cash message", () => {
    // The card title said "Your refund was issued" for cash too, over a sentence saying there
    // is nothing to wait for on a statement: two lines contradicting each other.
    const cash = buyerRefundCopy.refunded({ orderId: "o1", orderNumber: "ORD-1042", method: "cash" });
    expect(cash.title).toBe(refundedCashTitle());
    expect(cash.title).not.toMatch(/issued/i);
  });
});

describe("the unrecorded refund", () => {
  it("says only what the record shows, and promises no notification", () => {
    // Checked rather than assumed honest: the flag means the write that would record the refund
    // failed, so "has not been recorded on the order yet" is a fact the caller holds. The second
    // half says the team has to check it, which is a statement of necessity - it promises no
    // message and no outcome the calling path cannot see.
    const copy = buyerRefundCopy.refunded({ orderId: "o1", orderNumber: "ORD-1042", unrecorded: true });
    expect(copy.title).toBe("Your refund has not been recorded yet");
    expect(copy.message).toContain("has not been recorded on the order yet");
    expect(copy.message).not.toMatch(/we will|will tell you|issued/i);
  });
});
