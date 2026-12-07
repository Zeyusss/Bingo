// Row 447: the eight-active-code cap is counted with a filter, and the filter has
// to read the codes that have no expiry.
//
// The first version filtered `{ expiresAt: null }`. On Mongo that matches an
// explicit null only; `discount_codes.create` omits the field when the seller sets
// no expiry, so a code that never expires is absent and the filter skipped it. A
// seller with eight non-expiring codes counted zero and could create eight more -
// the cap bypassed by exactly the codes it exists to count.
//
// The fake below answers the where against fixture rows with Mongo's semantics
// (an absent field is not null), so these cases fail if the clause loses its
// absent arm. A stub that returned rows regardless of the filter would pass with
// the bug in place.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    discount_codes: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { createDiscountCodes } from "../../apps/product-service/src/controllers/product/discounts";

const db = prisma as any;

const matches = (where: any, row: any): boolean =>
  Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (key === "OR") return (cond as any[]).some((arm) => matches(arm, row));
    if (key === "AND") return (cond as any[]).every((arm) => matches(arm, row));
    // Mongo: a null filter matches an explicit null, never an absent field.
    if (cond === null) return row[key] === null;
    if (cond && typeof cond === "object") {
      if (cond.isSet === false) return !(key in row);
      if ("gt" in cond) {
        return row[key] != null && new Date(row[key]).getTime() > new Date(cond.gt).getTime();
      }
      if ("equals" in cond) return row[key] === cond.equals;
    }
    return row[key] === cond;
  });

// A code as the store holds it. The ones written without an expiry have no
// expiresAt key at all, which is the shape that broke the count.
const code = (over: Record<string, any> = {}) => ({
  sellerId: "seller-1",
  discountType: "percentage",
  maxUses: null,
  usedCount: 0,
  ...over,
});

const run = async (rows: any[]) => {
  db.discount_codes.findMany.mockImplementation(async ({ where }: any) =>
    rows.filter((row) => matches(where, row)),
  );
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  const next = jest.fn();
  await createDiscountCodes(
    {
      body: {
        public_name: "Winter sale",
        discountType: "percentage",
        discountValue: 10,
        discountCode: "WINTER10",
      },
      seller: { id: "seller-1" },
    } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.discount_codes.create.mockResolvedValue({ id: "dc-1" });
  // No code with this string exists yet: the duplicate check runs before the cap.
  db.discount_codes.findUnique.mockResolvedValue(null);
});

it("counts a code with no expiresAt key at all against the cap", async () => {
  // Eight live codes, one of them written without an expiry field.
  const rows = [
    ...Array.from({ length: 7 }, (_, i) => code({ expiresAt: new Date("2099-01-01") })),
    code(),
  ];
  const { res, next } = await run(rows);

  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining("up to 8 discount codes") }),
  );
  expect(db.discount_codes.create).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalledWith(201);
});

it("still allows a seller below the cap when the codes have no expiry", async () => {
  const rows = Array.from({ length: 7 }, () => code());
  const { res, next } = await run(rows);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
});

it("does not count an expired code, which no buyer could redeem", async () => {
  const rows = [
    ...Array.from({ length: 6 }, () => code()),
    code({ expiresAt: new Date("2020-01-01") }),
    code({ expiresAt: new Date("2020-01-02") }),
  ];
  const { res } = await run(rows);

  expect(res.status).toHaveBeenCalledWith(201);
});

it("asks the store for the absent expiry as well as the null one", async () => {
  await run([code()]);

  const where = db.discount_codes.findMany.mock.calls[0][0].where;
  expect(where).toEqual({
    sellerId: "seller-1",
    OR: [
      { expiresAt: null },
      { expiresAt: { isSet: false } },
      { expiresAt: { gt: expect.any(Date) } },
    ],
  });
});
