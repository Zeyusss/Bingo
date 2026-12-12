// The label a person reads out, and the two things it must never become: a key, or a number
// nobody can say.
import {
  ORDER_NUMBER_PREFIX,
  ORDER_NUMBER_START,
  formatOrderNumber,
  orderNumberOf,
  orderNumberFromTerm,
  orderReferenceOf,
} from "@packages/utils/order-number";

const HEX_ID = "64b7f0a1c2d3e4f5a6b7c8d9";

it("formats the number the way it is read out", () => {
  expect(formatOrderNumber(1042)).toBe("ORD-1042");
  expect(formatOrderNumber(ORDER_NUMBER_START)).toBe("ORD-1001");
  // No padding, no random suffix, no hash: the sequence is the whole of it, because a number
  // with a suffix is the thing that made the old id unsayable.
  expect(formatOrderNumber(100001)).toBe("ORD-100001");
  expect(ORDER_NUMBER_PREFIX).toBe("ORD");
});

describe("what a search term names", () => {
  it.each([
    ["ORD-1042", "ORD-1042"],
    ["ord-1042", "ORD-1042"],
    ["ORD1042", "ORD-1042"],
    ["ord 1042", "ORD-1042"],
    ["1042", "ORD-1042"],
    ["  ORD-1001  ", "ORD-1001"],
  ])("reads %s as %s", (term, expected) => {
    expect(orderNumberFromTerm(term)).toBe(expected);
  });

  it.each([
    ["", null],
    ["ORD-", null],
    ["ORD-1042-1", null],
    ["buyer@example.com", null],
    ["64b7f0a1c2d3e4f5a6b7c8d9", null],
    ["ORD-99999999999999999999", null],
  ])("reads %s as no number", (term, expected) => {
    expect(orderNumberFromTerm(term)).toBe(expected);
  });
});

describe("what a row prints", () => {
  it("prefers the number", () => {
    expect(orderNumberOf({ id: HEX_ID, orderNumber: "ORD-1042" })).toBe("ORD-1042");
    expect(orderReferenceOf({ id: HEX_ID, orderNumber: "ORD-1042" })).toBe("ORD-1042");
  });

  it("falls back to the old fragment for a row with no number, never to blank", () => {
    // A row written before the column existed, or one a fixture inserted. A heading that
    // renders "Order " with nothing after it is a screen that looks broken.
    expect(orderNumberOf({ id: HEX_ID })).toBeNull();
    expect(orderNumberOf({ id: HEX_ID, orderNumber: null })).toBeNull();
    expect(orderNumberOf({ id: HEX_ID, orderNumber: "" })).toBeNull();
    expect(orderReferenceOf({ id: HEX_ID })).toBe(`#${HEX_ID.slice(-6).toUpperCase()}`);
  });
});
