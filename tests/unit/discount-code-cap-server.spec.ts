// Row 447: the eight-active-code cap existed only in the seller's page.
//
// The page refuses the ninth code and says "You can only create up to 8 discount
// codes."; the API validated the body, checked the code was unique, and created
// it. A seller who scripted the API, or a client that was not the page, held
// twenty codes while the product presented eight as a hard maximum.
//
// The count is the page's own - the shared predicate in
// @packages/utils/discount-code, which is the rule the checkout refuses a code by
// (expired, or its uses spent) - so the number shown and the number enforced are
// the same number. Row 426 is why that matters: counting every row let eight dead
// codes read as eight active ones.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    discountCodeClaims: {
      create: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    discount_codes: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
    },
  },
}));

import prisma from "@packages/libs/prisma";
import { ValidationError } from "@packages/error-handler";
import { createDiscountCodes } from "../../apps/product-service/src/controllers/product/discounts";
import { MAX_ACTIVE_DISCOUNT_CODES, discountCodeCapMessage } from "../../packages/utils/discount-code";

const db = prisma as any;

const NOW = new Date("2026-12-07T02:00:00.000Z");
const past = new Date("2026-11-01T00:00:00.000Z");
const future = new Date("2027-01-01T00:00:00.000Z");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const body = {
  public_name: "Black Friday",
  discountType: "percentage",
  discountValue: 10,
  discountCode: "BLACK10",
};

const call = async (over: Record<string, any> = {}) => {
  const res = makeRes();
  const next = jest.fn();
  await createDiscountCodes({ body: { ...body, ...over }, seller: { id: "seller-1" } } as any, res, next);
  return { res, next };
};

/** A code row as the endpoint returns it: the four fields the count reads. */
const code = (over: Record<string, any> = {}) => ({
  discountType: "percentage",
  expiresAt: null,
  maxUses: null,
  usedCount: 0,
  ...over,
});

const liveCodes = (n: number) => Array.from({ length: n }, () => code({ expiresAt: future }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: NOW });
  db.discount_codes.findMany.mockResolvedValue([]);
  db.discount_codes.findUnique.mockResolvedValue(null);
  db.discount_codes.create.mockImplementation(async ({ data }: any) => ({ id: "code-1", ...data }));
});

afterEach(() => {
  jest.useRealTimers();
});

it("refuses the code that would go past the cap, in the words the page uses", async () => {
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES));

  const { res, next } = await call();

  expect(db.discount_codes.create).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
  const refusal = next.mock.calls[0][0];
  expect(refusal).toBeInstanceOf(ValidationError);
  expect(refusal.statusCode).toBe(400);
  // The same sentence the page's toast shows (row 925): one function, so the two
  // surfaces cannot drift into naming different numbers.
  expect(refusal.message).toBe(discountCodeCapMessage());
  expect(discountCodeCapMessage()).toBe(
    `You can only create up to ${MAX_ACTIVE_DISCOUNT_CODES} discount codes.`,
  );
});

it("counts only the seller's own codes", async () => {
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES));

  await call();

  // Narrowed at the store to the codes that could still be live. It cannot be a
  // count(): "its uses are spent" compares usedCount against maxUses, which
  // Prisma cannot express as a filter.
  const read = db.discount_codes.findMany.mock.calls[0][0];
  expect(read.where.sellerId).toBe("seller-1");
  // Two questions, and both have to hold: is it still the seller's live code,
  // and could it still be used. They are separate ORs under one AND because each
  // has a null arm that must not be flattened into the other's.
  expect(read.where.AND).toHaveLength(2);
  // A deactivated code is not active: its row survives the delete so the rows
  // that point at it keep meaning something, and counting it here would spend
  // one of the seller's eight on a code they deleted.
  expect(read.where.AND[0]).toEqual({
    OR: [{ deactivatedAt: { isSet: false } }, { deactivatedAt: null }],
  });
  // Three arms: absent, a stored null, and an expiry still in the future. The
  // first two are how a code with no expiry is stored (the create omits the
  // field) and the third is the only one that can rule a code out.
  expect(read.where.AND[1]).toEqual({
    OR: [
      { expiresAt: { isSet: false } },
      { expiresAt: null },
      { expiresAt: { gt: expect.any(Date) } },
    ],
  });
  expect(read.select).toEqual({
    discountType: true,
    expiresAt: true,
    maxUses: true,
    usedCount: true,
  });
});

it("creates one more code when the seller is below the cap", async () => {
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES - 1));

  const { res, next } = await call();

  expect(next).not.toHaveBeenCalled();
  expect(db.discount_codes.create).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(201);
});

it("does not let a dead code hold a slot", async () => {
  // Eight rows, one of them expired and one of them used up: six live codes, so
  // the seventh create is allowed. Counting every row was row 426, and counting
  // every row here would enforce a limit the page does not show.
  db.discount_codes.findMany.mockResolvedValue([
    ...liveCodes(6),
    code({ expiresAt: past }),
    code({ maxUses: 3, usedCount: 3 }),
  ]);

  const { res, next } = await call();

  expect(next).not.toHaveBeenCalled();
  expect(db.discount_codes.create).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(201);
});

it("refuses a seller who already holds a code the count cannot see through", async () => {
  // The check runs before the create, so the seller who is already over the cap -
  // by a script, or before this existed - is refused on their next attempt rather
  // than given a ninth.
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES + 4));

  const { next } = await call();

  expect(db.discount_codes.create).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledWith(expect.any(ValidationError));
});

it("answers a duplicate code as a duplicate, even at the cap", async () => {
  // The uniqueness check runs first, so a seller at the cap who resubmits a code
  // they already have is told the true thing about their request instead of being
  // told the cap is what refused it.
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES));
  db.discount_codes.findUnique.mockResolvedValue({ id: "code-1", discountCode: "BLACK10" });

  const { next } = await call();

  expect(db.discount_codes.create).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledWith(expect.any(ValidationError));
  expect(next.mock.calls[0][0].message).toBe(
    "Discount code already available please use a different code!",
  );
  // And the cap was not even read: a duplicate is answered without it.
  expect(db.discount_codes.findMany).not.toHaveBeenCalled();
});

it("does not stop a concurrent burst, and says so rather than implying it does", async () => {
  // The action the row was filed for: a scripted caller sends several DISTINCT
  // codes at once. Both requests read the same count before either creates, and
  // the unique index on discountCode answers only the same code sent twice - so
  // both creates land. This test pins that limit so the patch cannot be read as
  // closing it: what it closes is the seller acting one at a time, which is what
  // the page enforces. The burst is filed as its own row.
  db.discount_codes.findMany.mockResolvedValue(liveCodes(MAX_ACTIVE_DISCOUNT_CODES - 1));

  await Promise.all([
    call({ discountCode: "BURST1" }),
    call({ discountCode: "BURST2" }),
  ]);

  expect(db.discount_codes.create).toHaveBeenCalledTimes(2);
});
