// The seller dashboard's visitor count starts where the shop's history says it
// does, and the read that says so only runs when the row is being created. The
// row is a cache of `uniqueShopVisitors`: seeding it from the literal 1 lost
// every visitor who came before the row existed, and counted a repeat visitor
// who opened the row as a new one (row 428's seller half).
//
// The fake is a row, not a call log: every write shape the handler may use lands
// on the same object, so these cases read the number a shop ends up with. That is
// why the first two also run - and fail - on the base commit, and why the last
// three pin behaviour that has to survive the change rather than the shape of it.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });

const SHOP = "64b7f0f0f0f0f0f0f0f0f0f0";
const USER = "64b7f0f0f0f0f0f0f0f0f0f1";

let row: any = null;

const apply = (data: any) => {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && "increment" in (v as any)) {
      row[k] = (row[k] ?? 0) + (v as any).increment;
    } else {
      row[k] = v;
    }
  }
};

const db: any = {
  shops: { findUnique: jest.fn() },
  users: { findUnique: jest.fn() },
  uniqueShopVisitors: { create: jest.fn(), update: jest.fn(), count: jest.fn() },
  shopAnalytics: {
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (!row || row.shopId !== where.shopId) return { count: 0 };
      apply(data);
      return { count: 1 };
    }),
    create: jest.fn(async ({ data }: any) => {
      if (row) throw Object.assign(new Error("dup"), { code: "P2002" });
      row = { ...data };
      return row;
    }),
    // What the base commit calls. Kept so this spec runs there too.
    upsert: jest.fn(async ({ where, update, create }: any) => {
      if (row && row.shopId === where.shopId) {
        apply(update);
        return row;
      }
      row = { ...create };
      return row;
    }),
  },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { trackShopVisitor } from "../../apps/seller-service/src/controllers/seller/analytics";

const run = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  await trackShopVisitor({ body: { shopId: SHOP }, user: { id: USER } } as any, res, next);
  return { res, next };
};

const repeatVisitor = () =>
  db.uniqueShopVisitors.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));

beforeEach(() => {
  jest.clearAllMocks();
  row = null;
  db.shops.findUnique.mockResolvedValue({ id: SHOP });
  db.users.findUnique.mockResolvedValue({ id: USER });
  db.uniqueShopVisitors.create.mockResolvedValue({});
  db.uniqueShopVisitors.update.mockResolvedValue({});
  db.uniqueShopVisitors.count.mockResolvedValue(5);
});

describe("trackShopVisitor", () => {
  it("seeds a new row with the shop's visitor count, not with 1", async () => {
    await run();

    expect(row.totalVisitors).toBe(5);
    expect(db.uniqueShopVisitors.count).toHaveBeenCalledWith({ where: { shopId: SHOP } });
  });

  it("does not count a repeat visitor as the shop's first", async () => {
    repeatVisitor();

    await run();

    expect(row.totalVisitors).toBe(5);
  });

  it("still increments by one for a new visitor on a row that exists", async () => {
    row = { shopId: SHOP, totalVisitors: 7 };

    await run();

    expect(row.totalVisitors).toBe(8);
  });

  it("does not read the visitor count when the row already exists", async () => {
    row = { shopId: SHOP, totalVisitors: 7 };

    await run();

    expect(row.totalVisitors).toBe(8);
    expect(db.uniqueShopVisitors.count).not.toHaveBeenCalled();
  });

  it("leaves the count alone for a repeat visitor on a row that exists", async () => {
    row = { shopId: SHOP, totalVisitors: 7 };
    repeatVisitor();

    await run();

    expect(row.totalVisitors).toBe(7);
  });

  it("puts a create that loses the race into the row that won", async () => {
    db.shopAnalytics.create.mockImplementationOnce(async () => {
      // The other visit opened the row first.
      row = { shopId: SHOP, totalVisitors: 5 };
      throw Object.assign(new Error("dup"), { code: "P2002" });
    });

    const { next } = await run();

    expect(next).not.toHaveBeenCalled();
    expect(row.totalVisitors).toBe(6);
  });
});
