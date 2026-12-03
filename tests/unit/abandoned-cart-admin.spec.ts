// Admin abandoned-carts list: validated hours window, paginate before load.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: { findMany: jest.fn() },
    users: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

import prisma from "@packages/libs/prisma";
import { getAllAbandonedCarts } from "../../apps/product-service/src/controllers/abandoned-cart";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = (query: any) => {
  const req: any = { query };
  const res = makeRes();
  return getAllAbandonedCarts(req, res).then(() => res);
};

beforeEach(() => {
  jest.clearAllMocks();
  db.cart_items.findMany.mockResolvedValue([]);
  db.users.findMany.mockResolvedValue([]);
});

describe("getAllAbandonedCarts", () => {
  it("rejects a negative hours window instead of matching every live cart", async () => {
    const res = await call({ hours: "-5" });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.cart_items.findMany).not.toHaveBeenCalled();
  });

  it("rejects a zero or non-numeric hours window", async () => {
    for (const hours of ["0", "abc", "721"]) {
      const res = await call({ hours });
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it("defaults to 24h and paginates the stale-user list before loading carts", async () => {
    const now = Date.now();
    const staleRows = Array.from({ length: 30 }, (_, i) => ({
      userId: `user-${i}`,
      updatedAt: new Date(now - 25 * 3600 * 1000),
    }));
    db.cart_items.findMany.mockResolvedValueOnce(staleRows); // the light scan
    db.users.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({ id: `user-${i}`, email: `u${i}@x.com`, name: `U${i}` })),
    );
    db.cart_items.findMany.mockResolvedValueOnce([]); // the page load

    const res = await call({ page: "1", limit: "10" });

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.totalItems).toBe(30);
    expect(payload.totalPages).toBe(3);
    // The light scan selects only identity + time, never products or users.
    expect(db.cart_items.findMany.mock.calls[0][0].select).toEqual({
      userId: true,
      updatedAt: true,
    });
    // The page load fetches carts only for the 10 users on the page.
    const pageLoad = db.cart_items.findMany.mock.calls[1][0];
    expect(pageLoad.where.userId.in).toHaveLength(10);
  });

  it("answers an empty page when the search matches no user", async () => {
    db.users.findMany.mockResolvedValueOnce([]); // search lookup
    const res = await call({ search: "nobody" });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].totalItems).toBe(0);
    expect(db.cart_items.findMany).not.toHaveBeenCalled();
  });
});
