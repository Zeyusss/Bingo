// Every case controller answered a 500 with error.message and returned, which put
// Prisma's text (a file path, a code excerpt) on the caller's screen and kept the
// failure out of createErrorLoggingMiddleware. A failure now goes to next(error):
// the middleware logs it with the request and the client gets a generic 500.
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { create: jest.fn(), update: jest.fn() },
    help_requests: { update: jest.fn() },
    case_events: { create: jest.fn() },
  };
  const prisma: any = {
    orders: { findUnique: jest.fn(), findMany: jest.fn() },
    order_cases: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn(),
      aggregateRaw: jest.fn(async () => [{ _id: { $oid: "case-1" } }]) },
    help_requests: { findFirst: jest.fn() },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
// The real module with only the functions this file decides about stubbed. An enumerated factory
// here is what let `clearDecidedMarker` go missing when the reopen started calling it: the import
// was undefined, the await threw inside the route, and the spec reported the throw as its own.
// The reopen now reaches Redis (it clears the decided marker), so this spec needs a store rather
// than the real client: without one it gets ECONNREFUSED, answers through the route's catch, and
// ioredis holds the process open.
jest.mock("@packages/libs/redis", () => require("../helpers/redis-module-double").redisModuleDouble());
jest.mock("../../apps/order-service/src/utils/case-decision", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-decision");
  return { ...actual, decideCase: jest.fn(), settleManualRefund: jest.fn(), setFundsFrozen: jest.fn(async () => {}) };
});

// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the module graph does not need the image service configured.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
import prisma from "@packages/libs/prisma";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import {
  createHelpRequest,
  decide,
  getCase,
  getHelpRequest,
  listCases,
  openCase,
  reopenCase,
  requestSellerAnswer,
} from "../../apps/order-service/src/controllers/order/cases";

// A real ObjectId string: `getCase` refuses an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the case.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const db = prisma as any;
const { decideCase } = require("../../apps/order-service/src/utils/case-decision");
const redis = require("@packages/libs/redis").default;

// The shape of what used to reach the client: Prisma names the call, the file and
// the line, and quotes the schema.
const driverText =
  "Invalid `prisma.order_cases.findFirst()` invocation in /app/apps/order-service/src/controllers/order/cases.ts:212";
const failure = Object.assign(new Error(driverText), { code: "P2021" });

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (handler: any, req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await handler(req as any, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  for (const model of [db.orders, db.order_cases, db.help_requests, db.case_events, db.shops]) {
    for (const fn of Object.keys(model)) model[fn].mockReset();
  }
  db.orders.findUnique.mockRejectedValue(failure);
  db.order_cases.findFirst.mockRejectedValue(failure);
  db.order_cases.findMany.mockRejectedValue(failure);
  db.order_cases.findUnique.mockRejectedValue(failure);
  db.order_cases.count.mockResolvedValue(0);
  // The id question is asked in the database's own types, so it is one more read that can
  // fail; a driver failure there has to reach the middleware like any other.
  db.order_cases.aggregateRaw.mockRejectedValue(failure);
  db.help_requests.findFirst.mockRejectedValue(failure);
  db.case_events.findMany.mockRejectedValue(failure);
  decideCase.mockRejectedValue(failure);
});

const handlers: [string, any, any][] = [
  [
    "createHelpRequest",
    createHelpRequest,
    { body: { orderId: ORDER_ID, type: "not_received", message: "it never arrived and the tracking has not moved in a week" }, user: { id: "buyer-1" } },
  ],
  ["getHelpRequest", getHelpRequest, { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } }],
  ["openCase", openCase, { body: { orderId: ORDER_ID }, user: { id: "buyer-1" } }],
  ["listCases", listCases, { query: {}, user: { id: "admin-1", role: "admin" } }],
  ["getCase", getCase, { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } }],
  ["requestSellerAnswer", requestSellerAnswer, { params: { id: "case-1" }, body: {}, user: { id: "admin-1" } }],
  ["decide", decide, { params: { id: "case-1" }, body: { outcome: "refund" }, user: { id: "admin-1" } }],
  ["reopenCase", reopenCase, { params: { id: "case-1" }, body: {}, user: { id: "admin-1" } }],
];

describe.each(handlers)("%s", (_name, handler, req) => {
  it("hands the failure to the error middleware instead of answering it", async () => {
    redis.__store.set("case-decision:case-1", "decided");
    const { res, next } = await run(handler, req);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(failure);
    // nothing was written: the middleware owns the response
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    // The reopen now clears a marker after its status write commits, and this row fails before
    // that: the marker a decision left is still where it was, which is what "nothing was written"
    // means for this route.
    if (_name === "reopenCase") {
      expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    }
  });
});

it("answers the client a generic 500, with none of the driver's text", () => {
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  const res = makeRes();

  errorMiddleware(failure as any, { method: "GET", url: "/api/cases/order-1" } as any, res as any, jest.fn());

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({ status: "error", message: "Internal Server Error" });
  expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain("/app/apps/order-service");
  log.mockRestore();
});

// The queue's one question about the money: is this case's order frozen, and does
// another case hold it. Without it a case that can never take its mark sits in the list
// looking ordinary, which is the shape this cut exists to end.
describe("the queue's freeze facts", () => {
  it("gives each queued case the order's freeze and the case that holds it", async () => {
    db.order_cases.findMany.mockResolvedValue([
      { id: "case-B", orderId: ORDER_ID, status: "open" },
      { id: "case-C", orderId: "order-2", status: "open" },
    ]);
    db.order_cases.count.mockResolvedValue(2);
    db.orders.findMany.mockResolvedValue([
      { id: ORDER_ID, openCaseId: "case-A" },
      { id: "order-2", openCaseId: "case-C" },
    ]);

    const { res, next } = await run(listCases, { query: {}, user: { id: "admin-1", role: "admin" } });

    expect(next).not.toHaveBeenCalled();
    const [first, second] = res.json.mock.calls[0][0].cases;
    expect(first).toMatchObject({ id: "case-B", heldByAnotherCaseId: "case-A" });
    // A mark that names the row itself is not another case holding it.
    expect(second).toMatchObject({ id: "case-C", heldByAnotherCaseId: null });
    // And nothing else about the money travels: the cell reads the held fact and no other.
    expect(first).not.toHaveProperty("fundsFrozen");
    // One read for the page, not one per case: a queue that read the order per row is the
    // shape that looks fine on a fixture and falls over on a full page.
    expect(db.orders.findMany).toHaveBeenCalledTimes(1);
    expect(db.orders.findMany.mock.calls[0][0].where).toEqual({ id: { in: [ORDER_ID, "order-2"] } });
  });
});
