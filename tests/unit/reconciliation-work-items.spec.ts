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
// The applier has its own spec (order-expiry-decision.spec.ts); these cases are about what the route
// does with its answer, so it is mocked here rather than re-proved through a fake database.
jest.mock("../../apps/order-service/src/utils/order-expiry-decision", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-expiry-decision"),
  applyExpiryDecision: jest.fn(),
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { COMPLETE_SENTENCE } from "../../apps/order-service/src/utils/order-expiry-decision";
import { applyExpiryDecision } from "../../apps/order-service/src/utils/order-expiry-decision";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import {
  ADMIN_CASE_ADDRESS_KEY,
  ADMIN_CASE_ADDRESS_LIMIT,
  ADMIN_CASE_ADDRESS_MESSAGE,
} from "../../apps/order-service/src/middleware/rateLimiter";
import {
  WORK_ITEM_DECISIONS,
  decideReconciliationWorkItem,
  decisionSentence,
  getReconciliationWorkItems,
  takeReconciliationWorkItem,
} from "../../apps/order-service/src/controllers/order/reconciliation-work-items";
import { registrationAt } from "../helpers/route-table";

const applyDecision = applyExpiryDecision as jest.Mock;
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
      { decision: "payment_taken", decidedByType: "admin", _count: { _all: 7 } },
      { decision: "still_unknown", decidedByType: "admin", _count: { _all: 2 } },
    ]);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(items.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["decision", "decidedByType"],
        where: expect.objectContaining({ queue: "order_expiry" }),
      }),
    );
    expect(res.body.decisions).toEqual({ payment_taken: 7, still_unknown: 2 });
    expect(res.body.systemCloses).toBe(0);
  });

  it("keeps a machine close out of the findings and counts it on its own, so the figure stays honest", async () => {
    // Row 1224: the payment path closes its own row, so those rows are not what a person found.
    const fixture = [
      { decision: "payment_taken", decidedByType: "admin", _count: { _all: 5 } },
      { decision: "payment_taken", decidedByType: "system:late-payment", _count: { _all: 3 } },
    ];
    items.groupBy.mockResolvedValue(fixture);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(res.body.decisions).toEqual({ payment_taken: 5 });
    expect(res.body.systemCloses).toBe(3);
    // Every decided row in the window is counted exactly once, in exactly one of the two figures.
    // This is the assertion that reds if a later refactor splits the one groupBy into two queries
    // and one of them stops matching: a row counted nowhere looks like a row counted correctly when
    // only a single bucket is asserted.
    const decidedRows = fixture.reduce((sum, row) => sum + row._count._all, 0);
    const personRows = fixture
      .filter((row) => !row.decidedByType.startsWith("system:"))
      .reduce((sum, row) => sum + row._count._all, 0);
    const personDecisions = Object.values(res.body.decisions as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(personDecisions).toBe(personRows);
    expect(personDecisions + res.body.systemCloses).toBe(decidedRows);
  });

  it("counts a row whose writer set no decidedByType as a person's, so unfinished work cannot hide in the machine figure", async () => {
    items.groupBy.mockResolvedValue([{ decision: "payment_taken", decidedByType: null, _count: { _all: 4 } }]);

    const res = response();
    await getReconciliationWorkItems(req(), res, jest.fn());

    expect(res.body.decisions).toEqual({ payment_taken: 4 });
    expect(res.body.systemCloses).toBe(0);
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
    items.groupBy.mockResolvedValue([{ decision: "still_unknown", decidedByType: "admin", _count: { _all: 4 } }]);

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

describe("the held rows", () => {
  it("counts and lists only rows held and not decided", async () => {
    items.findMany.mockResolvedValue([]);
    items.count.mockResolvedValue(0);

    await getReconciliationWorkItems(req({ query: {} }), response(), jest.fn());

    // The held count is the third count (total, overdue, held) and the held view is the second read.
    const heldWhere = items.count.mock.calls[2][0].where;
    expect(heldWhere).toEqual({
      queue: "order_expiry",
      heldAt: { isSet: true },
      AND: [expect.objectContaining({ OR: expect.any(Array) })],
    });
    // A hold that was later decided leaves a row carrying both fields; the decidedAt arm is what keeps
    // it out of the figure that exists to show the queue failing quietly.
    expect(JSON.stringify(heldWhere)).toContain("decidedAt");
    expect(items.findMany.mock.calls[1][0].where).toEqual(heldWhere);
  });

  it("leaves the work list's sort exactly as it was", async () => {
    items.findMany.mockResolvedValue([]);
    items.count.mockResolvedValue(0);

    await getReconciliationWorkItems(req({ query: {} }), response(), jest.fn());

    expect(items.findMany.mock.calls[0][0].orderBy).toEqual([{ dueAt: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
  });

  it("says both numbers, because a queue whose rows mostly end in a handoff is a statement about powers", async () => {
    items.findMany.mockResolvedValue([]);
    items.count.mockResolvedValue(0);
    items.groupBy.mockResolvedValue([]);

    const res = response();
    await getReconciliationWorkItems(req({ query: {} }), res, jest.fn());

    expect(res.body).toHaveProperty("decisions");
    expect(res.body.held).toEqual({ total: 0, items: [] });
  });
});

describe("what each row shows about its decisions", () => {
  it("carries the four options, their landing sentences, and why a refused one is refused", async () => {
    items.findMany.mockResolvedValue([row()]);
    items.count.mockResolvedValue(1);
    items.groupBy.mockResolvedValue([]);
    orders.findMany.mockResolvedValue([
      { id: "order_1", status: "Paid", total: 450, refundStatus: null, refundedMinor: 0, refundOwedMinor: null, refundSettledBaseMinor: null, needsReconciliationAt: new Date(), reconciliationKind: "payment_unconfirmed_at_expiry", user: null, shop: null },
    ]);

    const res = response();
    await getReconciliationWorkItems(req({ query: {} }), res, jest.fn());

    const options = res.body.items[0].options;
    expect(options.map((option: any) => option.decision)).toEqual([
      "payment_taken",
      "no_payment_taken",
      "payment_refunded",
      "still_unknown",
    ]);
    const taken = options.find((option: any) => option.decision === "payment_taken");
    expect(taken.enabled).toBe(true);
    expect(taken.sentence).toContain("Clears the reconciliation stamp");
    const nothing = options.find((option: any) => option.decision === "no_payment_taken");
    expect(nothing.enabled).toBe(false);
    expect(nothing.disabledReason).toBe(nothing.sentence);
    expect(nothing.disabledReason).toContain("Paid");
  });

  it("hands the options the bank's loss record, so a lost chargeback is not shown as an open dispute", async () => {
    // The status cannot carry this: the lost-chargeback close clears `refundStatus` on the paths
    // that act on one, and a row that reached the close carrying "disputed" keeps the status
    // beside the loss. An order read without these two columns builds its options from a hole, and
    // the screen tells a person the bank is still deciding a payment it has already taken.
    items.findMany.mockResolvedValue([row()]);
    items.count.mockResolvedValue(1);
    items.groupBy.mockResolvedValue([]);
    orders.findMany.mockResolvedValue([
      {
        id: "order_1",
        status: "Paid",
        total: 450,
        refundStatus: "disputed",
        refundedMinor: 0,
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        needsReconciliationAt: new Date(),
        reconciliationKind: "payment_unconfirmed_at_expiry",
        chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
        chargebackLostMinor: null,
        user: null,
        shop: null,
      },
    ]);

    const res = response();
    await getReconciliationWorkItems(req({ query: {} }), res, jest.fn());

    const pageRead = (orders.findMany as jest.Mock).mock.calls
      .map((call) => call[0])
      .find((args) => args?.select?.paymentMethod === true);
    expect(pageRead.select).toMatchObject({ chargebackLostAt: true, chargebackLostMinor: true });

    const refunded = res.body.items[0].options.find((option: any) => option.decision === "payment_refunded");
    expect(refunded.disabledReason).toContain("was lost to a chargeback, which is recorded on the order");
    expect(refunded.disabledReason).not.toContain("bank dispute");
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
  beforeEach(() => {
    applyDecision.mockReset();
    applyDecision.mockResolvedValue({
      arm: "applied",
      decision: "payment_taken",
      landing: "complete",
      reason: null,
      // The applier's own sentence rather than a copy of it: this mock stands in for what the
      // applier returns, and a copied sentence drifts from the one the screen actually shows.
      sentence: COMPLETE_SENTENCE,
      orderStatus: "pending_payment",
      refundKind: "none",
    });
  });

  it("hands the decision to the applier with the caller, the note and the order it is about", async () => {
    items.findUnique.mockResolvedValue(row());

    const res = response();
    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_taken", note: "Payment captured at Stripe on 8 Dec." } }),
      res,
      jest.fn(),
    );

    expect(applyDecision).toHaveBeenCalledWith(
      expect.objectContaining({ prisma, completeOrder: expect.any(Function) }),
      {
        orderId: "order_1",
        decision: "payment_taken",
        actorId: "admin_1",
        note: "Payment captured at Stripe on 8 Dec.",
        now: expect.any(Date),
      },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.item).toMatchObject({ id: "wi_1", decision: "payment_taken", decided: true, arm: "applied" });
  });

  it("puts the arm that ran in the audit row, so a refused decision is not read as one that landed", async () => {
    items.findUnique.mockResolvedValue(row());
    applyDecision.mockResolvedValue({
      arm: "refused",
      decision: "payment_refunded",
      landing: null,
      reason: "refund_not_full",
      sentence: "The money came back in part. The refund queue owns that order.",
      orderStatus: "pending_payment",
      refundKind: "refused",
    });

    const res = response();
    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_refunded", note: "Refunded at the provider by hand." } }),
      res,
      jest.fn(),
    );

    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "order.reconciliation_work_item_decided",
        targetId: "order_1",
        metadata: expect.objectContaining({
          decision: "payment_refunded",
          arm: "refused",
          landing: null,
          refusalReason: "refund_not_full",
          orderStatus: "pending_payment",
          refundReading: "order_record",
        }),
      }),
    );
    // A refusal is a 409 with the applier's own sentence, which is the sentence the screen showed.
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe("The money came back in part. The refund queue owns that order.");
  });

  it("answers a held row with 200 and says it was not decided", async () => {
    items.findUnique.mockResolvedValue(row());
    applyDecision.mockResolvedValue({
      arm: "held",
      decision: "still_unknown",
      landing: null,
      reason: null,
      sentence: "Leaves the order exactly as it is.",
      orderStatus: "pending_payment",
      refundKind: "none",
    });

    const res = response();
    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "still_unknown", note: "The provider has no answer for this one." } }),
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.item).toMatchObject({ decided: false, held: true, arm: "held" });
  });

  it("refuses a decision that is not one of the four, and calls nothing", async () => {
    items.findUnique.mockResolvedValue(row());
    const next = jest.fn();

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "looked at it", note: "A long enough note here." } }),
      response(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("Which decision?");
    expect(applyDecision).not.toHaveBeenCalled();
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
    expect(applyDecision).not.toHaveBeenCalled();
  });

  it("refuses a second decision on the same row, before anything is applied", async () => {
    items.findUnique.mockResolvedValue(row({ decidedAt: new Date("2026-12-09T01:00:00Z"), decision: "payment_taken" }));
    const next = jest.fn();

    await decideReconciliationWorkItem(
      req({ params: { id: "wi_1" }, body: { decision: "payment_refunded", note: "Refunded by hand at Stripe." } }),
      response(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(String(next.mock.calls[0][0]?.message)).toContain("already has a decision");
    expect(applyDecision).not.toHaveBeenCalled();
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
    // Bounded at the route's own end: the first ");" after the path can belong to the next
    // registration, which is how a route that lost its limiter still read as carrying one.
    return registrationAt(routeFile, at);
  };

  // Route -> the limiter it is registered behind, and the Redis store that limiter counts on. The
  // limiter is a const built above the registrations and named in the chain; the inline form was
  // tried and did not clear the annotations these routes carry, so it is not the shape here.
  const storeFor: Record<string, { limiter: string; store: string }> = {
    "/admin-reconciliation-work-items": {
      limiter: "reconciliationWorkItemsReadRateLimiter",
      store: "order-admin-reconciliation-work-items",
    },
    "/admin-reconciliation-work-items/:id/take": {
      limiter: "reconciliationWorkItemTakeRateLimiter",
      store: "order-admin-take-reconciliation-work-item",
    },
    "/admin-reconciliation-work-items/:id/decide": {
      limiter: "reconciliationWorkItemDecideRateLimiter",
      store: "order-admin-decide-reconciliation-work-item",
    },
  };

  const storeIn = (block: string) => block.match(/new RedisRateLimitStore\("([^"]+)"\)/)?.[1];

  // The limiter's own definition, from `const <name> = rateLimit({` to the closing `});`.
  const definition = (limiter: string) => {
    const at = routeFile.indexOf(`const ${limiter} = rateLimit({`);
    expect(at).toBeGreaterThan(-1);
    return routeFile.slice(at, routeFile.indexOf("});", at));
  };

  it("registers the list and the two writes behind an admin check", () => {
    for (const route of Object.keys(storeFor)) {
      const block = registration(route);
      expect(block).toContain("isAuthenticated");
      expect(block).toContain("isAdmin");
    }
  });

  it("gives each route its own limiter, by the exact name it is registered with", () => {
    // The reviewer's finding on this branch was that a route pointed at another route's bucket
    // stayed green under a "contains a limiter" check. So each registration is asserted on the
    // exact limiter it must name, the other two names must not appear in it, and the limiter it
    // names must be the one built on that route's own store.
    for (const [route, { limiter, store }] of Object.entries(storeFor)) {
      const block = registration(route);
      expect(block).toContain(limiter);
      for (const other of Object.values(storeFor)) {
        if (other.limiter !== limiter) expect(block).not.toContain(other.limiter);
      }
      expect(storeIn(definition(limiter))).toBe(store);
    }
  });

  it("keeps the three buckets apart, so three limiters cannot share one allowance", () => {
    // The case above proves each route names its own limiter and that the limiter is built on the
    // right store; this proves the three stores are three buckets. One store copied into another
    // limiter reds both, which is the point: a limiter that reads right and counts in someone
    // else's allowance is not a limiter.
    const stores = Object.keys(storeFor).map((route) => storeIn(definition(storeFor[route].limiter)));
    expect(stores.every((store) => typeof store === "string" && store.length > 0)).toBe(true);
    expect(new Set(stores).size).toBe(Object.keys(storeFor).length);
  });

  // The network bucket each route carries in front of its guards, and its own Redis store.
  const networkStoreFor: Record<string, string> = {
    "/admin-reconciliation-work-items": "order-admin-reconciliation-work-items-net",
    "/admin-reconciliation-work-items/:id/take": "order-admin-take-reconciliation-work-item-net",
    "/admin-reconciliation-work-items/:id/decide": "order-admin-decide-reconciliation-work-item-net",
  };

  it("puts a network bucket ahead of the guards on all three, and the account bucket behind them", () => {
    // The analysis that flags these routes wants a limiter ahead of the authorization check, and
    // that is the position the probe measured as green. The account bucket has to stay behind the
    // guards, because its key reads req.user - in front of them it would count the address, which
    // is the bucket above it.
    for (const route of Object.keys(networkStoreFor)) {
      const block = registration(route);
      const firstBucket = block.indexOf("rateLimit({");
      expect(firstBucket).toBeGreaterThan(-1);
      expect(firstBucket).toBeLessThan(block.indexOf("isAuthenticated"));
      expect(block.indexOf(storeFor[route].limiter)).toBeGreaterThan(block.indexOf("isAdmin"));
    }
  });

  it("counts the network bucket per address, at the shared number, in a store of its own", () => {
    expect(ADMIN_CASE_ADDRESS_LIMIT).toEqual({ windowMs: 60 * 1000, max: 120 });
    // The refusal names the network, not the account: the admin who hits it may have their account
    // bucket untouched, so a sentence about the account would point at the wrong limit.
    expect(ADMIN_CASE_ADDRESS_MESSAGE).toContain("network");
    expect(ADMIN_CASE_ADDRESS_MESSAGE).not.toContain("account");
    expect(String(ADMIN_CASE_ADDRESS_KEY({ ip: "203.0.113.9" }))).toContain("ip-");
    for (const [route, store] of Object.entries(networkStoreFor)) {
      const block = registration(route);
      expect(block).toContain("windowMs: ADMIN_CASE_ADDRESS_LIMIT.windowMs");
      expect(block).toContain("max: ADMIN_CASE_ADDRESS_LIMIT.max");
      expect(block).toContain("keyGenerator: ADMIN_CASE_ADDRESS_KEY");
      expect(block).toContain(`new RedisRateLimitStore("${store}")`);
      // A copy-paste must not be able to put the network bucket in the account bucket's store.
      expect(store).not.toBe(storeFor[route].store);
    }
  });

  it("guards both writes with a CSRF check and a fresh sign-in, because they record a person", () => {
    for (const route of ["/admin-reconciliation-work-items/:id/take", "/admin-reconciliation-work-items/:id/decide"]) {
      const block = registration(route);
      expect(block).toContain("adminCsrf");
      expect(block).toContain("isAuthenticatedFresh");
    }
  });
});
