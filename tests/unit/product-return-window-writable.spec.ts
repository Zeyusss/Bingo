// Row 221: the seller's return window is a column the buyer surfaces and the
// case rules already name, and until now nothing in product-service wrote it.
// A seller could send returnWindowDays: 7 and the request came back 200 with the
// number silently dropped, so the product kept the column default of 14 and the
// buyer was told a window the seller never chose.
//
// Both probes drive the real handlers with Prisma mocked, so they assert the
// object handed to the database rather than a helper's return value.
import { createProduct, applyProductUpdate } from "../../apps/product-service/src/controllers/product/products";

const create = jest.fn();
const updateMany = jest.fn();
const findUnique = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: {
      create: (...args: any[]) => create(...args),
      updateMany: (...args: any[]) => updateMany(...args),
      findUnique: (...args: any[]) => findUnique(...args),
    },
    users: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    images: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));

const body = (extra: any = {}) => ({
  title: "Linen shirt",
  short_description: "A shirt",
  detailed_description: "<p>A shirt</p>",
  warranty: "1 year",
  slug: "linen-shirt",
  tags: "linen",
  brand: "Bingo",
  category: "shirts",
  subCategory: "casual",
  images: [{ fileId: "f1", file_url: "https://ik/f1.webp" }],
  stock: 5,
  regular_price: 100,
  sale_price: 80,
  ...extra,
});

const sellerReq = (extra: any = {}) => ({
  body: body(extra),
  seller: { id: "u1", shop: { id: "s1" } },
});

const okRes = () => {
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
};

beforeEach(() => {
  create.mockReset().mockResolvedValue({ id: "p1" });
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  findUnique.mockReset().mockImplementation(async ({ where }: any) =>
    where?.slug ? null : { id: "p1" },
  );
});

it("stores the window a seller chooses when creating a product", async () => {
  const next = jest.fn();
  await createProduct(sellerReq({ returnWindowDays: 7 }), okRes(), next);
  expect(next).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].data.returnWindowDays).toBe(7);
});

it("leaves the column alone when the seller chose nothing", async () => {
  const next = jest.fn();
  await createProduct(sellerReq(), okRes(), next);
  expect(create.mock.calls[0][0].data).not.toHaveProperty("returnWindowDays");
});

it("refuses a window that is not a whole day between 1 and 30", async () => {
  for (const bad of [0, -3, 31, 400, 7.5, "seven"]) {
    const next = jest.fn();
    const res = okRes();
    await createProduct(sellerReq({ returnWindowDays: bad }), res, next);
    // The schema answers 400 rather than passing the number through: a window of
    // 0 days or 400 days is not a policy a buyer can be held to.
    expect(res.status).toHaveBeenCalledWith(400);
    expect(create).not.toHaveBeenCalled();
  }
});

it("stores the window a seller chooses when editing a product", async () => {
  const next = jest.fn();
  const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
  await applyProductUpdate("p1", body({ returnWindowDays: 30 }), existing, okRes(), next);
  expect(next).not.toHaveBeenCalled();
  expect(updateMany.mock.calls[0][0].data.returnWindowDays).toBe(30);
});

it("refuses a bad window on the edit path rather than writing it", async () => {
  const next = jest.fn();
  const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
  await applyProductUpdate("p1", body({ returnWindowDays: 0 }), existing, okRes(), next);
  expect(next).toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});

// The buyer's page shows the number the API returns, so the resolution is
// asserted here: the product's own window, and the default when it has none.
import { getProductDetails } from "../../apps/product-service/src/controllers/product/products";
// Imported through case-rules, where every existing caller names them, so this
// file loads on the base commit too and its failures are behavioural rather than
// a missing module.
import {
  RETURN_WINDOW_DEFAULT_DAYS,
  returnWindowDaysOf,
} from "../../apps/order-service/src/utils/case-rules";

jest.mock("../../apps/product-service/src/utils/shop-visibility", () => ({
  visibleShopIds: jest.fn().mockResolvedValue(["s1"]),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  standingProductReviews: jest.fn().mockResolvedValue([]),
}));

