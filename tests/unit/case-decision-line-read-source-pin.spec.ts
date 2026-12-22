// (source pin) The case decision reads an order's lines through the both-types reader.
//
// This is a source pin and it says so, because the assertion below holds the shape of a call
// rather than the behaviour it produces. The behaviour is pinned where it can be: the reader's
// own case (`tests/integration/order-items-both-id-types-live.spec.ts`) drives a real row of each
// type and states what the typed filter answers on the same data. What no case in this repository
// does is drive `decideCase` end to end, and the substitution at the call site is one line - so
// without this, a revert to `prisma.order_items.findMany({ where: { orderId } })` would compile,
// read no string-keyed line, and leave every suite green while a full refund on those orders was
// refused again.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

describe("the case decision's line read (source pin)", () => {
  const source = read("apps/order-service/src/utils/case-decision.ts");

  it("reads the lines through readOrderItemsEitherType, not a typed orderId filter", () => {
    expect(source).toContain("readOrderItemsEitherType(prisma, existing.orderId)");
  });

  it("holds no typed order_items read at all", () => {
    expect(source).not.toContain("order_items.findMany");
    expect(source).not.toContain("order_items.findFirst");
  });
});
