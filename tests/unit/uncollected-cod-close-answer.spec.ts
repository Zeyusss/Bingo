// One rule, two readers: the close route and the seller's button.
//
// The route refuses an order it may not close and the seller's screen hides the button on the
// same rows. Two implementations of that would drift in both directions - a button on a row the
// route answers 409 for, and no button on a row the route would have accepted - so the rule lives
// in one module and this case pins its answers, including the label test: the route accepts
// "COD" and "Cash-on-Delivery" because `isCashOnDelivery` is a pattern, and a page comparing the
// label to one canonical string would hide the button on exactly those old-label orders.
import {
  isUncollectedCodShape,
  uncollectedCodCloseAnswer,
  uncollectedCodCloseRefusal,
} from "../../apps/order-service/src/utils/uncollected-cod-close";

const waiting = (over: Record<string, any> = {}) => ({
  status: "Pending",
  deliveryStatus: "Delivered",
  paymentMethod: "Cash on Delivery",
  refundStatus: null,
  deliveryDisputedAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  cashRemittedAt: null,
  ...over,
});

describe("the shape the door is for", () => {
  it("is a cash order, delivered, still waiting on the cash", () => {
    expect(isUncollectedCodShape(waiting())).toBe(true);
  });

  it("is not any other order, and those are not explained to a seller", () => {
    // A card order, a parcel that has not arrived, and an order that has moved on: the page
    // says nothing about a door for any of them, because there is nothing for the seller to do.
    for (const row of [
      waiting({ paymentMethod: "Credit Card" }),
      waiting({ deliveryStatus: "Shipped" }),
      waiting({ status: "Paid" }),
      waiting({ status: "Cancelled" }),
    ]) {
      expect(isUncollectedCodShape(row)).toBe(false);
      expect(uncollectedCodCloseAnswer(row)).toEqual({ kind: "not_this_shape" });
    }
  });

  it("accepts every label the route's own pattern accepts", () => {
    // The reason the button reads a predicate and not a string: these are the same order to the
    // route, and a page comparing "Cash on Delivery" would hide the button on three of them.
    for (const label of ["Cash on Delivery", "Cash on delivery", "Cash-on-Delivery", "COD", "cod"]) {
      expect(uncollectedCodCloseAnswer(waiting({ paymentMethod: label }))).toEqual({ kind: "available" });
    }
  });
});

describe("the refusals, and what the page is told", () => {
  it("says nothing to the seller about a row that is not the shape, and refuses it as a bad request", () => {
    const card = uncollectedCodCloseRefusal(waiting({ paymentMethod: "Credit Card" }));
    expect(card?.status).toBe(400);
    const notDelivered = uncollectedCodCloseRefusal(waiting({ deliveryStatus: "Shipped" }));
    expect(notDelivered?.status).toBe(400);
  });

  it("hands the seller the sentence that explains a shut door, and the route the same one", () => {
    // Every row here is still the shape and still refused: the four states a seller can see and
    // ask about. A row that has moved on (`status: "Paid"`) is refused too, and the page says
    // nothing about it - there is no door left to explain, which the shape case above pins.
    const rows = [
      { refundStatus: "pending" },
      { deliveryDisputedAt: new Date("2026-12-11T09:00:00Z") },
      { fundsFrozenAt: new Date("2026-12-11T09:00:00Z") },
      { openCaseId: "case-1" },
      { cashRemittedAt: new Date("2026-12-09T10:00:00Z") },
    ];
    for (const over of rows) {
      const row = waiting(over);
      const refusal = uncollectedCodCloseRefusal(row);
      expect(refusal?.status).toBe(409);
      const answer = uncollectedCodCloseAnswer(row);
      expect(answer.kind).toBe("blocked");
      // The page prints the route's own words: one sentence, not two versions of it.
      expect(answer.kind === "blocked" ? answer.message : "").toBe(refusal?.message);
    }
  });

  it("names the recorded day in the marketplace's calendar, not UTC's", () => {
    // 22:30 UTC on the 9th is 00:30 on the 10th in Cairo, and the seller's money record says the
    // day the cash was recorded where they are.
    const refusal = uncollectedCodCloseRefusal(
      waiting({ cashRemittedAt: new Date("2026-12-09T22:30:00Z") })
    );
    expect(refusal?.message).toContain("recorded on 10 Dec 2026");
    expect(refusal?.message).toContain("waiting on the confirmation, not on the cash");
  });
});
