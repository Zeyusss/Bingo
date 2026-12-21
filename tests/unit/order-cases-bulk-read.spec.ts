// The bulk both-types read, and the arm selection that makes it safe to hand it a page of ids.
//
// The single-order reader can afford to fail closed on a malformed `$oid`; a drain that reads
// the cases for a whole session's orders cannot, because one bad id would take the read with it
// and the money would stay where it is. So the `$oid` arm is emitted only for ids that could be
// an ObjectId, and the string arm always. That selection is an assertion about ids, and this
// file is where it is checked rather than described.
import { readOrderCasesForOrders } from "@packages/utils/order-case-rows";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";

const HEX = "65f1c0ffee00000000000001";
const READABLE = "order-1";

const clientWith = (aggregateRaw: jest.Mock) =>
  ({ order_cases: { aggregateRaw } }) as unknown as Parameters<typeof readOrderCasesForOrders>[0];

/** The pipeline the reader actually sent, so the arms can be read off it. */
const pipelineOf = (aggregateRaw: jest.Mock) => aggregateRaw.mock.calls[0][0].pipeline as any[];

describe("the both-types match over many ids", () => {
  it("emits both arms for an id that could be an ObjectId", async () => {
    const aggregateRaw = jest.fn(async () => []);
    await readOrderCasesForOrders(clientWith(aggregateRaw), [HEX]);
    expect(pipelineOf(aggregateRaw)[0].$match.orderId.$in).toEqual([{ $oid: HEX }, HEX]);
  });

  it("emits only the string arm for an id that could never be an ObjectId", async () => {
    // The driver refuses a malformed `$oid` rather than matching nothing, so an arm for this id
    // would fail the whole read. It could not have matched a row either: no ObjectId is spelled
    // this way.
    const aggregateRaw = jest.fn(async () => []);
    await readOrderCasesForOrders(clientWith(aggregateRaw), [READABLE]);
    expect(pipelineOf(aggregateRaw)[0].$match.orderId.$in).toEqual([READABLE]);
  });

  it("keeps the selection per id when a page mixes the two", async () => {
    const aggregateRaw = jest.fn(async () => []);
    await readOrderCasesForOrders(clientWith(aggregateRaw), [HEX, READABLE, "not-hex-either"]);
    expect(pipelineOf(aggregateRaw)[0].$match.orderId.$in).toEqual([
      { $oid: HEX },
      HEX,
      READABLE,
      "not-hex-either",
    ]);
  });

  it("reads nothing, and sends no query, for an empty list", async () => {
    const aggregateRaw = jest.fn(async () => []);
    expect(await readOrderCasesForOrders(clientWith(aggregateRaw), [])).toEqual([]);
    expect(aggregateRaw).not.toHaveBeenCalled();
  });
});

describe("the rows it answers", () => {
  it("returns a row whose orderId is a plain string, and the one whose id is an ObjectId", async () => {
    const aggregateRaw = caseRowsAggregateRaw([
      { id: "case-typed", orderId: { $oid: HEX }, status: "open" },
      { id: "case-string", orderId: READABLE, status: "decided" },
    ]);
    const rows = await readOrderCasesForOrders(clientWith(aggregateRaw), [HEX, READABLE]);
    expect(rows.map((row) => row.id).sort()).toEqual(["case-string", "case-typed"]);
    expect(rows.map((row) => row.status).sort()).toEqual(["decided", "open"]);
  });

  it("parses the values the database encodes, so a caller can compare them", async () => {
    const aggregateRaw = caseRowsAggregateRaw([
      { id: "case-1", orderId: READABLE, status: "decided", decidedAt: "2026-12-03T09:00:00.000Z" },
    ]);
    const [row] = await readOrderCasesForOrders(clientWith(aggregateRaw), [READABLE]);
    expect(row.decidedAt).toBeInstanceOf(Date);
    expect(row.decidedAt.toISOString()).toBe("2026-12-03T09:00:00.000Z");
    expect(row._id).toBe("case-1");
  });

  it("treats a reply that is not a list as a failed read rather than no cases", async () => {
    const aggregateRaw = jest.fn(async () => ({ ok: 1 }));
    await expect(readOrderCasesForOrders(clientWith(aggregateRaw), [READABLE])).rejects.toThrow(
      /not a list of rows/,
    );
  });

  it("answers nothing for an order with no case, and does not invent one", async () => {
    const aggregateRaw = caseRowsAggregateRaw([]);
    expect(await readOrderCasesForOrders(clientWith(aggregateRaw), [READABLE])).toEqual([]);
  });
});
