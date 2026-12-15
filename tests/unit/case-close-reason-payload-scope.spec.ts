// The structured close reason has one reader: the seller's order detail, and only after it has
// checked the order still records the loss that makes the sentence true. The case routes return
// whole case rows, so a column added to the model would otherwise ride out on the admin queue -
// and a case page would then say "closed after a chargeback" on a case whose order has since been
// reinstated or repriced, which is the false sentence the gate exists to prevent.
//
// This pins the queue's payload. The other three routes are pinned where their own harnesses
// already live: getCase in case-seller-read.spec.ts, openCase in case-open-claim.spec.ts.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { listCases } from "../../apps/order-service/src/controllers/order/cases";

// A real ObjectId string: `getCase` refuses an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the case.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findMany.mockResolvedValue([
    {
      id: "case-1",
      orderId: ORDER_ID,
      status: "open",
      refundStatus: "manual_settled",
      refundCloseReason: "chargeback_closed_without_payout",
    },
  ]);
  db.order_cases.count.mockResolvedValue(1);
  db.orders.findMany.mockResolvedValue([{ id: ORDER_ID, openCaseId: null }]);
});

it("does not hand the queue a case's recorded close reason", async () => {
  const res = makeRes();
  const next = jest.fn();

  await listCases({ query: {} } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  const row = res.json.mock.calls[0][0].cases[0];
  expect(row).not.toHaveProperty("refundCloseReason");
  // Everything else the queue draws from still travels: the row is projected, not emptied.
  expect(row).toMatchObject({ id: "case-1", orderId: ORDER_ID, status: "open", refundStatus: "manual_settled" });
  expect(row).toHaveProperty("heldByAnotherCaseId", null);
});
