// Row 3446: three copies of `Math.round(Number(total ?? 0) * 100)` priced an absent total as zero,
// and one of them wore the fixed helper's name.
//
// `Number(null)` is 0, so the null an order's total can carry on a legacy row became "this order
// charged nothing" - a claim about money made from a read that carried none. The screen had
// already been fixed (`orderTotalMinorOf`, which answers NaN for anything it cannot price); the
// service copy and the seller ledger's copy had not, and `case-decision.ts` imported the service
// copy under the fixed name, so a grep for the fix found an unfixed function inside a money
// decision.
//
// These are the assertions that keep the three from parting again: one definition, the same answer
// on absence, and the ledger's own arm still returning a figure rather than a NaN.
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";
import { chargebackShareMinorOf } from "@packages/utils/seller-ledger";
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

describe("an absent total is not a total of zero", () => {
  it("answers NaN for every absence, and the figure for everything it can price", () => {
    for (const absent of [null, undefined, "", Number.NaN, "abc"] as unknown[]) {
      expect(orderTotalMinorOf(absent)).toBeNaN();
    }
    expect(orderTotalMinorOf(500)).toBe(50000);
    expect(orderTotalMinorOf("12.5")).toBe(1250);
    expect(orderTotalMinorOf(0)).toBe(0);
  });

  it("is one definition, and no file carries the old expression under a second name", () => {
    // The service's name is the shared function rather than a second expression, and the alias
    // `case-decision.ts` used to import is gone: a grep for the fixed name can no longer land on
    // the unfixed copy inside a money decision.
    const service = read("apps/order-service/src/utils/order-refund-record.ts");
    expect(service).toContain("export const orderTotalMinor = orderTotalMinorOf;");
    // The old definition is gone; the comment above the alias quotes it, so the assertion is on
    // the definition rather than on the string.
    expect(service).not.toContain("const orderTotalMinor = (total");

    const decision = read("apps/order-service/src/utils/case-decision.ts");
    expect(decision).toContain(
      'import { orderTotalMinorOf } from "@packages/utils/order-total-minor";'
    );
    expect(decision).not.toContain("orderTotalMinor as orderTotalMinorOf");

    // The ledger reads the shared helper rather than its own `Math.max(0, ...)` of the same
    // expression, and its fallback arm names the absence instead of pricing it at zero.
    const ledger = read("packages/utils/seller-ledger.ts");
    expect(ledger).toContain("orderTotalMinorOf(input.orderTotal)");
    expect(ledger).not.toContain("Number(input.orderTotal ?? 0) * 100");
    expect(ledger).toContain("!(orderTotalMinor > 0)");
  });

  it("leaves the ledger's apportionment a figure, never a NaN, when the total is absent", () => {
    // The ledger's fallback arm is unchanged: with no total to apportion against, the loss is
    // charged to this order alone. What changed is that the absence is named rather than turned
    // into a 0 and then read as a cap.
    const share = chargebackShareMinorOf({
      orderId: "ord_1",
      orderTotal: null,
      providerAmountMinor: 2500,
      paymentOrders: [
        { id: "ord_1", total: null },
        { id: "ord_2", total: 100 },
      ],
    });
    expect(Number.isFinite(share as number)).toBe(true);
    expect(share).toBe(2500);

    // The same input with a real total still apportions against the payment's own split.
    const apportioned = chargebackShareMinorOf({
      orderId: "ord_1",
      orderTotal: 100,
      providerAmountMinor: 3000,
      paymentOrders: [
        { id: "ord_1", total: 100 },
        { id: "ord_2", total: 200 },
      ],
    });
    expect(apportioned).toBe(1000);
  });

  it("reads the money decision's own arm, so flipping it to `>= 0` reds this case", () => {
    // The first version of this case built its own `total > 0` predicate and called the helper,
    // which pinned the helper's answers and never touched `case-decision.ts`: flipping all three
    // of that file's sites to `>= 0` left it green. It reads the file now. `> 0` is what keeps an
    // absent total (NaN, and a zero before it) from marking a refund "full"; `>= 0` would turn
    // that arm on for both, which is a decision changing under a fix that claims to change none.
    const decision = read("apps/order-service/src/utils/case-decision.ts");
    const strict = decision.match(/orderTotalMinorOf\(order\.total\) > 0/g) ?? [];
    // Four sites since the lost-race recovery began appending the refund to the order's log: the
    // three the decision already had, and the recovery's append, which reads `full` off the same
    // running total and off nothing else. The count is the census, not a copy of any one arm - a
    // fifth site without a line here is a change somebody has to look at, and flipping any of the
    // four to `>= 0` still reds the assertion below.
    expect(strict).toHaveLength(4);
    expect(decision).not.toContain("orderTotalMinorOf(order.total) >= 0");

    // And the helper's own answer for each input, so the arithmetic the arm rests on is in the
    // same file as the arm: false for an absent total, false for a zero, true for a real one.
    const arm = (total: unknown) => orderTotalMinorOf(total) > 0;
    expect(arm(null)).toBe(false);
    expect(arm(0)).toBe(false);
    expect(arm(487)).toBe(true);
  });
});
