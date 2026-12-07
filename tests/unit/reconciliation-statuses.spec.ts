// The statuses an order can be stamped in, and the ones the clear action may
// complete from, were the same two strings written out in two files with
// nothing tying them together. A third status in the webhook's list would have
// left the clearer refusing every order stamped in it: the stamp visible, the
// button offered, and the only answer "no longer waiting to be completed".
//
// One constant now, imported by both. This spec pins the value and pins that
// both call sites use it rather than a fresh literal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  STAMPED_ORDER_STATUSES,
  stampedOrderStatuses,
} from "../../apps/order-service/src/utils/reconciliation-statuses";

const root = join(__dirname, "..", "..");
const source = (file: string) => readFileSync(join(root, file), "utf8");
const callCount = (text: string, needle: string) => text.split(needle).length - 1;

describe("the statuses a stamped order can be in", () => {
  it("is the pair the webhook keeps when it stamps an order it could not complete", () => {
    expect(stampedOrderStatuses().sort()).toEqual(["abandoned", "pending_payment"]);
    expect([...STAMPED_ORDER_STATUSES].sort()).toEqual(["abandoned", "pending_payment"]);
  });

  it("is a fresh array each time, so a caller cannot mutate the list for everyone", () => {
    const first = stampedOrderStatuses();
    first.push("Paid");
    expect(stampedOrderStatuses()).toEqual(["pending_payment", "abandoned"]);
  });

  it("is what the writer passes, at every place it passes a status list", () => {
    const writer = source("apps/order-service/src/controllers/order/orders.ts");
    // Three: the out-of-stock refund, the stranded-order read, and the coupon
    // refusal that refunds the session. The count is pinned so a new caller
    // cannot pass a hand-written list instead of this one.
    expect(callCount(writer, "stampedOrderStatuses()")).toBe(3);
  });

  it("is what the clearer claims the order from, so the two cannot drift", () => {
    const clearer = source("apps/order-service/src/controllers/order/reconciliation.ts");
    expect(callCount(clearer, "stampedOrderStatuses()")).toBe(1);
    expect(clearer).not.toMatch(/\["abandoned",\s*"pending_payment"\]/);
  });
});
