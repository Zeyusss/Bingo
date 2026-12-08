// A delete that leaves redemption rows, buyer allowances or claim rows pointing
// at an id that is gone says so in one log line, and deletes exactly as before:
// no refusal, no seller-facing copy, no warning dialog. The line exists so that
// the next "why can this buyer use the code again" is a read rather than an
// investigation.
//
// The findUnique fake honours `select`, because the line is only worth anything
// with the code text on it: drop `discountCode` from the select in the route and
// the line reads "Discount code undefined", which ties nothing to the id. A fake
// that returned the whole row regardless would keep this suite green through
// that, so it returns exactly what was asked for.
const findUnique = jest.fn();
const del = jest.fn();
const countRedemptions = jest.fn();
const countAllowances = jest.fn();
const countClaims = jest.fn();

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
    },
    coupon_redemptions: { count: countRedemptions },
    coupon_user_usage: { count: countAllowances },
    coupon_claims: { count: countClaims },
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
  countRedemptions.mockResolvedValue(0);
  countAllowances.mockResolvedValue(0);
  countClaims.mockResolvedValue(0);
});

it("says what the delete leaves behind, and deletes as before", async () => {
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
  expect(del).toHaveBeenCalledWith({ where: { id } });
  expect(res.status).toHaveBeenCalledWith(200);
  expect(log().info).toHaveBeenCalledTimes(1);
  const line = log().info.mock.calls[0][0] as string;
  expect(line).toContain("SAVE10");
  expect(line).toContain("redemption rows 3");
  expect(line).toContain("buyer allowances 2");
  expect(line).toContain("claim rows 1");
});

it("says nothing when there is nothing left behind", async () => {
  const { res } = await run();

  expect(res.status).toHaveBeenCalledWith(200);
  expect(log().info).not.toHaveBeenCalled();
});

it("reads nothing and says nothing when the code is not the seller's", async () => {
  const { next } = await run("seller-B");

  expect(next.mock.calls[0][0].statusCode).toBe(403);
  expect(del).not.toHaveBeenCalled();
  expect(countRedemptions).not.toHaveBeenCalled();
  expect(log().info).not.toHaveBeenCalled();
});
