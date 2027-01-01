// An admin records the buyer's receipt after a call, on the buyer's behalf.
//
// The buyer's own tap is the anchor the seller's release clock runs from, and the seller cannot
// write it. An operator who telephoned the buyer is the second witness this platform otherwise
// lacks - there is no carrier integration - so this route exists. It is a money action on somebody
// else's word, and the four things that make it reviewable are what these cases pin: a written
// reason that cannot be blank, an order-log event naming the admin and the value it replaced, an
// admin-only door (a seller cannot reach it, by role or by asking), and a record the buyer sees.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import { recordReceiptForBuyer } from "../../apps/order-service/src/controllers/order/orders";
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: [
    "id", "userId", "shopId", "status", "paymentMethod", "deliveryStatus", "deliveryConfirmedAt",
    "deliveryDisputedAt", "stateVersion", "lastEventAt", "stateProjection", "isDeleted", "deletedAt",
    "createdAt", "updatedAt", "total", "sessionId", "paymentIntentId", "refundStatus",
    "refundedMinor", "refundSettledMinor",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data", "discriminator"],
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
let double: ReturnType<typeof prismaDouble>;
const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const order = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  status: "Paid",
  paymentMethod: "Credit Card",
  deliveryStatus: "Delivered",
  isDeleted: false,
  stateVersion: 0,
  ...over,
});

const record = async (
  body: Record<string, any> = { reason: "called the buyer, confirmed receipt" },
  role = "admin",
  row: Record<string, any> = order(),
) => {
  double.setRows("orders", [row]);
  const res = makeRes();
  const next = jest.fn();
  await recordReceiptForBuyer(
    { params: { orderId: ORDER_ID }, body, role, user: { id: "admin-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

const writes = () => double.journal.filter((entry) => entry.startsWith("orders.updateMany"));
const events = () => (double.rows.order_events ?? []) as any[];
const storedOrder = () => double.rows.orders[0] as any;

beforeEach(() => {
  double = prismaDouble(SCHEMA, { orders: [], order_events: [] });
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, double.client);
  jest.clearAllMocks();
});

describe("who may reach it", () => {
  it("refuses a seller, and writes nothing", async () => {
    // The route is admin-only; this is the check that survives the handler being mounted anywhere
    // else, and it is the one a case can drive without a router.
    const { res, next } = await record(undefined, "seller");

    // Answered, not thrown to the error middleware: a refusal is a response, and a 403 that reaches
    // `next` is a 500 in disguise.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(writes()).toEqual([]);
    expect(events()).toEqual([]);
    expect(storedOrder().deliveryConfirmedAt).toBeUndefined();
  });

  it("is mounted admin-only, behind the fresh session and the code", () => {
    const routes = fs.readFileSync(
      path.join(process.cwd(), "apps/order-service/src/routes/order.routes.ts"),
      "utf8",
    );
    const mount = routes.slice(routes.indexOf('"/admin-confirm-receipt/:orderId"') - 200);
    const block = mount.slice(0, mount.indexOf(");") + 2);
    for (const guard of ["isAdmin", "adminCsrf", "requireRecentAdminMfa", "isAuthenticatedFresh"]) {
      expect(block).toContain(guard);
    }
    // And no seller door: the seller's own status route is a different mount entirely.
    expect(block).not.toContain("isSeller");
  });
});

describe("the reason", () => {
  it.each(["", "   ", undefined])("refuses a blank reason (%p) and writes nothing", async (reason) => {
    const { res, next } = await record({ reason });
    expect(next).not.toHaveBeenCalled();

    expect(res.status).toHaveBeenCalledWith(400);
    expect(writes()).toEqual([]);
    expect(events()).toEqual([]);
  });
});

describe("what it records", () => {
  it("stamps the buyer's confirmation and names the admin and the value it replaced", async () => {
    const { res, next } = await record();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryConfirmedAt).toBeInstanceOf(Date);
    // A card order was already Paid; the receipt is the fact this writes, not a second transition.
    expect(storedOrder().status).toBe("Paid");

    const [event] = events();
    expect(event.actorType).toBe("admin");
    expect(event.actorId).toBe("admin-1");
    expect(event.data).toMatchObject({
      by: "admin",
      reason: "called the buyer, confirmed receipt",
      previousConfirmedAt: null,
    });
  });

  it("refuses a row that already carries a receipt", async () => {
    const { res } = await record(undefined, "admin", order({ deliveryConfirmedAt: new Date("2026-12-02T10:00:00Z") }));

    expect(res.status).toHaveBeenCalledWith(409);
    expect(writes()).toEqual([]);
  });

  it("refuses an order that has not been delivered", async () => {
    const { res } = await record(undefined, "admin", order({ deliveryStatus: "Shipped" }));

    expect(res.status).toHaveBeenCalledWith(400);
    expect(writes()).toEqual([]);
  });
});
