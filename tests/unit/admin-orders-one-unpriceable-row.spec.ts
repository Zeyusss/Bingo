// One row the admin list cannot price must not take the page down with it.
//
// The list prices every row in the handler: the money figures, the payment word, the caveat, the
// projection. A row whose shape the readers did not anticipate throws somewhere inside that, and
// before this guard the throw reached the handler's own catch and the operator paging the queue got
// a 500 - one bad order costing them the whole page, including the rows that priced fine.
//
// The guard returns the row NAMED rather than dropping it: its id, the reference, the shop and the
// buyer, and the step that failed. Every figure is null rather than zero, because `tookMoney: false`
// would say "no money was taken" about a row nobody managed to read.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

const logged: string[] = [];
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: (...args: any[]) => logged.push(args.map((arg) => String(arg)).join(" ")),
    debug: jest.fn(),
  }),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), count: jest.fn() },
  },
}));

// The real module, with one function under the case's control: the throw stands in for any shape a
// reader cannot price, which is the class this guard is for rather than one row that was found.
jest.mock("@packages/utils/order-money", () => {
  const actual = jest.requireActual("@packages/utils/order-money");
  return { __esModule: true, ...actual, orderMoneyOf: jest.fn(actual.orderMoneyOf) };
});

import prisma from "@packages/libs/prisma";
import { orderMoneyOf } from "@packages/utils/order-money";
import { getAdminOrders } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const priced = orderMoneyOf as unknown as jest.Mock;
const realMoney = jest.requireActual("@packages/utils/order-money");

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  orderNumber: `ORD-${id}`,
  status: "Paid",
  isDeleted: false,
  total: 300,
  paymentMethod: "Credit Card",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundStatus: null,
  refundUnattributedAt: null,
  items: [],
  user: { id: "user-1", name: "Buyer", email: "buyer@example.test" },
  shop: { id: "shop-1", name: "Shop" },
  ...over,
});

const run = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  await getAdminOrders({ query: { page: "1", limit: "10" } } as any, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  logged.length = 0;
  db.orders.count.mockResolvedValue(3);
  // Every row prices, except the ones a case makes throw.
  priced.mockImplementation((order: any) => realMoney.orderMoneyOf(order));
});

it("answers with every row when one of them cannot be priced, and names the one it could not", async () => {
  db.orders.findMany.mockResolvedValue([
    row("a1"),
    row("b2"),
    // A row whose fee was recorded, so the case can prove the priced rows still price: the other
    // two are paid orders with no fee on them, where null is the correct answer and not a symptom.
    row("c3", { platformFeeMinor: 3_000, platformFeeRecordedAt: new Date("2026-12-02T00:00:00Z") }),
  ]);
  priced.mockImplementation((order: any) => {
    if (order?.id === "b2") throw new Error("the projection could not be read");
    return realMoney.orderMoneyOf(order);
  });

  const { res, next } = await run();

  // The page answers, which is the whole property: one row is not the list.
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  const body = res.json.mock.calls[0][0];
  expect(body.orders).toHaveLength(3);

  // The row that could not be priced is still there, in its own place, and says who it is.
  const unpriced = body.orders[1];
  expect(unpriced.id).toBe("b2");
  expect(unpriced.orderNumber).toBe("ORD-b2");
  expect(unpriced.shop.name).toBe("Shop");
  expect(unpriced.user.name).toBe("Buyer");
  expect(unpriced.unpriced).toBe(true);
  expect(unpriced.unpricedStep).toBe("the money figures");

  // No figure is claimed for it - and `tookMoney` is null, not false, because false would say no
  // money was taken about a row nothing managed to read.
  expect(unpriced.platformFee).toBeNull();
  expect(unpriced.sellerEarning).toBeNull();
  expect(unpriced.tookMoney).toBeNull();
  expect(unpriced.feeRecorded).toBeNull();

  // The rows around it are priced exactly as before.
  expect(body.orders[0].unpriced).toBeUndefined();
  expect(body.orders[0].tookMoney).toBe(true);
  expect(typeof body.orders[2].platformFee).toBe("number");
  expect(typeof body.orders[2].sellerEarning).toBe("number");

  // And the log names the order, so a developer can find it from the row the operator reports.
  expect(logged.join("\n")).toContain("b2");
  expect(logged.join("\n")).toContain("the money figures");
});

it("names the payment word when that is the step that failed, not the figures", async () => {
  db.orders.findMany.mockResolvedValue([row("a1")]);
  // The figures price and the word does not: the marker has to move with the code, or every failure
  // reports the first step and the report is worth nothing.
  const refundStatus = require("@packages/utils/refund-status");
  const word = jest.spyOn(refundStatus, "refundWordInsteadOfPaid").mockImplementationOnce(() => {
    throw new Error("the word could not be read");
  });

  const { res, next } = await run();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  const body = res.json.mock.calls[0][0];
  expect(body.orders).toHaveLength(1);
  expect(body.orders[0].unpriced).toBe(true);
  expect(body.orders[0].unpricedStep).toBe("the payment word");
  word.mockRestore();
});

it("still answers when every row on the page cannot be priced", async () => {
  // The shape that used to be a 500 for the whole page. It is now a page of named rows, which is the
  // honest answer: the list was read, the pricing was not, and the operator can see which orders.
  db.orders.findMany.mockResolvedValue([row("a1"), row("b2"), row("c3")]);
  priced.mockImplementation(() => {
    throw new Error("no row here prices");
  });

  const { res, next } = await run();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  const body = res.json.mock.calls[0][0];
  expect(body.orders.map((order: any) => order.id)).toEqual(["a1", "b2", "c3"]);
  expect(body.orders.every((order: any) => order.unpriced === true)).toBe(true);
  expect(body.total).toBe(3);
});