describe("the effective return window", () => {
  it("is the product's own number when the seller chose one", () => {
    expect(returnWindowDaysOf({ returnWindowDays: 7 })).toBe(7);
    expect(returnWindowDaysOf({ returnWindowDays: 30 })).toBe(30);
  });

  it("is the default when the product has none on record", () => {
    expect(returnWindowDaysOf(null)).toBe(RETURN_WINDOW_DEFAULT_DAYS);
    expect(returnWindowDaysOf({ returnWindowDays: null })).toBe(RETURN_WINDOW_DEFAULT_DAYS);
    // Zero and negative are not windows: a stored 0 must not become "no returns".
    expect(returnWindowDaysOf({ returnWindowDays: 0 })).toBe(RETURN_WINDOW_DEFAULT_DAYS);
  });

  it("comes back with the product the buyer's page loads", async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: "p1",
      slug: "linen-shirt",
      title: "Linen shirt",
      returnWindowDays: 7,
    });
    const prismaMock: any = require("@packages/libs/prisma").default;
    prismaMock.products.findFirst = findFirst;
    prismaMock.productReviews = { count: jest.fn().mockResolvedValue(0) };
    const res: any = { status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    await getProductDetails({ params: { slug: "linen-shirt" } } as any, res, jest.fn());
    expect(res.json.mock.calls[0][0].product.effectiveReturnWindowDays).toBe(7);
  });

  it("sends the default with a product that has no window recorded", async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: "p2",
      slug: "old-shirt",
      title: "Old shirt",
      returnWindowDays: null,
    });
    const prismaMock: any = require("@packages/libs/prisma").default;
    prismaMock.products.findFirst = findFirst;
    prismaMock.productReviews = { count: jest.fn().mockResolvedValue(0) };
    const res: any = { status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    await getProductDetails({ params: { slug: "old-shirt" } } as any, res, jest.fn());
    expect(res.json.mock.calls[0][0].product.effectiveReturnWindowDays).toBe(
      RETURN_WINDOW_DEFAULT_DAYS,
    );
  });
});

// Two inputs the first cut accepted and should not have. Both are API-only, and
// both are the silent-success shape this row exists to remove.
describe("the return window refuses what it cannot honour", () => {
  it("refuses a boolean on create instead of coercing true to a one-day window", async () => {
    const next = jest.fn();
    const res = okRes();
    await createProduct(sellerReq({ returnWindowDays: true }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a null edit instead of answering 200 and keeping the old value", async () => {
    const next = jest.fn();
    const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
    await applyProductUpdate("p1", body({ returnWindowDays: null }), existing, okRes(), next);
    const refusal = next.mock.calls[0][0];
    expect(refusal.message).toMatch(/cannot be cleared/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses an empty-string edit the same way", async () => {
    const next = jest.fn();
    const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
    await applyProductUpdate("p1", body({ returnWindowDays: "" }), existing, okRes(), next);
    expect(next.mock.calls[0][0].message).toMatch(/cannot be cleared/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses a whitespace-only edit, which the field's preprocess turns into nothing", async () => {
    // The empty string above is refused, and this is the same intent from the same
    // form field one space away: the preprocess trims, maps "" to undefined, and
    // z.number().optional() accepts undefined. Without the check, the update is
    // written with the key present and undefined, Prisma drops it, and the seller
    // is answered 200 while the window does not move.
    const next = jest.fn();
    const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
    await applyProductUpdate("p1", body({ returnWindowDays: "   " }), existing, okRes(), next);
    expect(next.mock.calls[0][0].message).toMatch(/cannot be cleared/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses 31 days and accepts 30, the gate's own ceiling", async () => {
    // A window above the gate's 30 days is a promise the case rules refuse: the
    // buyer would be shown a window the gate closes first.
    const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
    const refused = jest.fn();
    await applyProductUpdate("p1", body({ returnWindowDays: 31 }), existing, okRes(), refused);
    expect(refused).toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();

    const accepted = jest.fn();
    await applyProductUpdate("p1", body({ returnWindowDays: 30 }), existing, okRes(), accepted);
    expect(accepted).not.toHaveBeenCalled();
    expect(updateMany.mock.calls[0][0].data.returnWindowDays).toBe(30);
  });

  it("still accepts a numeric string, which is what a form sends", async () => {
    const next = jest.fn();
    const existing = { regular_price: 100, sale_price: 80, returnWindowDays: 14 };
    await applyProductUpdate("p1", body({ returnWindowDays: "30" }), existing, okRes(), next);
    expect(next).not.toHaveBeenCalled();
    expect(updateMany.mock.calls[0][0].data.returnWindowDays).toBe(30);
  });
});
