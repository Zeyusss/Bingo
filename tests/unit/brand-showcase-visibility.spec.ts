// Row 161: brands/showcase took ten shops filtered only by isDeleted, so a
// blocked or unverified seller's shop could appear as a brand on the homepage.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findMany: jest.fn() },
    sellers: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getBrandsShowcase } from "../../apps/product-service/src/controllers/product/categories";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
});

it("only lists shops the public can see", async () => {
  db.shops.findMany
    // visibleShopIds: the shops of verified, unblocked, undeleted sellers.
    .mockResolvedValueOnce([{ id: "shop-a" }])
    // The showcase itself.
    .mockResolvedValueOnce([
      {
        id: "shop-a",
        name: "Acme",
        address: "Cairo",
        sellers: { country: "EG" },
        avatar: { url: "https://cdn.example/a.png" },
      },
    ]);

  const res = makeRes();
  await getBrandsShowcase({ query: {} } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(db.shops.findMany.mock.calls[1][0].where).toEqual({ id: { in: ["shop-a"] } });
  expect(res.json).toHaveBeenCalledWith({
    brands: [
      {
        id: "shop-a",
        name: "Acme",
        city: "Cairo",
        country: "EG",
        avatarUrl: "https://cdn.example/a.png",
      },
    ],
  });
});

it("asks for no brands at all when no shop is public, instead of falling back to every shop", async () => {
  db.sellers.findMany.mockResolvedValue([]);
  db.shops.findMany.mockResolvedValue([]);

  const res = makeRes();
  await getBrandsShowcase({ query: {} } as any, res, next);

  // Only the showcase query ran, and it can match nothing.
  expect(db.shops.findMany).toHaveBeenCalledTimes(1);
  expect(db.shops.findMany.mock.calls[0][0].where).toEqual({ id: { in: [] } });
  expect(res.json).toHaveBeenCalledWith({ brands: [] });
});
