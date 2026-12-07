// One waiting time, one place (from the review of the refund copy).
//
// "5 to 10 business days" was written twice: as REFUND_WAITING_TIME in
// apps/order-service/src/utils/buyer-refund-copy.ts, and as a literal inside the
// "refunded" sentence in packages/utils/refund-copy.ts - whose own header says
// the set of sentences lives in one place. Two copies of one promise is how "a
// few days" and "5 to 10 business days" ended up in the same product before, and
// a change to one would leave the order page and the order list disagreeing about
// the same refund.
//
// packages cannot import from apps, so the constant lives in packages and the
// order service re-exports it for its own callers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REFUND_WAITING_TIME, refundLineFor } from "../../packages/utils/refund-copy";
import { REFUND_WAITING_TIME as SERVICE_WAITING_TIME } from "../../apps/order-service/src/utils/buyer-refund-copy";

const root = join(__dirname, "..", "..");
const source = (file: string) => readFileSync(join(root, file), "utf8");

describe("the waiting time a refund promise names", () => {
  it("is one value, whichever module a caller imports it from", () => {
    expect(SERVICE_WAITING_TIME).toBe(REFUND_WAITING_TIME);
  });

  it("is the same string the order page's refunded sentence carries", () => {
    expect(refundLineFor("refunded")).toContain(REFUND_WAITING_TIME);
    expect(refundLineFor("refunded", "card")).toContain(REFUND_WAITING_TIME);
    // A cash refund is handed over, so it must not name a statement at all.
    expect(refundLineFor("refunded", "cash")).not.toContain(REFUND_WAITING_TIME);
  });

  it("is written once in the source, not retyped in either module", () => {
    const packagesFile = source("packages/utils/refund-copy.ts");
    const serviceFile = source("apps/order-service/src/utils/buyer-refund-copy.ts");
    const occurrences = (text: string) => text.split("5 to 10 business days").length - 1;
    expect(occurrences(packagesFile)).toBe(1);
    // The service keeps the words nowhere: it re-exports the constant.
    expect(occurrences(serviceFile)).toBe(0);
  });
});
