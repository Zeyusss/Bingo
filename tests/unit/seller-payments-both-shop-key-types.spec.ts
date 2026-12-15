// A shop's orders are not all keyed the same way, and the payments page said they were.
//
// Measured on the running stack at 8055bfb7, shop 6f1a00000000000000000002: 135 orders carry its
// shopId as an ObjectId and 59 carry the same value as a plain string; 84 against 31 of those are
// paid. The page returned pagination.total 84 and "before refunds 32,020.00" - exactly the ObjectId
// side - while the same page's "Available to withdraw" was 94.80 and the seller ledger behind it nets
// 3,555.60 across both key types. The sentence under the figure says "your earnings here count every
// paid order the filter matches", and on that data it was false.
//
// `orders.shopId` is `String @db.ObjectId`, so a typed filter coerces the value and cannot match a row
// stored as a string. The store below models exactly that, because a mocked findMany that answers
// whatever it is told cannot see this class of bug - it returns the rows the test wants regardless of
// what the filter says.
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
    // No `count`: the handler's total is the length of the second findMany, not a separate read.
    orders: { findMany: jest.fn(), aggregateRaw: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerPayments } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const SHOP = "6f1a00000000000000000002";

// One order the shop owns, with its key stored the way the column stores it.
const order = (id: string, total: number, keyType: "objectId" | "string") => ({
  id,
  shopId: keyType === "objectId" ? { $oid: SHOP } : SHOP,
  total,
  paymentMethod: "Credit Card",
  status: "Paid",
  isDeleted: false,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  user: { name: "Buyer" },
});

const ROWS = [order("o-objectid", 1000, "objectId"), order("o-string", 400, "string")];

// What the database does with each clause, and nothing else: a typed `shopId` matches the ObjectId
// form only, `id: { in }` matches by id, and the rest are the plain equalities this endpoint sends.
const matches = (where: any, row: any): boolean => {
  for (const [key, want] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(want as any[]).every((w) => matches(w, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((w) => matches(w, row))) return false;
      continue;
    }
    if (key === "shopId") {
      // The typed filter: coerced to an ObjectId, so a row holding a string is invisible to it.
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
    // Date ranges and the search arms are not what this case is about.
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

const call = async () => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10" } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerPayments(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: SHOP });
  // The raw read answers the string-keyed rows for this shop - what `{ shopId: "<id>" }` matches.
  db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "o-string" } }]);
  db.orders.findMany.mockImplementation(async ({ where }: any) => ROWS.filter((row) => matches(where, row)));
});

describe("a shop whose orders are keyed two ways", () => {
  it("counts both in the revenue figure, because the page says it counts every paid order", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    // The pipeline is the shop scope. Widened to `$match: {}` this read answers every string-keyed
    // order in the database, and without this line nothing in the suite notices.
    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { shopId: SHOP } }, { $project: { _id: 1 } }],
    });
    // 1,000.00 on the ObjectId-keyed order and 400.00 on the string-keyed one.
    expect(res.body.summary.grossRevenue).toBe(1400);
    // And the list behind the figure holds both, so the total and the rows agree.
    expect(res.body.pagination.total).toBe(2);
  });
});
