// The exit a delivered cash order keeps when the cash never came.
//
// The receipt sweep stops auto-confirming a delivered cash order, and the ordinary cancel
// routes refuse a delivered order on purpose (`NON_CANCELLABLE_DELIVERY_STATUSES` includes
// "Delivered"). Those two facts together leave a shape with no way out, so this cut adds a
// door - and the risk in adding a door beside a guard is that the guard quietly stops biting
// for everyone else while the new door still works. The second block below is that guard, and
// its mutation is the point of it: make the ordinary cancel path stop checking
// isCancellableDeliveryStatus and it reds.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

const ORDERS: Record<string, any> = {};
const EVENTS: any[] = [];
const UPDATES: any[] = [];

jest.mock("@packages/libs/prisma", () => {
  // The close goes through withOrderEvent, which runs the claim and the append in one
  // transaction; the fake has to hand the same client back so both writes land in one place.
  const client: any = {
    orders: {
      findUnique: jest.fn(async (args: any) => {
        const row = ORDERS[args?.where?.id];
        if (!row) return null;
        // The writer is the only caller that selects stateProjection. The handler selects
        // stateVersion too, for the discriminator, so keying these shapes on stateVersion
        // answered the writer's shape to the handler and every case here read 403.
        if (args?.select?.stateProjection !== undefined) {
          return { stateVersion: row.stateVersion, stateProjection: row.stateProjection ?? null };
        }
        if (args?.select) {
          const out: Record<string, any> = {};
          for (const key of Object.keys(args.select)) if (args.select[key]) out[key] = row[key];
          return out;
        }
        return { ...row };
      }),
      updateMany: jest.fn(async (args: any) => {
        UPDATES.push(args);
        const row = ORDERS[args?.where?.id];
        if (!row) return { count: 0 };
        for (const [key, expected] of Object.entries(args.where ?? {})) {
          if (key === "id" || key === "AND") continue;
          if (expected !== undefined && row[key] !== expected) return { count: 0 };
        }
        Object.assign(row, args.data);
        row.stateVersion = Number(row.stateVersion ?? 0) + 1;
        return { count: 1 };
      }),
      findMany: jest.fn(async () => []),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "64b7f0f0f0f0f0f0f0f0f0f0": 3 }),
    order_events: {
      findUnique: jest.fn(async (args: any) =>
        EVENTS.find((event) => event.idempotencyKey === args?.where?.idempotencyKey) ?? null,
      ),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => {
        EVENTS.push(args.data);
        return args.data;
      }),
    },
    shops: { findUnique: jest.fn(async () => ({ id: "shop-1" })) },
    notifications: { create: jest.fn(async () => ({})) },
    order_items: { findMany: jest.fn(async () => []) },
    order_cases: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    products: { updateMany: jest.fn(async () => ({ count: 1 })) },
    coupon_redemptions: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 1 })) },
    coupon_user_usage: { updateMany: jest.fn(async () => ({ count: 1 })) },
    discount_codes: { updateMany: jest.fn(async () => ({ count: 1 })) },
    ledger_entries: { findFirst: jest.fn(async () => null) },
  };
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));

import prisma from "@packages/libs/prisma";
import { MONEY_REFUSALS } from "../../apps/order-service/src/utils/money-refusal-copy";
import { cancelOrder, closeUncollectedCodOrder } from "../../apps/order-service/src/controllers/order";
import { uncollectedCodCloseAnswer } from "../../apps/order-service/src/utils/uncollected-cod-close";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const deliveredCod = (over: Record<string, any> = {}) => ({
  id: oid,
  userId: "user-1",
  shopId: "shop-1",
  status: "Pending",
  deliveryStatus: "Delivered",
  paymentMethod: "Cash on Delivery",
  refundStatus: null,
  stateVersion: 3,
  ...over,
});

