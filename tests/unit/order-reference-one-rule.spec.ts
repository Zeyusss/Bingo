// One rule for how an order reads in a sentence, and the support answer is not a second copy of it.
//
// `orderRef` in help-request-answer.ts rebuilt the fallback itself: the number when the caller had
// one, and `#` plus six characters of the id when it did not. The buyer's page, the seller's
// screens and the admin's all read `orderReferenceOf`. Two implementations of one rule drift, and
// the drift is exactly what a buyer notices: a support answer naming "#EF2E3A" while the page they
// are looking at says "ORD-1042" is one order with two names, and the sentence is the one they may
// paste back into search - where the fragment matches nothing.
//
// So the case is not "the fallback produces a string". It is that the sentence and the page agree,
// for the three shapes a caller can hold: a number, a padded number, and no number at all.
import { orderReferenceOf } from "@packages/utils/order-number";
import { helpAnswerLine } from "../../apps/order-service/src/utils/help-request-answer";
import { buyerRefundCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";

const id = "ord_01HZX9ABCDEFGH";
const fragment = `#${id.slice(-6).toUpperCase()}`;

it("quotes a padded number as the number, at the one helper every sentence now reads", () => {
  // The rule used to live in `orderRef`, which trimmed the argument and then called this helper -
  // so the helper answered with whatever it was given and only one caller cleaned it. The trim
  // belongs where the number is decided, and this is the assertion that it is there.
  expect(orderReferenceOf({ id, orderNumber: "  ORD-1042  " })).toBe("ORD-1042");
});

it("prints a padded number trimmed in the answer line", () => {
  const line = helpAnswerLine({
    orderId: id,
    orderNumber: "  ORD-1042  ",
    type: "not_received",
    answer: "accept",
  });
  expect(line).toContain("order ORD-1042 (");
  expect(line).not.toContain("  ORD-1042");
});

it("prints a padded number trimmed on the buyer's refund line, which reads the helper directly", () => {
  // The surface the private trim never reached: this module calls `orderReferenceOf` itself, so a
  // padded number arrived in a buyer's sentence as " ORD-1042 " until the helper learned to trim.
  const { message } = buyerRefundCopy.refunded({ orderId: id, orderNumber: "  ORD-1042  " });
  expect(message).toContain("Order ORD-1042 was cancelled");
  expect(message).not.toContain("  ORD-1042");
});

it("still names the fragment when there is no number, at the helper and in the sentence", () => {
  for (const missing of [null, undefined, "", "   "]) {
    expect(orderReferenceOf({ id, orderNumber: missing as any })).toBe(fragment);
  }
  expect(
    helpAnswerLine({ orderId: id, orderNumber: null, type: "not_received", answer: "accept" }),
  ).toContain(`order ${fragment} (`);
});

// The agreement cases above cannot see a second implementation, because two copies of one rule
// agree until somebody edits one of them - which is how the copy got there and stayed. So the
// rule that there is ONE implementation is asserted directly: the file may not rebuild the
// fallback, and it must read the shared helper.
//
// The scan is exercised against fixtures on both sides, the way the create-site guard is, so a
// scan that stops matching reds this suite instead of quietly approving the file it was written
// to police.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const ANSWER_FILE = path.join(ROOT, "apps/order-service/src/utils/help-request-answer.ts");

/**
 * Why a source file does not carry a second copy of the reference rule.
 *
 * A PROPERTY, not a spelling. The first version of this scan looked for `slice(-6)` and the
 * refusal it earned was fair: `substring(id.length - 6)`, `substr(-6)` and `slice(id.length - 6)`
 * all say the same thing and all passed it. The file has no other reason to take a tail of a
 * string - it holds zero occurrences of `slice(`, `substring(` and `substr(` - so the class is
 * forbidden outright rather than one way of writing it.
 *
 * The second arm is a CALL, not an import. `!/orderReferenceOf/.test(source)` was satisfied by
 * the import line, so a file that imported the helper and never called it passed the check that
 * exists to make it call the helper.
 *
 * What this still cannot see: a tail taken some other way - a regex like `/....$/`, a
 * `padStart`, or a destructured `slice` called without a dot. The scan covers the three methods
 * JavaScript spells for this and the missing call; a reviewer should read the file for anything
 * stranger, and the file is 281 lines - the size of the reading the blind spot costs. The first
 * version of this comment said 90, which is what a reviewer who trusted it would have budgeted for.
 */
const secondCopy = (source: string): string | null => {
  if (/\.(slice|substring|substr)\s*\(/.test(source)) return "it computes a string tail of its own";
  if (!/\borderReferenceOf\s*\(/.test(source)) return "it does not call the shared helper";
  return null;
};

it("holds no second copy of the rule", () => {
  const source = fs.readFileSync(ANSWER_FILE, "utf8");
  expect(secondCopy(source)).toBeNull();
});

it("reds on every spelling of a tail, so the scan cannot pass by matching one", () => {
  // The three methods JavaScript spells for "the last six characters", each in a file that also
  // calls the helper - which is the shape that drifts, whether or not anything calls the copy yet.
  expect(secondCopy("orderReferenceOf(o); const f = (i) => `#${i.slice(-6)}`;")).toMatch(/tail/);
  expect(secondCopy("orderReferenceOf(o); const f = (i) => i.substring(i.length - 6);")).toMatch(/tail/);
  expect(secondCopy("orderReferenceOf(o); const f = (i) => i.substr(-6);")).toMatch(/tail/);
  expect(secondCopy("orderReferenceOf(o); const f = (i) => i.slice(i.length - 6);")).toMatch(/tail/);
});

it("reds on a file that imports the helper and never calls it", () => {
  // The arm the first version lacked: an import satisfies a name check, and a name is not a call.
  expect(secondCopy('import { orderReferenceOf } from "@packages/utils/order-number";')).toMatch(/call/);
  // And the shape the file has today passes: it calls the helper and takes no tail.
  expect(
    secondCopy(
      'import { orderReferenceOf } from "@packages/utils/order-number";\nexport const referenceFor = (id: string) => orderReferenceOf({ id });',
    ),
  ).toBeNull();
});
