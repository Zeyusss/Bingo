// `order_cases._id` holds two types on the live database, and the guard that finds them
// (`scripts/check-objectid-columns.mjs`) names the column for exactly that reason. A read that
// answers the ids one way and then reads the rows back with a typed `where: { id: { in } }`
// finds a string-keyed row and drops it again, so a case that exists reads as absent.
//
// The shape below is the one the database is known to hold: one row whose `_id` is an ObjectId
// and one whose `_id` is a plain string, on the same order. The typed read the function used to
// take is mocked the way the engine behaves - it answers only the row whose id is a 24-hex
// string - so a return to that read fails these cases rather than passing them.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { order_cases: { aggregateRaw: jest.fn(), findMany: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { findOrderCasesWithStatus } from "../../apps/order-service/src/utils/order-support";

const typedId = "65f1c0ffee00000000000001";
const stringId = "case-written-by-a-script";

const typedRow = {
  _id: { $oid: typedId },
  orderId: "o1",
  status: "open",
  openedAt: { $date: "2026-12-20T10:00:00.000Z" },
};
const stringRow = {
  _id: stringId,
  orderId: "o1",
  status: "awaiting_seller",
  openedAt: { $date: "2026-12-20T09:00:00.000Z" },
};

const client = prisma as unknown as {
  order_cases: { aggregateRaw: jest.Mock; findMany: jest.Mock };
};

beforeEach(() => {
  jest.clearAllMocks();
  client.order_cases.aggregateRaw.mockResolvedValue([typedRow, stringRow]);
  // What the typed `where: { id: { in: ids } }` answers on this data: the ObjectId row, and
  // nothing for the string one, which is the defect.
  client.order_cases.findMany.mockResolvedValue([
    { id: typedId, orderId: "o1", status: "open", openedAt: new Date("2026-12-20T10:00:00.000Z") },
  ]);
});

it("returns a case whose own id is a plain string, not just the typed one", async () => {
  const rows = await findOrderCasesWithStatus("o1", ["open", "awaiting_seller"]);
  expect(rows.map((row: any) => row.id).sort()).toEqual([stringId, typedId].sort());
});

it("does not read the rows back through the typed id filter at all", async () => {
  await findOrderCasesWithStatus("o1", ["open"]);
  expect(client.order_cases.findMany).not.toHaveBeenCalled();
});

it("answers the typed row in the shape the typed read would have answered", async () => {
  const rows = await findOrderCasesWithStatus("o1", ["open"]);
  expect(rows).toHaveLength(1);
  const [row] = rows as any[];
  expect(row.id).toBe(typedId);
  expect(row.openedAt).toBeInstanceOf(Date);
  expect(row.openedAt.toISOString()).toBe("2026-12-20T10:00:00.000Z");
});

it("filters by status over the rows it read", async () => {
  const open = await findOrderCasesWithStatus("o1", ["open"]);
  expect(open.map((row: any) => row.id)).toEqual([typedId]);
  const awaiting = await findOrderCasesWithStatus("o1", ["awaiting_seller"]);
  expect(awaiting.map((row: any) => row.id)).toEqual([stringId]);
  expect(await findOrderCasesWithStatus("o1", ["decided"])).toEqual([]);
});

it("answers nothing for an order with no cases, and does not read a second time", async () => {
  client.order_cases.aggregateRaw.mockResolvedValue(null);
  expect(await findOrderCasesWithStatus("o1", ["open"])).toEqual([]);
  expect(client.order_cases.findMany).not.toHaveBeenCalled();
});

it("treats a reply that is not a list as a failed read rather than no cases", async () => {
  client.order_cases.aggregateRaw.mockResolvedValue({ n: 1 });
  await expect(findOrderCasesWithStatus("o1", ["open"])).rejects.toThrow(/not a list of rows/);
});
