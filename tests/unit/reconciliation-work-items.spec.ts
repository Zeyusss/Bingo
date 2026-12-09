// The admin surface over the expiry queue: list what is waiting, take a row, record what the
// payment did.
//
// Row 1193. The sweep writes a work item instead of skipping an order forever, but a row
// nobody can see is still nobody's work, and a row with no owner and no decision is the shape
// Zeyad objected to. These cases pin the three halves he asked for: a person can see the row,
// a person owns it, and it leaves with a decision and a note.
//
// They also pin what the surface must NOT do. Nothing here completes, cancels, expires or
// refunds an order: a queue that acted would be a second path that moves money without the
// checks the order's own routes make.
import fs from "fs";
import path from "path";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    reconciliation_work_items: {
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      groupBy: jest.fn(),
    },
    orders: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  },
}));

jest.mock("@packages/libs/audit/audit-log", () => ({ writeAuditLog: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import {
  WORK_ITEM_DECISIONS,
  decideReconciliationWorkItem,
  decisionSentence,
  getReconciliationWorkItems,
  takeReconciliationWorkItem,
} from "../../apps/order-service/src/controllers/order/reconciliation-work-items";

const items = (prisma as any).reconciliation_work_items;
const orders = (prisma as any).orders;

const response = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

const req = (overrides: any = {}) => ({
  user: { id: "admin_1" },
  query: {},
  body: {},
  params: {},
  requestId: "req_1",
  ...overrides,
});

const row = (overrides: Record<string, any> = {}) => ({
  id: "wi_1",
  queue: "order_expiry",
  subjectId: "order_1",
  reasonCode: "payment_unconfirmed_at_expiry",
  ownerId: null,
  dueAt: new Date("2026-12-09T00:00:00Z"),
  decidedAt: null,
  decidedBy: null,
  decision: null,
  decisionNote: null,
  createdAt: new Date("2026-12-09T00:00:00Z"),
  ...overrides,
});

const orderRow = (overrides: Record<string, any> = {}) => ({
  id: "order_1",
  status: "pending_payment",
  total: 250,
  paymentMethod: "Credit Card",
  refundStatus: null,
  refundedMinor: 0,
  checkoutExpiresAt: new Date("2026-12-08T00:00:00Z"),
  createdAt: new Date("2026-12-07T00:00:00Z"),
  user: { id: "buyer_1", name: "Buyer" },
  shop: { id: "shop_1", name: "Shop" },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  items.findMany.mockResolvedValue([]);
  items.count.mockResolvedValue(0);
  items.findUnique.mockResolvedValue(null);
  items.updateMany.mockResolvedValue({ count: 1 });
  items.groupBy.mockResolvedValue([]);
  orders.findMany.mockResolvedValue([]);
  orders.findUnique.mockResolvedValue({ id: "order_1", shopId: "shop_1" });
});

describe("listing the expiry queue", () => {
  it("asks only for undecided rows of this queue, and shows the order beside each", async () => {
    items.findMany.mockResolvedValue([row()]);
    items.count.mockResolvedValue(1);
    orders.findMany.mockResolvedValue([orderRow()]);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(items.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { queue: "order_expiry", AND: [expect.objectContaining({ OR: expect.any(Array) })] },
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].order).toMatchObject({ id: "order_1", status: "pending_payment", total: 250 });
    expect(res.body.total).toBe(1);
  });

  it("keeps a row whose order has gone, instead of dropping the only trace of the decision", async () => {
    items.findMany.mockResolvedValue([row({ subjectId: "order_gone" })]);
    items.count.mockResolvedValue(1);
    orders.findMany.mockResolvedValue([]);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ subjectId: "order_gone", order: null });
  });

  it("counts the decided rows by what was found, so still_unknown cannot quietly become the default", async () => {
    items.groupBy.mockResolvedValue([
      { decision: "payment_taken", _count: { _all: 7 } },
      { decision: "still_unknown", _count: { _all: 2 } },
    ]);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(items.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ["decision"], where: expect.objectContaining({ queue: "order_expiry" }) }),
    );
    expect(res.body.decisions).toEqual({ payment_taken: 7, still_unknown: 2 });
  });

  it("says how many rows are past due, which is the figure that says a row is aging", async () => {
    items.count.mockResolvedValue(3);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(items.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ queue: "order_expiry", dueAt: { lt: expect.any(Date) } }),
    });
    expect(res.body.overdue).toBe(3);
  });

  it("reads the decisions figure over a window when one is asked for, and says which window", async () => {
    items.groupBy.mockResolvedValue([{ decision: "still_unknown", _count: { _all: 4 } }]);

    const res = response();
    await getReconciliationWorkItems(req({ query: { since: "2026-12-01" } }), res, jest.fn());

    expect(items.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ decidedAt: { gte: new Date("2026-12-01") } }),
      }),
    );
    expect(res.body.decisionsSince).toBe(new Date("2026-12-01").toISOString());
    expect(res.body.decisions).toEqual({ still_unknown: 4 });
  });
});

