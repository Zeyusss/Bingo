/**
 * The lists that name refund statuses, and the one value each of them has to carry.
 *
 * A status outside a list does not fail loudly - it silently changes a population, and
 * the populations here decide what a seller may withdraw and what a person may decide.
 * `unverified` was missing from four of them at once, which is how a committed refund
 * whose provider answer had not been read ended up releasing a hold.
 *
 * This is a wiring pin, not a behaviour proof: the behaviour is proved where the money
 * is computed (`refund-unverified-reservation-hold.spec.ts`). What this file adds is
 * that a *new* list cannot be written without someone noticing it left the value out.
 * The regexes read the source on purpose - a list written inline in a Prisma `where` has
 * no export to import, and the alternative is that the next one is found by a reviewer
 * reading a diff.
 */
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { readFileSync } from "fs";
import { hasRefundOnRecord } from "../../apps/order-service/src/utils/order-expiry-decision";
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import { REFUND_STATES } from "@packages/utils/refund-copy";
import { adminRefundStateWord } from "../../apps/admin-ui/src/utils/order-refund-state";
import { join } from "path";

const source = (relative: string) =>
  readFileSync(join(__dirname, "..", "..", relative), "utf8");

describe("every list that enumerates refund statuses", () => {
  it("keeps unverified in the seller wallet's reservation hold", () => {
    const text = source("packages/utils/seller-ledger.ts");
    const list = text.match(/RESERVATION_REFUND_STATES = \[([^\]]*)\]/);
    expect(list).not.toBeNull();
    expect(list![1]).toContain('"unverified"');
  });

  it("keeps unverified in every case-decision holding-money list", () => {
    // "another case on this order holds money". An unverified case holds a committed
    // refund like any other, so it counts; if it does not, a second case can decide and
    // release over it.
    // One constant now, not three inline copies: the settle, the close and the rearmed
    // compare-and-set all read RESERVATION_HOLDING_REFUND_STATUSES, so the value lives once
    // and this file reads it where it lives.
    const release = source("apps/order-service/src/utils/case-release.ts");
    const constant = release.match(/RESERVATION_HOLDING_REFUND_STATUSES = \[([^\]]*)\]/);
    expect(constant).not.toBeNull();
    expect(constant![1]).toContain('"unverified"');
    // And case-decision.ts spells no list of its own any more, so a fourth copy cannot
    // appear there without this failing.
    const decision = source("apps/order-service/src/utils/case-decision.ts");
    expect([...decision.matchAll(/refundStatus:\s*\{\s*in:\s*\[([^\]]*)\]/g)]).toHaveLength(0);
  });

  it("keeps unverified in the dispute stamp sweep", () => {
    const text = source("apps/order-service/src/utils/dispute-stamp-sweep.ts");
    const list = text.match(/refundStatus:\s*\{\s*in:\s*\[([^\]]*)\]/);
    expect(list).not.toBeNull();
    expect(list![1]).toContain('"unverified"');
  });

  it("keeps the decided-refund list to the values the writers put on the column, plus the case state the answer needs", () => {
    // A committed refund whose provider answer is missing is still a decision. Outside
    // this list `hasRefundOnRecord` answers false for it, which lets a person record
    // "nothing was taken" over money that may already be back; inside it, the case-clear
    // promotion stops promoting the row, which is right because the sweep is still asking
    // the provider. Pinned whole rather than by substring, because both of those follow
    // from the exact contents.
    // `manual_settled` is the one value no writer puts on `orders.refundStatus`: it is a case
    // state, and it is here because the question these readers ask is "is a refund on the
    // record", not "what does the column say". It used to be answered by a special case in
    // `hasRefundOnRecord`, which is a list plus an exception for one word - and the word alone
    // cannot say who paid, because two of its three writers paid nobody. The ledger answers
    // that, and every reader that needs the payer consults it (`ledgerNamesAPayer`).
    expect([...REFUND_DECIDED_STATES]).toEqual([
      "pending",
      "manual",
      "manual_pending",
      "manual_settled",
      "refunded",
      "disputed",
      "unverified",
    ]);
  });

  it("keeps unverified in the expiry decision's in-flight list", () => {
    const text = source("apps/order-service/src/utils/order-expiry-decision.ts");
    // The declaration now carries its type (`readonly RefundState[]`), so the pattern allows for
    // it: the wiring this pins is the contents of the list, not its annotation.
    const list = text.match(/REFUND_IN_FLIGHT_STATUSES[^=]*= \[([^\]]*)\]/);
    expect(list).not.toBeNull();
    expect(list![1]).toContain('"unverified"');
  });

  it("keeps unverified in the four chargeback guards that name manual_pending", () => {
    // The dispute handler must not overwrite a refund that is owed: overwriting it loses
    // the row the settle sweep is asking the provider about, and the question is then
    // never answered. Every guard in this file that names `manual_pending` names the
    // same population, so each of them has to name `unverified` too.
    // Three of these guards and the set they feed no longer live in orders.ts: the stamp,
    // the refund-state write and the settled-or-owed set moved into
    // utils/chargeback-order-writes.ts when a repair run began calling the same writes,
    // and the handler now imports the set instead of holding a copy. Both files are read
    // because the population is one population - a list that stops carrying `unverified`
    // in the moved copy is the same defect in a place this pin would otherwise not look.
    const text = [
      source("apps/order-service/src/controllers/order/orders.ts"),
      source("apps/order-service/src/utils/chargeback-order-writes.ts"),
    ].join("\n");
    const notInLists = [...text.matchAll(/refundStatus:\s*\{\s*notIn:\s*\[([^\]]*)\]/g)]
      .map((m) => m[1])
      .filter((list) => list.includes('"manual_pending"'));
    const setLists = [...text.matchAll(/new Set\(\[([^\]]*)\]\)/g)]
      .map((m) => m[1])
      .filter((list) => list.includes('"manual_pending"'));
    // Two, not three: the dispute guard's list is no longer written out in this file. It
    // spreads `DISPUTE_SETTLED_OR_OWED_STATES`, so the words it carries are the set's, and the
    // assertion below is what keeps that true - a literal creeping back in is caught here
    // rather than only by the case that compares the guard to the set.
    // One literal now, not two: the partial-refund promotion stopped writing its list out
    // and passes the shared one instead, because the write that moves the figure under it
    // has to carry the same exclusion (row 888). The list it passes is pinned below.
    expect(notInLists.length).toBe(1);
    expect(setLists.length).toBe(1);
    expect(text).toMatch(/refundStatus:\s*\{\s*notIn:\s*\[\.\.\.DISPUTE_SETTLED_OR_OWED_STATES\]/);
    for (const list of [...notInLists, ...setLists]) expect(list).toContain('"unverified"');
    // The two allocation lists moved into named constants so one write cannot drift from
    // the other. The figure list names the population; the promotion's list is that list
    // plus "refunded", so a state dropped from one is dropped from both.
    const figureList = text.match(/const REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER = \[([^\]]*)\]/);
    expect(figureList).not.toBeNull();
    expect(figureList![1]).toContain('"manual_pending"');
    expect(figureList![1]).toContain('"unverified"');
    expect(text).toMatch(
      /const REFUND_PROMOTION_OWNED_BY_ANOTHER_WRITER = \[\s*"refunded",\s*\.\.\.REFUND_FIGURE_OWNED_BY_ANOTHER_WRITER,?\s*\]/,
    );
  });

  it("keeps unverified in the admin screen's label list, which is now the shared one", () => {
    // `refundLabelFor` has a word for it. Without it in this list the admin screen prints
    // the raw token, which is the same failure as a chip that retypes its classes.
    //
    // The list used to be written out in order-refund-state.ts and this pin read that
    // literal. It is the copy module's own runtime list now - one vocabulary for the buyer's
    // sentence and the admin's word - so the pin follows it: the util must import the shared
    // list rather than keep a second copy that can drift, and the shared list must carry the
    // value. Both halves are asserted, because "the import is there" alone would pass while
    // the imported list lost the state.
    const text = source("apps/admin-ui/src/utils/order-refund-state.ts");
    expect(text).toMatch(/import\s*\{[^}]*\bREFUND_STATES\b[^}]*\}\s*from\s*"@packages\/utils\/refund-copy"/);
    expect(text).not.toMatch(/REFUND_STATES:\s*readonly RefundState\[\]\s*=/);
    // And that the predicate is derived from the imported list rather than from anything
    // else: this is what makes the guard and the read share one vocabulary.
    expect(text).toMatch(/const isRefundState[\s\S]{0,120}?REFUND_STATES[\s\S]{0,40}?\.includes\(/);
    expect([...REFUND_STATES]).toContain("unverified");
    // And the behaviour the list exists for, so this is not a pin on import text alone.
    expect(adminRefundStateWord("unverified")).toBe("Checking your refund");
  });
});

// What the widened lists actually answer, rather than only that they were written.
describe("the readers the lists feed", () => {
  it("records an unverified refund as a refund on the record", () => {
    // The double-refund shape: a person recording "nothing was taken" on an order whose
    // refund was committed and may already be back.
    expect(hasRefundOnRecord({ refundStatus: "unverified", refundedMinor: 45000 })).toBe(true);
    expect(hasRefundOnRecord({ refundStatus: "unverified", refundedMinor: null })).toBe(true);
    // And the states that are not a refund decision still answer no.
    expect(hasRefundOnRecord({ refundStatus: "failed", refundedMinor: null })).toBe(false);
  });

  it("gives an unverified refund the admin screen's word instead of the raw token", () => {
    expect(adminRefundStateWord("unverified")).toBe("Checking your refund");
    // A value nobody wrote copy for is still printed, so the screen is never silent.
    expect(adminRefundStateWord("some_new_state")).toBe("some_new_state");
  });
});
