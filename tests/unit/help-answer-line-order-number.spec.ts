// The answer line is a sentence the buyer reads and may paste back into search, so the order it
// names has to be the word search knows. It printed the six-character hex fragment, which the
// number arm cannot match and the hex arm refuses for anything that is not pure hex - so the
// platform wrote an identifier that finds nothing. The order page was fixed; this is the call
// site behind it.
import { helpAnswerLine } from "../../apps/order-service/src/utils/help-request-answer";
import { orderReferenceOf } from "@packages/utils/order-number";
import { orderNumberFromTerm } from "@packages/utils/order-number";

const ORDER_ID = "66f1a2b3c4d5e6f708091234";

describe("the line that answers a help request", () => {
  it("names the order by its number, which is what search can match", () => {
    const line = helpAnswerLine({
      orderId: ORDER_ID,
      orderNumber: "ORD-1045",
      type: "damaged",
      answer: "accept",
    });

    expect(line).toContain("ORD-1045");
    // Not the fragment it used to carry, in either direction.
    expect(line).not.toContain("091234");
    expect(line).not.toContain("#091234");

    // The whole point: the string in the sentence is one search resolves. The number arm takes
    // "ORD-1042", "ord1042" or "1042", so the printed number is read back out of the sentence
    // and asked of the same function the search asks.
    const printed = /order (ORD-\d+)/.exec(line)?.[1];
    expect(printed).toBe("ORD-1045");
    expect(orderNumberFromTerm(printed)).toBe("ORD-1045");
  });

  it("says the same thing when the seller declines", () => {
    const line = helpAnswerLine({
      orderId: ORDER_ID,
      orderNumber: "ORD-1045",
      type: "not_received",
      answer: "decline",
    });

    expect(line).toContain("declined to help");
    expect(line).toContain("ORD-1045");
    expect(orderNumberFromTerm(/order (ORD-\d+)/.exec(line)?.[1])).toBe("ORD-1045");
  });

  it("falls back to the fragment only when the caller holds no number, and says so", () => {
    // A row written before the column existed, or a fixture: the fallback is the old fragment
    // rather than a blank, and this is the shape that must not be chosen for a row that has a
    // number.
    expect(orderReferenceOf({ id: ORDER_ID })).toBe("#091234");
    expect(helpAnswerLine({ orderId: ORDER_ID, type: "damaged", answer: "accept" })).toContain(
      "#091234",
    );
    // And the fragment is what search cannot match, which is why the number is passed.
    expect(orderNumberFromTerm("#091234")).toBeNull();
  });
});