describe("taking a row", () => {
  it("makes the row this admin's, so the queue shows who is on it", async () => {
    items.findUnique.mockResolvedValue(row());

    const res = response();
    await takeReconciliationWorkItem(req({ params: { id: "wi_1" } }), res, jest.fn());

    expect(items.updateMany).toHaveBeenCalledWith({
      where: { id: "wi_1", AND: [expect.objectContaining({ OR: expect.any(Array) }), expect.objectContaining({ OR: expect.any(Array) })] },
      data: { ownerId: "admin_1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.item.ownerId).toBe("admin_1");
  });

  it("tells the second admin the row is already taken rather than overwriting the first", async () => {
    items.findUnique.mockResolvedValue(row({ ownerId: "admin_2" }));
    items.updateMany.mockResolvedValue({ count: 0 });

    const res = response();
    await takeReconciliationWorkItem(req({ params: { id: "wi_1" } }), res, jest.fn());

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toContain("Someone else took this row first");
  });

  it("refuses to take a row that already has a decision", async () => {
    items.findUnique.mockResolvedValue(row({ decidedAt: new Date() }));
    const next = jest.fn();

    await takeReconciliationWorkItem(req({ params: { id: "wi_1" } }), response(), next);

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("nothing left to take");
    expect(items.updateMany).not.toHaveBeenCalled();
  });
});

describe("recording a decision", () => {
  it("writes the person, the decision and the note, and owns the row if nobody had", async () => {
    items.findUnique.mockResolvedValue(row());

    const res = response();
    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_taken", note: "Payment captured at Stripe on 8 Dec." } }),
      res,
      jest.fn(),
    );

    expect(items.updateMany).toHaveBeenCalledWith({
      where: { id: "wi_1", AND: [expect.objectContaining({ OR: expect.any(Array) })] },
      data: expect.objectContaining({
        decidedBy: "admin_1",
        ownerId: "admin_1",
        decision: "payment_taken",
        decisionNote: "Payment captured at Stripe on 8 Dec.",
        decidedAt: expect.any(Date),
      }),
    });
    expect(res.statusCode).toBe(200);
    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "order.reconciliation_work_item_decided",
        targetId: "order_1",
        metadata: expect.objectContaining({ decision: "payment_taken" }),
      }),
    );
  });

  it("keeps the owner who took the row rather than handing it to whoever decided", async () => {
    items.findUnique.mockResolvedValue(row({ ownerId: "admin_2" }));

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "no_payment_taken", note: "No payment at Stripe at all." } }),
      response(),
      jest.fn(),
    );

    expect(items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ ownerId: "admin_2", decidedBy: "admin_1" }) }),
    );
  });

  it("refuses a decision that is not one of the four, and writes nothing", async () => {
    items.findUnique.mockResolvedValue(row());
    const next = jest.fn();

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "looked at it", note: "A long enough note here." } }),
      response(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("Which decision?");
    expect(items.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a note that says nothing", async () => {
    items.findUnique.mockResolvedValue(row());
    const next = jest.fn();

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_taken", note: "  ok  " } }),
      response(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("Write what you found");
    expect(items.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a second decision on the same row", async () => {
    items.findUnique.mockResolvedValue(row({ decidedAt: new Date("2026-12-09T01:00:00Z"), decision: "payment_taken" }));
    const next = jest.fn();

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_refunded", note: "Refunded by hand at Stripe." } }),
      response(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("already has a decision");
    expect(items.updateMany).not.toHaveBeenCalled();
  });

  it("never writes the order: the decision is a record, not an action", async () => {
    items.findUnique.mockResolvedValue(row());

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_refunded", note: "Refunded at the provider by hand." } }),
      response(),
      jest.fn(),
    );

    expect(orders.updateMany).not.toHaveBeenCalled();
    expect(orders.update).not.toHaveBeenCalled();
  });

  it("gives each decision its own sentence, so two findings are not read as one", () => {
    const sentences = WORK_ITEM_DECISIONS.map((decision) => decisionSentence(decision));
    expect(new Set(sentences).size).toBe(WORK_ITEM_DECISIONS.length);
    expect(sentences.every((sentence) => sentence.length > 10)).toBe(true);
  });
});

