// The pin builder every refund claim runs through, and the shapes it used to coerce.
//
// `Math.round(Number(value))` turns `{ increment: 1 }` and `"abc"` into NaN, and a pin of NaN
// matches nothing - so a claim built from a bad figure refuses every write under it and answers
// `conflict`, with nothing saying the pin was the problem. The increment form is what this tree
// writes (`order-refund-record.ts` raises the marker with one), so the refusal is a test on the
// shape rather than on the value.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {}, order_events: {}, ledger_entries: {} } }));

import { sameNumberAsRead } from "../../apps/order-service/src/utils/order-refund-record";
import { unset } from "@packages/libs/mongo/unset";

describe("a pin on the figure a request read", () => {
  it("keeps a finite figure, rounded, as a plain term", () => {
    expect(sameNumberAsRead("refundedMinor", 20000)).toEqual({ refundedMinor: 20000 });
    expect(sameNumberAsRead("refundedMinor", 20000.4)).toEqual({ refundedMinor: 20000 });
  });

  it("answers the absent arm for a figure that was absent, rather than pinning zero", () => {
    // Absent and 0 price the same and match differently, which is the whole reason this arm exists.
    expect(sameNumberAsRead("refundedMinor", null)).toEqual(unset("refundedMinor"));
    expect(sameNumberAsRead("refundedMinor", undefined)).toEqual(unset("refundedMinor"));
  });

  it.each([
    ["an operator object", { increment: 1 }],
    ["a set operator", { set: 5 }],
    ["a string", "abc"],
    ["a numeric string", "20000"],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["a boolean", true],
  ])("refuses %s by name rather than pinning NaN", (_label, value) => {
    expect(() => sameNumberAsRead("refundedMinor", value as any)).toThrow(
      /sameNumberAsRead\(refundedMinor\): a pin has to be a finite number/,
    );
  });

  it("names the field it refused, so a caller with several pins can see which one", () => {
    expect(() => sameNumberAsRead("refundSettledMinor", { increment: 1 } as any)).toThrow(/refundSettledMinor/);
  });
});
