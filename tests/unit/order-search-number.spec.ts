// What a support agent can type into the seller's order search and the seller's payments
// search, now that orders carry a short number.
//
// The number is what a buyer reads out, so it is the term support is handed most often -
// "ORD-1042" or just "1042". The hex prefix arm stays, because the admin screens still print
// and accept the id and a person may paste one. The two arms are spread into an OR by both
// callers, so a term that could be either answers with both candidates rather than guessing.
import { orderIdSearchClause } from "../../apps/order-service/src/utils/order-list-filters";

const HEX = "64b7f0a1c2d3e4f5a6b7c8d9";

it("finds an order by the number a buyer reads out", () => {
  expect(orderIdSearchClause("ORD-1042")).toEqual([{ orderNumber: "ORD-1042" }]);
  expect(orderIdSearchClause("ord-1042")).toEqual([{ orderNumber: "ORD-1042" }]);
  expect(orderIdSearchClause("  ORD-1042 ")).toEqual([{ orderNumber: "ORD-1042" }]);
});

it("finds it from the digits alone", () => {
  // Four digits is shorter than the hex arm's six-character minimum, so this term used to
  // match nothing at all.
  expect(orderIdSearchClause("1042")).toEqual([{ orderNumber: "ORD-1042" }]);
});

it("still finds an order by a hex prefix, and by the whole id", () => {
  expect(orderIdSearchClause(HEX)).toEqual([{ id: HEX }]);
  const prefix = orderIdSearchClause(HEX.slice(0, 6));
  expect(prefix).toHaveLength(1);
  // The high end is the prefix with its last digit bumped: "64b7f0" ends the range at "64b7f1".
  expect(prefix[0].id).toEqual({
    gte: "64b7f0000000000000000000",
    lt: "64b7f1000000000000000000",
  });
});

it("answers a term that could be either with both, rather than picking one", () => {
  // Six digits is a plausible number AND a plausible hex prefix. Both arms are narrow, and the
  // caller ORs them, so the search returns two candidates instead of a guess.
  expect(orderIdSearchClause("100042")).toEqual([
    { orderNumber: "ORD-100042" },
    {
      id: {
        gte: "100042000000000000000000",
        lt: "100043000000000000000000",
      },
    },
  ]);
});

it("gives no order arm for a term that names no order", () => {
  expect(orderIdSearchClause("buyer@example.com")).toEqual([]);
  expect(orderIdSearchClause("Nour")).toEqual([]);
  expect(orderIdSearchClause("ORD-")).toEqual([]);
  expect(orderIdSearchClause("")).toEqual([]);
  // A 24-character term that is not hex is not an id and cannot be one.
  expect(orderIdSearchClause("zzzzzzzzzzzzzzzzzzzzzzzz")).toEqual([]);
});

it("finds an order by the reference the seller's table prints, whatever shape it is", () => {
  // Row 3783. The table prints the row's own label, and a label that is not ORD-<digits>
  // produced no clause at all - the number arm parses a sequence and rebuilds it, and the hex
  // arm needs six or more hex characters - so the seller's search answered "no orders found"
  // for the one identifier on the screen.
  expect(orderIdSearchClause("ORD-MIZAN-mxzu631a")).toEqual([
    { orderNumber: { equals: "ORD-MIZAN-mxzu631a", mode: "insensitive" } },
  ]);
  expect(orderIdSearchClause("  ord-mizan-mxzu631a ")).toEqual([
    { orderNumber: { equals: "ord-mizan-mxzu631a", mode: "insensitive" } },
  ]);
  // A number still takes the number arm, once, and not the literal arm beside it.
  expect(orderIdSearchClause("ORD-1042")).toEqual([{ orderNumber: "ORD-1042" }]);
  expect(orderIdSearchClause("1042")).toEqual([{ orderNumber: "ORD-1042" }]);
});
