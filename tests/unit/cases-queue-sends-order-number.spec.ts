// The cases queue sends the order's number, so the screen can name a case the way the buyer's
// page names the order.
//
// This is the half that was missing. `cases/page.tsx` has read `row.orderNumber` since the
// order-number cut landed, and `listCases` - the handler behind `GET /order/api/cases`, which is
// what the page calls - selected only `{ id: true, openCaseId: true }` from the order and then
// returned the case rows projected. So the field the screen read was never on the wire: every row
// fell back to six characters of the id, and the page's own spec could not see it, because that
// spec mocks axios and hands the page a number. A screen spec proves the screen reads a field; it
// cannot prove the field exists.
//
// Two halves, for the reason the reconciliation queue's spec has two: the SELECT (what the query
// asks the order for) and the RESPONSE (what the route hands back). A select without the column
// leaves the screen holding an id, and a row selected and then dropped on the way out is the same
// defect one step later. The order read is deliberately narrow - it exists for the freeze mark -
// so a later hand trimming it back would take this column with it.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { listCases } from "../../apps/order-service/src/controllers/order/cases";

// A real ObjectId string: the case routes refuse an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the payload.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const answer = async (order: Record<string, any> = { id: ORDER_ID, openCaseId: null, orderNumber: "ORD-1042" }) => {
  db.order_cases.findMany.mockResolvedValue([{ id: "case-1", orderId: ORDER_ID, status: "open" }]);
  db.order_cases.count.mockResolvedValue(1);
  db.orders.findMany.mockResolvedValue([order]);
  const res = makeRes();
  await listCases({ query: {} } as any, res, jest.fn());
  return res;
};

afterEach(() => jest.clearAllMocks());

it("asks the order for the number, so a narrower select cannot take it away", async () => {
  await answer();
  const select = db.orders.findMany.mock.calls[0][0].select;
  expect(select.orderNumber).toBe(true);
});

it("hands the number to the screen, because a selected column the route drops names nothing", async () => {
  const res = await answer();
  expect(res.status).toHaveBeenCalledWith(200);
  const row = res.json.mock.calls[0][0].cases[0];
  expect(row.orderNumber).toBe("ORD-1042");
  // The rest of the row still travels: the projection is not emptied by the addition.
  expect(row).toMatchObject({ id: "case-1", orderId: ORDER_ID, heldByAnotherCaseId: null });
});

it("says null, not a fragment, on an order written before the numbers existed", async () => {
  const res = await answer({ id: ORDER_ID, openCaseId: null, orderNumber: null });
  const row = res.json.mock.calls[0][0].cases[0];
  expect(row.orderNumber).toBeNull();
});