describe("the routes this surface is reached by", () => {
  const routeFile = fs.readFileSync(
    path.join(__dirname, "../../apps/order-service/src/routes/order.routes.ts"),
    "utf8",
  );

  const registration = (path_: string) => {
    const at = routeFile.indexOf(`"${path_}"`);
    expect(at).toBeGreaterThan(-1);
    return routeFile.slice(at, routeFile.indexOf(");", at));
  };

  // Route -> the Redis store the limiter inside its own registration counts on. The limiter is a
  // literal express-rate-limit call in the chain, not a name built above the registrations: the
  // static analysis resolves the first and reads the second as no limiter at all, which is how
  // these three routes raised three alerts with their limiters right there in the chain.
  const storeFor: Record<string, string> = {
    "/admin-reconciliation-work-items": "order-admin-reconciliation-work-items",
    "/admin-reconciliation-work-items/:id/take": "order-admin-take-reconciliation-work-item",
    "/admin-reconciliation-work-items/:id/decide": "order-admin-decide-reconciliation-work-item",
  };

  // Every store a block names, in order. Two per route since row 1193: the network bucket in
  // front of the guard and the account bucket behind it, each with its own store.
  const storesIn = (block: string) =>
    [...block.matchAll(/new RedisRateLimitStore\("([^"]+)"\)/g)].map((match) => match[1]);

  it("registers the list and the two writes behind an admin check", () => {
    for (const route of Object.keys(storeFor)) {
      const block = registration(route);
      expect(block).toContain("isAuthenticated");
      expect(block).toContain("isAdmin");
    }
  });

  it("gives each route its own limiter, as a literal call in its own chain", () => {
    // A name built above the registrations is a limiter the analysis cannot see, and the
    // reviewer's finding on this branch was that a route pointed at another route's bucket stayed
    // green under a "contains a limiter" check. So each block is asserted on its own literal call
    // and on the store that call names, and the other two stores must not appear inside it.
    for (const [route, store] of Object.entries(storeFor)) {
      const block = registration(route);
      expect(block).toContain("rateLimit({");
      expect(storesIn(block)).toContain(store);
      expect(storesIn(block)).toContain(`${store}-address`);
      for (const other of Object.values(storeFor)) {
        if (other !== store) {
          expect(block).not.toContain(other);
          expect(block).not.toContain(`${other}-address`);
        }
      }
    }
  });

  it("keeps the three buckets apart, so three limiters cannot share one allowance", () => {
    // The case above proves each route names its own store; this proves the three names are three
    // buckets. One store copied into another route's block reds both, which is the point: a
    // limiter that reads right and counts in someone else's allowance is not a limiter.
    const stores = Object.keys(storeFor).flatMap((route) => storesIn(registration(route)));
    expect(stores.every((store) => typeof store === "string" && store.length > 0)).toBe(true);
    // Six stores: the account bucket and the network bucket on each of the three routes, no name
    // used twice.
    expect(stores.length).toBe(6);
    expect(new Set(stores).size).toBe(stores.length);
  });

  it("guards both writes with a CSRF check and a fresh sign-in, because they record a person", () => {
    for (const route of ["/admin-reconciliation-work-items/:id/take", "/admin-reconciliation-work-items/:id/decide"]) {
      const block = registration(route);
      expect(block).toContain("adminCsrf");
      expect(block).toContain("isAuthenticatedFresh");
    }
  });
});
