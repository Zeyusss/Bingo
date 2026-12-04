// The admin orders list searched and filtered in the browser, over the ten rows
// of the current page. Both belong to the query: a search has to find an order
// on page 4, and the count has to be the count of the result, not of the page.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getAdminOrders } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (query: Record<string, any>) => {
  const res = makeRes();
  const next = jest.fn();
  await getAdminOrders({ query } as any, res, next);
  return { res, next, where: db.orders.findMany.mock.calls[0][0].where };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("getAdminOrders", () => {
  it("counts the filtered result, not the page", async () => {
    await run({ page: "2", limit: "10", status: "Paid" });
    expect(db.orders.count).toHaveBeenCalledWith({ where: { isDeleted: false, status: "Paid" } });
  });

  it("combines the status with the search instead of replacing it", async () => {
    const { where } = await run({ status: "Cancelled", q: "nour" });
    expect(where.status).toBe("Cancelled");
    expect(where.AND).toHaveLength(1);
  });

  it("searches the buyer, the shop and an exact order id, ignoring case", async () => {
    const { where } = await run({ q: "Nour" });
    const or = where.AND[0].OR;
    const asJson = JSON.stringify(or);
    expect(asJson).toContain('"contains":"Nour"');
    expect(asJson).toContain('"mode":"insensitive"');
    expect(asJson).toContain("user");
    expect(asJson).toContain("shop");
  });

  it("escapes a regex metacharacter so a search box cannot be a pattern", async () => {
    const { where } = await run({ q: "a.*b" });
    const asJson = JSON.stringify(where.AND[0].OR);
    expect(asJson).toContain('"contains":"a\\\\.\\\\*b"');
  });

  it("adds the id only when the search is a whole ObjectId", async () => {
    const id = "64b7f0f0f0f0f0f0f0f0f0f0";
    const byId = (await run({ q: id })).where.AND[0].OR;
    expect(byId).toContainEqual({ id });
    const partial = (await run({ q: "64b7f0" })).where.AND[0].OR;
    expect(partial).not.toContainEqual(expect.objectContaining({ id: "64b7f0" }));
  });

  it("caps a pasted search instead of building a huge regex", async () => {
    const { where } = await run({ q: "x".repeat(500) });
    const contains = where.AND[0].OR.find((clause: any) => clause.user?.is?.name?.contains);
    expect(contains.user.is.name.contains.length).toBe(80);
  });

  it("leaves the where alone when there is no search and no status", async () => {
    const { where } = await run({});
    expect(where).toEqual({ isDeleted: false });
  });

  it("refuses an unknown status instead of running a filter that matches nothing", async () => {
    const res = makeRes();
    const next = jest.fn();
    await getAdminOrders({ query: { status: "Refuned" } } as any, res, next);

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });
});
