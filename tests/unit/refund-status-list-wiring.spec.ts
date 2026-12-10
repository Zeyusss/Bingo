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
import { readFileSync } from "fs";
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

  it("keeps unverified in both case-decision holding-money lists", () => {
    // "another case on this order holds money". An unverified case holds a committed
    // refund like any other, so it counts; if it does not, a second case can decide and
    // release over it.
    const text = source("apps/order-service/src/utils/case-decision.ts");
    const lists = [...text.matchAll(/refundStatus:\s*\{\s*in:\s*\[([^\]]*)\]/g)].map((m) => m[1]);
    expect(lists.length).toBe(2);
    for (const list of lists) expect(list).toContain('"unverified"');
  });

  it("keeps unverified in the dispute stamp sweep", () => {
    const text = source("apps/order-service/src/utils/dispute-stamp-sweep.ts");
    const list = text.match(/refundStatus:\s*\{\s*in:\s*\[([^\]]*)\]/);
    expect(list).not.toBeNull();
    expect(list![1]).toContain('"unverified"');
  });
});
