// A code an order still names cannot be deleted out from under it, and its string cannot
// be put back into circulation while it is named.
//
// The delete route counts what points at a code before it picks one of its two deletes:
// redemption rows, buyer allowances and claim rows. All three are written by a checkout
// or a completion. An order's own reference is not, and it outlives them: the order
// carries `couponCode` from the moment it is placed, the claim behind it is released
// when its session ends (the lifecycle cron does that when it abandons a
// pending_payment order, order-lifecycle.job.ts:229), and a completion's redemption row
// only lands later, if it lands at all. So an abandoned order can be the only row in the
// database naming a code while all three counts are zero.
//
// This suite pins the fourth count and the two things it buys, and it deliberately does
// not claim more than that:
//
// - the row an order still names survives, deactivated, with its stored terms readable
//   by id;
// - its text is NOT released, so the seller's re-creation of that string is refused by
//   the read the create route already makes, with the sentence it already speaks.
//
// What it does not buy, and what the next cut has to do: the order screens resolve a
// coupon BY TEXT (orders.ts:4257-4259). Keeping the text is what stops that lookup from
// landing on a different code; it does not make the lookup right, and a retired code's
// orders still resolve to the retired row rather than to an id the order stored.
//
// On unpatched code five of the eight cases fail: the row is deleted, and the re-creation
// of its string succeeds because the text went with it.
import { createDiscountCodes, deleteDiscountCode } from "../../apps/product-service/src/controllers/product/discounts";

type Store = {
  discount_codes: any[];
  orders: any[];
  coupon_redemptions: any[];
  coupon_user_usage: any[];
  coupon_claims: any[];
};

const ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const store: Store = { discount_codes: [], orders: [], coupon_redemptions: [], coupon_user_usage: [], coupon_claims: [] };

const matches = (row: any, where: any) =>
  Object.entries(where ?? {}).every(([key, value]) => row[key] === value);

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    discount_codes: {
      findUnique: async ({ where, select }: any) => {
        const row = store.discount_codes.find((candidate) => candidate.id === where.id || candidate.discountCode === where.discountCode) ?? null;
        if (!row || !select) return row;
        return Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
      },
      findMany: async () => store.discount_codes.filter((row) => !row.deactivatedAt),
      create: async ({ data }: any) => {
        if (store.discount_codes.some((row) => row.discountCode === data.discountCode)) {
          throw Object.assign(new Error("duplicate"), { code: "P2002" });
        }
        const row = { id: `new-${store.discount_codes.length + 1}`, usedCount: 0, ...data };
        store.discount_codes.push(row);
        return row;
      },
      delete: async ({ where }: any) => {
        const at = store.discount_codes.findIndex((candidate) => candidate.id === where.id);
        if (at < 0) throw new Error("discount_codes.delete matched nothing");
        return store.discount_codes.splice(at, 1)[0];
      },
      deleteMany: async ({ where }: any) => {
        const before = store.discount_codes.length;
        store.discount_codes = store.discount_codes.filter((row) => row.id !== where.id);
        return { count: before - store.discount_codes.length };
      },
      update: async ({ where, data }: any) => {
        const row = store.discount_codes.find((candidate) => candidate.id === where.id);
        if (!row) throw new Error("discount_codes.update matched nothing");
        // The text is unique, and the route relies on that: a second code already
        // holding the retired string answers P2002 and the route retries.
        if (data.discountCode && store.discount_codes.some((c) => c.id !== where.id && c.discountCode === data.discountCode)) {
          throw Object.assign(new Error("duplicate"), { code: "P2002" });
        }
        Object.assign(row, data);
        return row;
      },
    },
    coupon_redemptions: { count: async ({ where }: any) => store.coupon_redemptions.filter((row) => matches(row, where)).length },
    coupon_user_usage: { count: async ({ where }: any) => store.coupon_user_usage.filter((row) => matches(row, where)).length },
    coupon_claims: { count: async ({ where }: any) => store.coupon_claims.filter((row) => matches(row, where)).length },
    // The fourth count. On unpatched code the delete route never asks for it, which is
    // the defect: the gate then decides on three counts an abandoned order has cleared.
    orders: { count: async ({ where }: any) => store.orders.filter((row) => matches(row, where)).length },
  },
}));

