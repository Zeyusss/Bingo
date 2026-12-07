// Row 447's burst: two creates for one shop that overlap both read the same count
// and both create, so a seller at seven live codes ends at nine. The cap is only a
// limit if the count and the create happen under something the second request
// cannot also hold. These cases drive the handler twice with the claim answering as
// it would in a real overlap.
jest.mock("@packages/libs/prisma", () => {
  const discount_codes = {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    deleteMany: jest.fn(),
  };
  const discountCodeClaims = {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  };
  return {
    __esModule: true,
    default: { discount_codes, discountCodeClaims },
    __tables: { discount_codes, discountCodeClaims },
  };
});

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { createDiscountCodes } from "../../apps/product-service/src/controllers/product/discounts";

const db = jest.requireMock("@packages/libs/prisma") as any;
const codes = db.__tables.discount_codes;
const claims = db.__tables.discountCodeClaims;

const SEVEN_LIVE = Array.from({ length: 7 }, () => ({
  discountType: "percentage",
  expiresAt: null,
  maxUses: null,
  usedCount: 0,
}));

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
};

const call = (discountCode: string) => {
  const res = makeRes();
  const next = jest.fn();
  const req = {
    seller: { id: "seller-1" },
    body: { public_name: "Spring", discountType: "percentage", discountValue: 10, discountCode },
  };
  return { req, res, next };
};

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: clearing calls leaves a queued
  // mockResolvedValueOnce behind, so one case's unused answer becomes the next
  // case's first read and the file's results depend on its order.
  jest.resetAllMocks();
  codes.findUnique.mockResolvedValue(null);
  codes.findMany.mockResolvedValue(SEVEN_LIVE);
  codes.create.mockImplementation(async ({ data }: any) => ({ id: `code-${data.discountCode}` }));
  claims.create.mockResolvedValue({});
  claims.deleteMany.mockResolvedValue({ count: 1 });
});

describe("two creates for one shop that overlap", () => {
  it("lets one through and refuses the other, so the shop cannot pass the cap", async () => {
    // First request holds the claim; the second finds it taken and refuses
    // instead of counting a number the first is about to change.
    claims.create.mockResolvedValueOnce({}).mockRejectedValueOnce({ code: "P2002" });
    claims.findUnique.mockResolvedValue({ sellerId: "seller-1", lockedAt: new Date() });

    const first = call("SPRING1");
    await createDiscountCodes(first.req, first.res, first.next);
    const second = call("SPRING2");
    await createDiscountCodes(second.req, second.res, second.next);

    expect(codes.create).toHaveBeenCalledTimes(1);
    expect(first.res.statusCode).toBe(201);
    expect(second.next).toHaveBeenCalled();
    expect(String(second.next.mock.calls[0][0]?.message)).toMatch(/being saved for this shop/i);
  });

  it("takes over a claim a crash left behind, without anyone repairing it", async () => {
    // The claim exists and is older than the timeout: that is the normal path a
    // crash leaves, not an exception to clear by hand.
    claims.create.mockRejectedValueOnce({ code: "P2002" });
    claims.findUnique.mockResolvedValue({
      sellerId: "seller-1",
      lockedAt: new Date(Date.now() - 60_000),
    });
    claims.updateMany.mockResolvedValue({ count: 1 });

    const { req, res, next } = call("SPRING3");
    await createDiscountCodes(req, res, next);

    expect(claims.updateMany).toHaveBeenCalled();
    expect(codes.create).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(201);
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses a fresh claim held by another request rather than taking it over", async () => {
    claims.create.mockRejectedValueOnce({ code: "P2002" });
    claims.findUnique.mockResolvedValue({ sellerId: "seller-1", lockedAt: new Date() });

    const { req, res, next } = call("SPRING4");
    await createDiscountCodes(req, res, next);

    expect(claims.updateMany).not.toHaveBeenCalled();
    expect(codes.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it("releases the claim when the cap refuses the create", async () => {
    codes.findMany.mockResolvedValue([...SEVEN_LIVE, ...SEVEN_LIVE]);

    const { req, res, next } = call("SPRING5");
    await createDiscountCodes(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(claims.deleteMany).toHaveBeenCalled();
  });

  it("takes its own code back out when the create outlived the claim and the shop is over the cap", async () => {
    // The lease expired while this create was running: a second request took the
    // claim, counted a shop that did not have this code yet, and its create landed
    // first. Both creates succeed, so the only place the ninth code is visible is
    // the count after the create - and the code this request wrote is the one that
    // has to come back out.
    codes.findMany
      .mockResolvedValueOnce(SEVEN_LIVE)
      .mockResolvedValueOnce([...SEVEN_LIVE, ...SEVEN_LIVE]);

    const { req, res, next } = call("SPRING6");
    await createDiscountCodes(req, res, next);

    expect(codes.create).toHaveBeenCalledTimes(1);
    expect(codes.deleteMany).toHaveBeenCalledWith({ where: { id: "code-SPRING6" } });
    expect(res.statusCode).toBe(0);
    expect(String(next.mock.calls[0][0]?.message)).toMatch(/up to 8 discount codes/i);
    // The claim still comes back, or the seller waits for it to go stale.
    expect(claims.deleteMany).toHaveBeenCalled();
  });

  it("reports the created code even when releasing the claim throws", async () => {
    // The release runs in a finally before the 201 is sent. A release that throws
    // must not turn a code that is written into a failure: the retry would then be
    // told the code already exists, which is the most confusing answer possible.
    claims.deleteMany.mockRejectedValueOnce(new Error("mongo is down"));

    const { req, res, next } = call("SPRING7");
    await createDiscountCodes(req, res, next);

    expect(res.statusCode).toBe(201);
    expect(res.body?.discount_code).toMatchObject({ id: "code-SPRING7" });
    expect(next).not.toHaveBeenCalled();
  });

  it("keeps the code when the count after the create is exactly at the cap", async () => {
    // Eight is the seller's eighth code, not the ninth: the check must not take
    // back a create that landed inside the cap.
    codes.findMany
      .mockResolvedValueOnce(SEVEN_LIVE)
      .mockResolvedValueOnce([...SEVEN_LIVE, SEVEN_LIVE[0]]);

    const { req, res, next } = call("SPRING8");
    await createDiscountCodes(req, res, next);

    expect(codes.deleteMany).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
  });
});
