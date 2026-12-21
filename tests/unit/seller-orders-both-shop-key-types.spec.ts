// The seller order list has the same hole the payments figure had: it scopes by a typed `shopId`.
//
// `orders.shopId` is `String @db.ObjectId`, so the typed filter coerces the value and cannot match a
// row written with the same id as a plain string. Measured on the running stack at 8055bfb7, shop
// 6f1a00000000000000000002 held 135 orders keyed as an ObjectId and 59 keyed as a string; the
// payments page returned 84 paid orders against the ledger's 115. The figure is a number a seller
// might query. The list is where they look: an order that exists, is paid, and is not on their orders
// screen is the worse half of the same defect, which is why this cut follows the figure's.
//
// The store below models what the database does with each clause, because a mocked `findMany` that
// answers whatever it is told cannot see this class of bug - it returns the rows the test wants no
// matter what the filter says. `count` is derived from the same rows through the same predicate, so a
// wrong filter moves the total rather than only the rows.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn() },
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const SHOP = "6f1a00000000000000000002";

// One order the shop owns, with its key stored the way the column stores it.
const order = (id: string, keyType: "objectId" | "string", status = "Paid") => ({
  id,
  orderNumber: `ORD-${id}`,
  shopId: keyType === "objectId" ? { $oid: SHOP } : SHOP,
  total: 500,
  status,
  paymentMethod: "Credit Card",
  deliveryStatus: "Ordered",
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  isDeleted: false,
  stateProjection: null,
  stateVersion: 0,
  user: { name: "Buyer" },
  items: [],
});

// A third order, so the seller's own filters have something to exclude: the status filter has to reach
// the count as well as the page, or a total that ignores it looks the same as one that applies it.
const ROWS = [
  order("o-objectid", "objectId"),
  order("o-string", "string"),
  order("o-cancelled", "string", "Cancelled"),
];

// What the database does with each clause, and nothing else. A typed `shopId` is coerced to an
// ObjectId, so it matches the ObjectId form only - which is the whole defect. `id: { in }` matches by
// id. The search arm is not built here, so the equality arms are the ones this case sends.
const matches = (where: any, row: any): boolean => {
  for (const [key, want] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(want as any[]).every((clause) => matches(clause, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((clause) => matches(clause, row))) return false;
      continue;
    }
    if (key === "shopId") {
      if (row.shopId?.$oid !== want) return false;
      continue;
    }
    if (key === "id") {
      if (want && typeof want === "object" && "in" in want) {
        if (!(want.in as string[]).includes(row.id)) return false;
        continue;
      }
      if (row.id !== want) return false;
      continue;
    }
    if (key === "isDeleted") {
      if ((row.isDeleted ?? false) !== want) return false;
      continue;
    }
    if (key === "status") {
      if (row.status !== want) return false;
      continue;
    }
    // Date ranges, the buyer-name arm and the delivery-status arms are not what this case is about.
  }
  return true;
};

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const call = async (query: Record<string, string> = {}) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerOrders(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: SHOP });
  // The raw read answers the string-keyed rows for this shop - what `{ shopId: "<id>" }` matches.
  // Both of them, because the typed arm cannot reach either: a shop with one string-keyed order and one
  // with two fail differently, and only this fixture shows the count.
  db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "o-string" } }, { _id: { $oid: "o-cancelled" } }]);
  db.orders.findMany.mockImplementation(async ({ where }: any) => ROWS.filter((row) => matches(where, row)));
  db.orders.count.mockImplementation(async ({ where }: any) => ROWS.filter((row) => matches(where, row)).length);
});

describe("a shop whose orders are keyed two ways", () => {
  it("lists both, and counts both, so the paging agrees with the rows", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    // The pipeline is the shop scope: widened to `$match: {}` it answers every string-keyed order in
    // the database, and the answer here would look the same because the double decides what it holds.
    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { shopId: SHOP } }, { $project: { _id: 1 } }],
    });
    const ids = res.body.orders.map((row: any) => row.id).sort();
    expect(ids).toEqual(["o-cancelled", "o-objectid", "o-string"]);
    // The total comes from the same where, so the string-keyed rows are in the count as well as the page.
    expect(res.body.pagination.total).toBe(3);
  });

  it("still returns one row per order when both key types answer the same id", async () => {
    // The typed arm and the id arm both match an ObjectId-keyed row when the raw read ever names it,
    // and the store here filters a single row list - so a shape that doubled rows would show as a
    // duplicate id rather than as a wrong count.
    db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "o-objectid" } }]);

    const { res } = await call();

    expect(res.body.orders.map((row: any) => row.id)).toEqual(["o-objectid"]);
    expect(res.body.pagination.total).toBe(1);
  });

  it("keeps the seller's own filters on top of the shop scope, in the count too", async () => {
    const { res } = await call({ status: "Paid" });

    // Two paid orders across both key types, and the cancelled one out of the total as well as the
    // page. A count that ignored the where would say 3 here.
    expect(res.body.orders.map((row: any) => row.id).sort()).toEqual(["o-objectid", "o-string"]);
    expect(res.body.pagination.total).toBe(2);
  });
});

// The seller's list is the third surface that prints the buyer's refund sentence (getSellerOrders
// builds it from the same reader as the buyer's list and the order's own page). The fold has one
// money state for a refund with the provider and a refund a person is paying, so a hand-pending row
// read the provider sentence here too until the row's own status reached the reader.
const HAND_OWED =
  "The money is still owed to you. Our team pays these back by hand rather than through your payment method.";

describe("a seller's row whose refund a person is paying", () => {
  beforeEach(() => {
    db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "o-hand" } }]);
    db.orders.findMany.mockResolvedValue([
      { ...order("o-hand", "string"), total: 80, refundStatus: "manual_pending", refundedMinor: 8000, refundSettledMinor: 0 },
    ]);
    db.orders.count.mockResolvedValue(1);
    db.order_events.findMany.mockResolvedValue([
      { orderId: "o-hand", seq: 1, kind: "placed", actorType: "buyer", at: new Date("2026-12-01T10:00:00Z"), data: { paymentTerms: "prepaid" } },
      { orderId: "o-hand", seq: 2, kind: "refund_committed", actorType: "admin", at: new Date("2026-12-02T10:00:00Z"), data: { amountMinor: 8000, window: "manual_pending" } },
    ]);
    db.order_cases.aggregateRaw.mockResolvedValue([]);
    db.ledger_entries.findMany.mockResolvedValue([]);
  });

  it("prints the hand sentence, not the provider one", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    const row = res.body.orders[0];
    expect(row.orderHeadline.sentence).toBe(HAND_OWED);
    expect(row.orderHeadline.label).toBe("Refund by hand");
    expect(row.orderHeadline.sentence).not.toContain("still watching it");
  });
});