jest.mock("../../apps/product-service/src/utils/discount-code-claim", () => ({
  takeDiscountCodeClaim: jest.fn(async () => "claim-1"),
  releaseDiscountCodeClaim: jest.fn(async () => undefined),
}));

jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

const log = () => (globalThis as any).__logger;

const deleteCode = async () => {
  const next = jest.fn();
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await deleteDiscountCode({ params: { id: ID }, seller: { id: "seller-A" } } as any, res, next);
  return { next, res };
};

const createCode = async (discountCode: string) => {
  const next = jest.fn();
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await createDiscountCodes(
    {
      body: { public_name: "Winter sale", discountType: "percentage", discountValue: 10, discountCode },
      seller: { id: "seller-A" },
    } as any,
    res,
    next,
  );
  return { next, res };
};

beforeEach(() => {
  jest.clearAllMocks();
  store.discount_codes = [
    { id: ID, sellerId: "seller-A", discountCode: "SAVE10", discountType: "percentage", discountValue: 10, usedCount: 0, maxUses: 50 },
  ];
  // The order the abandoned checkout left behind: it carries the text, it holds no
  // claim (the cron released it) and it never completed, so there is no redemption.
  store.orders = [{ id: "order-1", status: "abandoned", couponCode: "SAVE10", isDeleted: false }];
  store.coupon_redemptions = [];
  store.coupon_user_usage = [];
  store.coupon_claims = [];
});

describe("deleting a code an order still names", () => {
  it("keeps the row rather than deleting it out from under the order", async () => {
    const { res } = await deleteCode();

    expect(store.discount_codes).toHaveLength(1);
    expect(store.discount_codes[0].id).toBe(ID);
    expect(store.discount_codes[0].deactivatedAt).toBeInstanceOf(Date);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("keeps the string out of circulation, so it cannot come back as a new code", async () => {
    await deleteCode();

    // The row still carries the text the order was priced under. Releasing it is what
    // let the same string return as a new code, whose terms every old order would
    // then render, because the screens resolve by text.
    expect(store.discount_codes[0].discountCode).toBe("SAVE10");
  });

  it("leaves the terms the order was priced under still readable by id", async () => {
    await deleteCode();

    const resolved = await (require("@packages/libs/prisma").default as any).discount_codes.findUnique({ where: { id: ID } });
    expect(resolved).toEqual(expect.objectContaining({ id: ID, discountType: "percentage", discountValue: 10 }));
  });

  it("says in the log which order count kept the row and its text", async () => {
    await deleteCode();

    const line = log().info.mock.calls[0][0] as string;
    expect(line).toContain("SAVE10");
    expect(line).toContain("kept because 1 order(s) still name it");
  });

  it("still deletes a code no order names and nothing else points at", async () => {
    store.orders = [{ id: "order-2", status: "abandoned", couponCode: "OTHER", isDeleted: false }];

    await deleteCode();

    expect(store.discount_codes).toHaveLength(0);
  });

  it("still releases the text when only rows that point at the id keep the row", async () => {
    // The other half of the arm: a redemption row keeps the row, but no order names the
    // string, so the seller can run the same campaign again - which is what the release
    // is for.
    store.orders = [];
    store.coupon_redemptions = [{ id: "redemption-1", couponId: ID, orderId: "order-9" }];

    await deleteCode();

    expect(store.discount_codes).toHaveLength(1);
    expect(store.discount_codes[0].deactivatedAt).toBeInstanceOf(Date);
    expect(store.discount_codes[0].discountCode).toBe(`deleted:${ID}`);
  });
});

describe("creating a code whose string an order still names", () => {
  it("refuses the re-creation, with the sentence the route already speaks", async () => {
    await deleteCode();
    const { next, res } = await createCode("SAVE10");

    // Verbatim: this is the existing refusal, not a new one. The row kept its text, so
    // the read the create route already makes finds it. Revert the delete route to
    // releasing the text and this case fails - the re-creation succeeds.
    expect(res.status).not.toHaveBeenCalledWith(201);
    expect(next.mock.calls[0][0].message).toBe("Discount code already available please use a different code!");
  });

  it("lets the seller create a different string straight away", async () => {
    await deleteCode();
    const { next, res } = await createCode("WINTER10");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
