// A case exists and the buyer's screen says it does not.
//
// `order_cases.orderId` is declared `@db.ObjectId`, so a typed Prisma filter casts the value
// to an ObjectId and a row holding a plain string can never match it. Six live rows hold a
// string - all six of them the buyer's own live orders - and `getCase` filtered on exactly
// that column, so it answered "No case is open for this order." about cases that exist.
//
// The id is now asked for in the database's own types, the way readAnyOrderCase already asks
// it, and the typed read that follows is by `_id`, which is an ObjectId in every row.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";

const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  helpRequestId: "64d2e3f4a5b6c7d8e9f0a1b2",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "awaiting_seller",
  openedAt: new Date("2026-12-10T10:00:00Z"),
  photos: null,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const read = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getCase({ params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockResolvedValue({ ...theCase });
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  db.orders.findUnique.mockResolvedValue(null);
});

it("finds a case whose orderId is a plain string, and answers it", async () => {
  const { res, next, body } = await read();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(body.case.id).toBe(CASE_ID);
});

it("asks the id question against both types the column holds, not one", async () => {
  // The line that makes the six rows readable. A pipeline that carries only `{ $oid }` is
  // the typed filter again in a different syntax, and it misses exactly the same rows.
  await read();

  const [call] = db.order_cases.aggregateRaw.mock.calls[0];
  const match = call.pipeline.find((stage: any) => stage.$match);
  expect(match.$match.orderId.$in).toEqual([{ $oid: ORDER_ID }, ORDER_ID]);
});

it("reads the row by its own id, which is an ObjectId in every row", async () => {
  await read();

  const [call] = db.order_cases.findFirst.mock.calls[0];
  expect(call.where).toEqual({ id: CASE_ID });
});

it("still answers 404 when the id question finds nothing", async () => {
  db.order_cases.aggregateRaw.mockResolvedValue([]);

  const { res, body } = await read();

  expect(res.status).toHaveBeenCalledWith(404);
  expect(body.message).toBe("No case is open for this order.");
  expect(db.order_cases.findFirst).not.toHaveBeenCalled();
});

it("refuses an order id that is not an ObjectId before it reads anything", async () => {
  // The both-types match hands the id to the driver as `{ $oid }`, which only parses for 24 hex
  // characters. Anything else is a parse error at the database, and the route's catch would
  // answer 500 about a request the caller can see is malformed - which is also indistinguishable
  // from a read that failed on a valid id, and that one has to stay a failure.
  const malformed = [
    "not-an-id",
    "123",
    ORDER_ID.slice(0, 23),
    `${ORDER_ID}0`,
    "64b7f0f0f0f0f0f0f0f0f0fz",
    "",
  ];

  for (const orderId of malformed) {
    const res = makeRes();
    const next = jest.fn();
    await getCase({ params: { orderId }, user: { id: "buyer-1" } } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toBe("That is not an order id.");
    expect(next).not.toHaveBeenCalled();
    // Nothing was read: the refusal happens before the data layer, which is what makes this a
    // guard rather than a try/catch around a driver error.
    expect(db.order_cases.aggregateRaw).not.toHaveBeenCalled();
    expect(db.order_cases.findFirst).not.toHaveBeenCalled();
    expect(db.case_events.findMany).not.toHaveBeenCalled();
    expect(db.shops.findUnique).not.toHaveBeenCalled();
  }
});

it("still answers a read that fails on a valid id as a failure, not as no case", async () => {
  // The other half of the distinction: a valid id whose read cannot answer is not "No case is
  // open for this order." It goes to the error handler, which is the only answer that says the
  // page does not know.
  db.order_cases.aggregateRaw.mockRejectedValue(new Error("the database reply was not a list of rows"));

  const { res, next } = await read();

  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
  expect(res.status).not.toHaveBeenCalledWith(404);
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(db.order_cases.findFirst).not.toHaveBeenCalled();
});
