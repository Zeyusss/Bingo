// A delete that would leave redemption rows, buyer allowances or claim rows
// pointing at an id that is gone does not delete: it deactivates. The row stays
// so those rows keep meaning something, its text is released so the seller can
// run the same code again as a new campaign, and one log line says what was kept
// and what the text became.
//
// The two arms are the point of this suite. With nothing pointing at the code the
// row goes, exactly as before; with anything pointing at it the row survives. A
// route that deactivated everything, or deleted everything, passes one arm and
// fails the other.
//
// The findUnique fake honours `select`, because the line is only worth anything
// with the code text on it: drop `discountCode` from the select in the route and
// the line reads "Discount code undefined", which ties nothing to the id. A fake
// that returned the whole row regardless would keep this suite green through
// that, so it returns exactly what was asked for.
const findUnique = jest.fn();
const del = jest.fn();
const update = jest.fn();
const countRedemptions = jest.fn();
const countAllowances = jest.fn();
const countClaims = jest.fn();
// The fourth count: orders still carrying the code's text. Its own suite is
// coupon-delete-order-holds-text.spec.ts; here it is zero so these cases keep
// exercising the two arms they are about.
const countOrders = jest.fn();

type Row = Record<string, any>;

const pick = (row: Row | null, select?: Record<string, boolean>) => {
  if (!row) return null;
  if (!select) return { ...row };
  const picked: Row = {};
  for (const key of Object.keys(select)) {
    if (select[key]) picked[key] = row[key];
  }
  return picked;
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    discount_codes: {
      findUnique: async (args: any) => pick(await findUnique(args), args?.select),
      delete: del,
      update,
    },
    coupon_redemptions: { count: countRedemptions },
    coupon_user_usage: { count: countAllowances },
    coupon_claims: { count: countClaims },
    orders: { count: countOrders },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});
import { deleteDiscountCode } from "../../apps/product-service/src/controllers/product/discounts";

const id = "64b7f0f0f0f0f0f0f0f0f0f0";
const log = () => (globalThis as any).__logger;

const run = async (seller = "seller-A") => {
  const next = jest.fn();
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await deleteDiscountCode({ params: { id }, seller: { id: seller } } as any, res, next);
  return { next, res };
};

beforeEach(() => {
  jest.clearAllMocks();
  findUnique.mockResolvedValue({ id, sellerId: "seller-A", discountCode: "SAVE10" });
  del.mockResolvedValue({});
  update.mockResolvedValue({});
  countRedemptions.mockResolvedValue(0);
  countAllowances.mockResolvedValue(0);
  countClaims.mockResolvedValue(0);
  countOrders.mockResolvedValue(0);
});

it("keeps the row and releases its text when rows point at the code", async () => {
  countRedemptions.mockResolvedValue(3);
  countAllowances.mockResolvedValue(2);
  countClaims.mockResolvedValue(1);

  const { res } = await run();

  // The text is in the line only if the route asked for it.
  expect(findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      select: expect.objectContaining({ discountCode: true }),
    }),
  );
  // The row survives: nothing is deleted, and it is marked and re-texted in one
  // write. A delete here is the defect this suite exists for - the rows that
  // point at this id would outlive it.
  expect(del).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
  const write = update.mock.calls[0][0];
  expect(write.where).toEqual({ id });
  expect(write.data.deactivatedAt).toBeInstanceOf(Date);
  expect(write.data.discountCode).toBe(`deleted:${id}`);
  expect(res.status).toHaveBeenCalledWith(200);
  // The seller is told what happened to the code, not that a row survived.
  expect(res.json.mock.calls[0][0].message).toContain("It stops working now");
  expect(log().info).toHaveBeenCalledTimes(1);
  const line = log().info.mock.calls[0][0] as string;
  expect(line).toContain("SAVE10");
  expect(line).toContain("deactivated");
  expect(line).toContain(`released as deleted:${id}`);
  expect(line).toContain("redemption rows 3");
  expect(line).toContain("buyer allowances 2");
  expect(line).toContain("claim rows 1");
});

it("deletes the row when nothing points at the code", async () => {
  const { res } = await run();

  expect(del).toHaveBeenCalledWith({ where: { id } });
  expect(update).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(log().info).not.toHaveBeenCalled();
});

it("retries the release once when another code already holds the retired text", async () => {
  countRedemptions.mockResolvedValue(1);
  update.mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "P2002" }));

  const { res } = await run();

  expect(update).toHaveBeenCalledTimes(2);
  const second = update.mock.calls[1][0];
  expect(second.data.discountCode.startsWith(`deleted:${id}:`)).toBe(true);
  expect(res.status).toHaveBeenCalledWith(200);
});

it("reads nothing and says nothing when the code is not the seller's", async () => {
  const { next } = await run("seller-B");

  expect(next.mock.calls[0][0].statusCode).toBe(403);
  expect(del).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(countRedemptions).not.toHaveBeenCalled();
  expect(log().info).not.toHaveBeenCalled();
});