const close = async (role: "seller" | "admin" | "user", over: Record<string, any> = {}, body: any = { reason: "The courier collected nothing." }) => {
  ORDERS[oid] = deliveredCod(over);
  const res = makeRes();
  const next = jest.fn();
  const req: any = { params: { orderId: oid }, role, body, user: { id: "actor-1" }, seller: { id: "seller-1" } };
  await closeUncollectedCodOrder(req, res as any, next);
  return { res, next };
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  delete ORDERS[oid];
  // clearAllMocks empties the module-level fakes' implementations in this setup, so the shop
  // lookup is set here rather than in the factory.
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.notifications.create.mockResolvedValue({});
  EVENTS.length = 0;
  UPDATES.length = 0;
});

describe("closing a delivered cash order whose cash never came", () => {
  it("writes the close as order_closed and leaves the parcel where it is", async () => {
    const { res, next } = await close("seller");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const event = EVENTS[0];
    expect(event.kind).toBe("order_closed");
    // The first writer of `seller` in this tree, which is what the seller's own page reads to
    // say who closed the order.
    expect(event.actorType).toBe("seller");
    expect(event.data).toEqual({ reason: "The courier collected nothing.", cause: "cod_uncollected" });

    const write = UPDATES[0];
    // Still waiting on the cash, still delivered, still carrying no refund state.
    expect(write.where).toMatchObject({ id: oid, status: "Pending", deliveryStatus: "Delivered" });
    // The status moves and the delivery step does not: `order_closed` is the event that ends an
    // order without unsaying that the parcel arrived.
    expect(write.data.status).toBe("Cancelled");
    expect(write.data).not.toHaveProperty("deliveryStatus");
    // Nothing was collected, so there is nothing to give back: no refund column is written.
    for (const key of ["refundStatus", "refundOwedMinor", "refundedMinor", "refundSettledBaseMinor"]) {
      expect(write.data).not.toHaveProperty(key);
    }
    // The money state stays unpaid, which is what makes the buyer's page answer not_charged.
    expect(write.data).not.toHaveProperty("moneyState");
  });

  it("tells the buyer it is closed and that nothing was charged", async () => {
    await close("seller");
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("user-1");
    expect(notice.message).toContain("Nothing was charged");
    // And never that a payment is due: there is none.
    expect(notice.message).not.toMatch(/pay|owe|due/i);
  });

  it("lets an operator do it too, filed as the operator", async () => {
    await close("admin");
    expect(EVENTS[0].actorType).toBe("admin");
  });

  it("answers a second call with a refusal and writes nothing", async () => {
    // The order is already closed, so it is no longer waiting on the cash. This is the answer
    // rather than a second event: a close that can run twice is a close that can write twice.
    const { res, next } = await close("seller", { status: "Cancelled" });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(EVENTS).toHaveLength(0);
    expect(UPDATES).toHaveLength(0);
  });

  it("refuses an order the buyer is disputing, or a case is holding", async () => {
    // The buyer's remedy runs first. Closing an order the buyer has reported a problem with takes
    // the decision away from the path that owns it, and a case holding the money is the same rule
    // from the other side. Both are told to the person, not silently skipped.
    const disputed = await close("seller", { deliveryDisputedAt: new Date() });
    expect(disputed.res.status).toHaveBeenCalledWith(409);
    expect(String(disputed.res.json.mock.calls[0][0]?.message ?? "")).toMatch(/reported a problem/i);

    const caseHeld = await close("seller", { fundsFrozenAt: new Date() });
    expect(caseHeld.res.status).toHaveBeenCalledWith(409);
    const openCase = await close("seller", { openCaseId: "case-1" });
    expect(openCase.res.status).toHaveBeenCalledWith(409);

    // And the claim pins every absence the read refused on, because the read and the write are not one
    // instant: a dispute opened between them must make the claim miss, not slip past it.
    const claim = (await close("seller")).res;
    expect(claim.status).toHaveBeenCalledWith(200);
    const arms = JSON.stringify(UPDATES[0].where.AND ?? []);
    expect(arms).toContain("deliveryDisputedAt");
    expect(arms).toContain("fundsFrozenAt");
    expect(arms).toContain("openCaseId");
    expect(arms).toContain("refundStatus");
    // And the remittance, for the same reason: a courier's stamp landing between the read and the
    // write must make the claim miss, not let the close through.
    expect(arms).toContain("cashRemittedAt");
    expect(JSON.stringify(UPDATES[0].where)).toContain("paymentMethod");
  });

  it("refuses an order whose cash was already recorded, and writes nothing", async () => {
    // `recordCashRemittance` stamps the row and leaves the status alone, so a remitted order is
    // Pending + Delivered + no refund state for up to a week - the exact shape this door closes.
    // Closing it would tell a buyer who handed over cash that nothing was charged, which is the one
    // wrong answer this route could give, so the stamp is a refusal of its own rather than a
    // condition the claim alone carries.
    // The stamp is 00:30 on 10 December in Cairo, and 22:30 on the 9th in UTC. The sentence has to
    // say the 10th: reading the day off the ISO string dated a seller's money record a day early,
    // which is the defect `formatDay` exists for.
    const { res } = await close("seller", { cashRemittedAt: new Date("2026-12-09T22:30:00.000Z") });
    expect(res.status).toHaveBeenCalledWith(409);
    const said = String(res.json.mock.calls[0][0]?.message ?? "");
    expect(said).toMatch(/recorded on 10 Dec 2026/);
    expect(said).toMatch(/waiting on the confirmation, not on the cash/);
    expect(UPDATES).toHaveLength(0);
    expect(EVENTS).toHaveLength(0);
  });

  it("refuses with the same sentence the seller's screen is handed", async () => {
    // One rule, two readers: the route and the button the page draws. Two implementations would
    // drift in both directions - a button on a row this route answers 409 for, and no button on a
    // row it would have accepted - so the page is handed this function's answer, and this case is
    // what makes the two the same sentence rather than two similar ones.
    for (const over of [
      { refundStatus: "pending" },
      { deliveryDisputedAt: new Date("2026-12-11T09:00:00Z") },
      { fundsFrozenAt: new Date("2026-12-11T09:00:00Z") },
      { openCaseId: "case-1" },
      { cashRemittedAt: new Date("2026-12-09T22:30:00Z") },
    ]) {
      const { res } = await close("seller", over);
      const doorSaid = String(res.json.mock.calls[0][0]?.message ?? "");
      const answer = uncollectedCodCloseAnswer(deliveredCod(over));
      expect(answer.kind).toBe("blocked");
      expect(answer.kind === "blocked" ? answer.message : "").toBe(doorSaid);
    }
    expect(EVENTS).toHaveLength(0);
  });

  it("refuses the shapes that are not this one", async () => {
    const card = await close("seller", { paymentMethod: "Credit Card" });
    expect(card.next).toHaveBeenCalled();
    const notDelivered = await close("seller", { deliveryStatus: "Shipped" });
    expect(notDelivered.next).toHaveBeenCalled();
    const refunding = await close("seller", { refundStatus: "pending" });
    expect(refunding.res.status).toHaveBeenCalledWith(409);
    const buyer = await close("user");
    expect(buyer.res.status).toHaveBeenCalledWith(403);
    // The sentence, not just the status: a buyer is a known kind, so the unknown-kind arm below
    // would be false here. Falling through to it again reds this line.
    expect(buyer.res.json).toHaveBeenCalledWith({
      message: MONEY_REFUSALS.buyerOnShopOnlyAction,
    });
    // A reason is required: it is the only record of what happened to the cash.
    const noReason = await close("seller", {}, {});
    expect(noReason.next).toHaveBeenCalled();
    expect(EVENTS).toHaveLength(0);
  });
});

describe("the ordinary cancel path still refuses a delivered order", () => {
  it("refuses it, so the new door did not widen cancellation", async () => {
    ORDERS[oid] = deliveredCod({ status: "Paid", paymentMethod: "Credit Card" });
    const res = makeRes();
    const next = jest.fn();
    const req: any = { params: { orderId: oid }, role: "user", body: {}, user: { id: "user-1" } };

    await cancelOrder(req, res as any, next);

    // The guard, not a transaction: nothing was written and the buyer was told why.
    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message ?? "")).toMatch(/delivered/i);
    expect(UPDATES).toHaveLength(0);
    expect(EVENTS).toHaveLength(0);
  });
});
