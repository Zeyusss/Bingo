// Deleting a code and creating it again with the same text gives every buyer a
// fresh allowance for it. That is the decision, not a defect: a re-created code
// is a new campaign with its own allowance, which is what a seller means by
// deleting one campaign and running another.
//
// The per-user limit lives on coupon_user_usage, keyed on the coupon row's id
// (the couponId_userId unique key). The delete route keeps the old row when
// anything points at it - deactivated, its text released - so the buyer's
// allowance, their redemption rows and any claim a checkout is still holding
// keep pointing at a row that still exists and still means the code they used.
// The new row has its own id, so it starts with no allowance for anybody.
//
// Keeping the row is what makes the fresh allowance safe. While the old row was
// deleted outright, the two ways of naming a coupon disagreed: counters were
// written by id and the cancel path decremented by text, so a cancel for the old
// code landed on whichever new row had taken its text. The text is now released
// at the delete and every counter write is by id, so nothing crosses over.
//
// This walks the sequence through the real claim, cart, delete, revalidation and
// reconcile code against a small in-memory store.
import { transactionView } from "../helpers/interactive-transaction-fixture";

const mockHolder: { prisma: any } = { prisma: null };

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_target, property: string) => mockHolder.prisma[property],
    },
  ),
}));

import {
  claimCouponForCheckout,
  ensureCouponUsageDocument,
} from "../../apps/order-service/src/utils/coupon-claim";
import { reconcileCouponUsage } from "../../apps/order-service/src/utils/coupon-usage-reconcile";
import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";
import {
  PriceChangedError,
  revalidateSessionTotal,
} from "../../apps/order-service/src/utils/resolve-cart-pricing";
import { deleteDiscountCode } from "../../apps/product-service/src/controllers/product/discounts";

type Row = Record<string, any>;

const hex = (value: number) => value.toString(16).padStart(24, "0");

// The subset of a Prisma where clause this store has to understand: equality,
// null (which also matches a field that is not there, as Mongo's does), in, the
// four range comparisons, and NOT over another clause.
const matches = (row: Row, where: Row = {}): boolean => {
  for (const [key, condition] of Object.entries(where)) {
    if (key === "NOT") {
      if (matches(row, condition as Row)) return false;
      continue;
    }
    const value = row[key] ?? null;
    if (condition === null) {
      if (value !== null) return false;
      continue;
    }
    if (condition instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== condition.getTime()) return false;
      continue;
    }
    if (condition && typeof condition === "object") {
      const clause = condition as Row;
      if ("in" in clause && !(clause.in as unknown[]).includes(value)) return false;
      if ("lt" in clause && !(value !== null && value < clause.lt)) return false;
      if ("lte" in clause && !(value !== null && value <= clause.lte)) return false;
      if ("gt" in clause && !(value !== null && value > clause.gt)) return false;
      if ("gte" in clause && !(value !== null && value >= clause.gte)) return false;
      continue;
    }
    if (value !== condition) return false;
  }
  return true;
};

/** Whether a where clause carries an `AND` or `OR` anywhere, which `matches` above cannot read. */
const hasAndOr = (where: Row): boolean =>
  Object.entries(where ?? {}).some(
    ([key, value]) =>
      key === "AND" ||
      key === "OR" ||
      (Array.isArray(value) ? value.some((entry) => hasAndOr(entry as Row)) : value && typeof value === "object" ? hasAndOr(value as Row) : false),
  );

const makeStore = () => {
  const tables: Record<string, Row[]> = {
    discount_codes: [],
    coupon_redemptions: [],
    coupon_claims: [],
    coupon_user_usage: [],
    orders: [],
    products: [],
    shops: [],
  };
  let sequence = 0;
  const nextId = () => hex(++sequence);
  const rows = (table: string, where: Row = {}) => tables[table].filter((row) => matches(row, where));
  const insert = (table: string, data: Row): Row => {
    const row = { id: data.id ?? nextId(), ...data };
    tables[table].push(row);
    return row;
  };

  const prisma: any = {
    // The claim path runs on a transaction; this store has no rollbacks, and
    // nothing here depends on one.
    $transaction: async (run: any) => run(transactionView(prisma)),
    discount_codes: {
      findUnique: async ({ where }: any) => rows("discount_codes", where)[0] ?? null,
      findMany: async ({ where }: any = {}) => rows("discount_codes", where),
      delete: async ({ where }: any) => {
        const at = tables.discount_codes.findIndex((row) => matches(row, where));
        if (at < 0) throw new Error("discount_codes.delete matched nothing");
        return tables.discount_codes.splice(at, 1)[0];
      },
      updateMany: async ({ where, data }: any) => {
        const hit = rows("discount_codes", where);
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      // The deactivation the delete route writes instead of a delete. One row, by
      // id, and a miss throws the way Prisma's P2025 does.
      update: async ({ where, data }: any) => {
        const row = rows("discount_codes", where)[0];
        if (!row) throw Object.assign(new Error("not found"), { code: "P2025" });
        Object.assign(row, data);
        return row;
      },
    },
    // The delete route's fourth count: orders still carrying the code's text.
    orders: {
      count: async ({ where }: any = {}) => rows("orders", where).length,
    },
    coupon_redemptions: {
      count: async ({ where }: any = {}) => rows("coupon_redemptions", where).length,
      groupBy: async ({ by }: any) => {
        const key = by[0] as string;
        const counts = new Map<string, number>();
        for (const row of tables.coupon_redemptions) {
          counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
        }
        return [...counts].map(([value, count]) => ({ [key]: value, _count: { _all: count } }));
      },
    },
    coupon_claims: {
      count: async ({ where }: any = {}) => rows("coupon_claims", where).length,
      findMany: async ({ where }: any = {}) => rows("coupon_claims", where),
      findUnique: async ({ where }: any) => rows("coupon_claims", where)[0] ?? null,
      deleteMany: async ({ where }: any = {}) => {
        const hit = rows("coupon_claims", where);
        tables.coupon_claims = tables.coupon_claims.filter((row) => !hit.includes(row));
        return { count: hit.length };
      },
      upsert: async ({ where, create, update }: any) => {
        const existing = rows("coupon_claims", where)[0];
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        return insert("coupon_claims", { ...create });
      },
    },
    coupon_user_usage: {
      count: async ({ where }: any = {}) => rows("coupon_user_usage", where).length,
      findUnique: async ({ where }: any) => {
        const key = where.couponId_userId;
        return rows("coupon_user_usage", { couponId: key.couponId, userId: key.userId })[0] ?? null;
      },
      create: async ({ data }: any) => {
        const clash = rows("coupon_user_usage", { couponId: data.couponId, userId: data.userId })[0];
        if (clash) throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        return insert("coupon_user_usage", { ...data });
      },
      updateMany: async ({ where, data }: any) => {
        const hit = rows("coupon_user_usage", where);
        for (const row of hit) {
          if (data.count?.increment) row.count += data.count.increment;
          if (data.count?.decrement) row.count -= data.count.decrement;
        }
        return { count: hit.length };
      },
    },
    products: { findMany: async () => tables.products },
    shops: { findMany: async ({ where }: any = {}) => rows("shops", where) },
    $runCommandRaw: async ({ count, query }: any) => {
      const where: Row = { ...query };
      if (where._id?.$oid) {
        where.id = where._id.$oid;
        delete where._id;
      }
      return { n: rows(count, where).length };
    },
  };

  // Every `where` this store was handed, recorded at the delegate the module called rather than read
  // out of the module's source. The matcher above reads equality, null, `in`, the four comparisons and
  // `NOT`; it has no reading for `AND` or `OR`, so a clause carrying one would be ignored and a case
  // would be green on a wider query than production asks. The case below pins that it never is.
  const asked: Row[] = [];
  for (const delegate of Object.values(prisma)) {
    if (!delegate || typeof delegate !== "object") continue;
    for (const [name, fn] of Object.entries(delegate as Record<string, any>)) {
      (delegate as any)[name] = async (args: any) => {
        if (args && typeof args === "object" && args.where && typeof args.where === "object") asked.push(args.where);
        return fn(args);
      };
    }
  }

  return { prisma, tables, insert, asked };
};

const BUYER = "buyer-1";

const setup = () => {
  const store = makeStore();
  mockHolder.prisma = store.prisma;
  const shop = store.insert("shops", { id: hex(101), sellerId: "seller-A" });
  const product = store.insert("products", {
    id: hex(102),
    title: "Mug",
    shopId: shop.id,
    stock: 5,
    sale_price: 100,
    regular_price: 100,
    status: "Active",
    discount_codes: [],
    sizes: [],
    colors: [],
    personalizationEnabled: false,
    personalizationRequired: false,
  });
  const code = store.insert("discount_codes", {
    id: hex(103),
    discountCode: "SAVE10",
    discountType: "percentage",
    discountValue: 10,
    sellerId: "seller-A",
    perUserLimit: 1,
    maxUses: null,
    usedCount: 0,
    expiresAt: null,
    public_name: "SAVE10",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  product.discount_codes = [code.id];
  return { store, shop, product, code, asked: store.asked };
};

const cartLines = (product: Row) => [
  {
    id: product.id,
    title: product.title,
    shopId: product.shopId,
    quantity: 1,
    sale_price: product.sale_price,
    regular_price: product.regular_price,
    discount_codes: product.discount_codes,
    selectedOptions: {},
    personalizationData: null,
    variantKey: "",
  },
];

const claim = (couponId: string, sessionId: string) =>
  claimCouponForCheckout({
    prisma: mockHolder.prisma,
    couponId,
    userId: BUYER,
    sessionId,
    perUserLimit: 1,
  });

const seedAllowance = (couponId: string) =>
  ensureCouponUsageDocument({
    prisma: mockHolder.prisma,
    couponId,
    userId: BUYER,
    perUserLimit: 1,
  });

// What completeOrders does in one transaction: the claim row goes, the redemption
// row is written, and the code's usedCount goes up by one. The buyer's allowance
// keeps the use, because the use is now spent rather than held.
const completeOrder = async (store: any, code: Row, sessionId: string) => {
  await store.prisma.coupon_claims.deleteMany({ where: { sessionId } });
  store.insert("coupon_redemptions", { couponId: code.id, userId: BUYER, orderId: hex(900) });
  code.usedCount = (code.usedCount ?? 0) + 1;
};

const deleteThroughTheRoute = async (couponId: string) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await deleteDiscountCode(
    { params: { id: couponId }, seller: { id: "seller-A" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  mockHolder.prisma = null;
});

it("refuses the buyer's second use while the code still exists", async () => {
  const { store, product, code } = setup();

  await seedAllowance(code.id);
  await expect(claim(code.id, "sess-1")).resolves.toMatchObject({ ok: true });
  await completeOrder(store, code, "sess-1");

  await seedAllowance(code.id);
  await expect(claim(code.id, "sess-2")).resolves.toEqual({ ok: false, reason: "per-user" });
  // The cart refuses them first, with the sentence that says why. The refusal the
  // buyer meets is this one, not the claim's.
  await expect(resolveCouponFromDb("SAVE10", cartLines(product), BUYER)).rejects.toThrow(
    "You have already used this coupon.",
  );
});

it("lets the same buyer use the same code text again after a delete and a re-create", async () => {
  const { store, product, code } = setup();

  await seedAllowance(code.id);
  await expect(claim(code.id, "sess-1")).resolves.toMatchObject({ ok: true });
  await completeOrder(store, code, "sess-1");
  await seedAllowance(code.id);
  await expect(claim(code.id, "sess-2")).resolves.toEqual({ ok: false, reason: "per-user" });

  // The seller deletes the code through the real route.
  const { res } = await deleteThroughTheRoute(code.id);
  expect(res.status).toHaveBeenCalledWith(200);

  // What the delete left: the row, marked and no longer holding the text, and
  // the two rows that point at it, still pointing at something that exists.
  const retired = store.tables.discount_codes.find((row) => row.id === code.id);
  expect(retired).toBeDefined();
  expect(retired?.deactivatedAt).toBeInstanceOf(Date);
  expect(retired?.discountCode).toBe(`deleted:${code.id}`);
  expect(store.tables.coupon_redemptions.filter((row) => row.couponId === code.id)).toHaveLength(1);
  expect(store.tables.coupon_user_usage.find((row) => row.couponId === code.id)?.count).toBe(1);
  // The text is free again, which is what lets the seller run the same campaign.
  expect(store.tables.discount_codes.filter((row) => row.discountCode === "SAVE10")).toHaveLength(0);

  // The seller creates the code again: same text, new id, attached to the product.
  // What the create route writes: the same text, a new row, no deactivation.
  const again = store.insert("discount_codes", {
    ...code,
    id: hex(104),
    discountCode: "SAVE10",
    deactivatedAt: null,
    usedCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  product.discount_codes = [again.id];

  // The same buyer, the same code text, a fresh allowance. The cart accepts it,
  // and then the checkout takes the use. This is the reset: the same code text
  // is worth a second use to the buyer who already spent one.
  await seedAllowance(again.id);
  await expect(resolveCouponFromDb("SAVE10", cartLines(product), BUYER)).resolves.toMatchObject({
    code: "SAVE10",
  });
  await expect(claim(again.id, "sess-3")).resolves.toMatchObject({ ok: true });
  expect(store.tables.coupon_user_usage.filter((row) => row.couponId === again.id)).toHaveLength(1);
});

it("refuses a session still holding the deleted code at revalidation", async () => {
  const { product, code } = setup();
  const session = {
    cart: [{ id: product.id, quantity: 1 }],
    totalAmount: 90,
    coupon: { code: "SAVE10", discountAmount: 10 },
  };

  // While the code is there, the session revalidates.
  await expect(
    revalidateSessionTotal(session, { userId: BUYER, sessionId: "sess-1" }),
  ).resolves.toBeUndefined();

  await deleteThroughTheRoute(code.id);

  // The code is gone and the session is refused, which is the first consequence
  // the delete has and the one that protects the frozen total.
  await expect(
    revalidateSessionTotal(session, { userId: BUYER, sessionId: "sess-1" }),
  ).rejects.toBeInstanceOf(PriceChangedError);
});

it("leaves nothing dangling: the rows a delete keeps point at a row that is still there", async () => {
  const { store, code } = setup();

  await seedAllowance(code.id);
  await expect(claim(code.id, "sess-1")).resolves.toMatchObject({ ok: true });
  await completeOrder(store, code, "sess-1");
  await deleteThroughTheRoute(code.id);

  const logged: string[] = [];
  const result = await reconcileCouponUsage({
    prisma: store.prisma,
    apply: true,
    logger: {
      info: (line: string) => logged.push(line),
      warning: (line: string) => logged.push(line),
      error: (line: string) => logged.push(line),
    },
  });

  // The redemption row outlives the code's life as a redeemable thing, and it
  // still names a coupon row: nothing to report as dangling, and the counter the
  // cancel path will decrement is the one that counted this use.
  expect(result.danglingRows).toBe(0);
  expect(store.tables.coupon_redemptions).toHaveLength(1);
  expect(logged.join("\n")).not.toContain("which no longer exists");
});

it("revalidates an old session against the re-created code, because a session holds the code text", async () => {
  const { store, product, code } = setup();
  // A session's frozen coupon is the code as text, not the row it came from, so
  // the same delete-and-re-create shows up a second way: while the old session is
  // still alive and the seller has attached the new row to the product, the
  // session revalidates against the new row and its buyer's allowance for the new
  // row. This is the same fact as the reset above, not a separate defect.
  const session = {
    cart: [{ id: product.id, quantity: 1 }],
    totalAmount: 90,
    coupon: { code: "SAVE10", discountAmount: 10 },
  };
  await deleteThroughTheRoute(code.id);
  await expect(
    revalidateSessionTotal(session, { userId: "buyer-2", sessionId: "sess-9" }),
  ).rejects.toBeInstanceOf(PriceChangedError);

  // What the create route writes: the same text, a new row, no deactivation.
  const again = store.insert("discount_codes", {
    ...code,
    id: hex(105),
    discountCode: "SAVE10",
    deactivatedAt: null,
    usedCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  product.discount_codes = [again.id];

  await expect(
    revalidateSessionTotal(session, { userId: "buyer-2", sessionId: "sess-9" }),
  ).resolves.toBeUndefined();
});

describe("the questions the module asks the store", () => {
  it("are all flat, because the store's matcher reads no AND and no OR", async () => {
    // A claim, its allowance seed and the delete route are the paths this file drives, so their
    // wheres are the ones the matcher above has to understand. If this reds, the module started
    // composing a clause the matcher ignores - widen the matcher in the same cut, deliberately,
    // rather than letting the case it silently weakened stay green.
    const { code, asked } = setup();

    await seedAllowance(code.id);
    await claim(code.id, "sess-1");
    await deleteThroughTheRoute(code.id);

    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter(hasAndOr)).toEqual([]);
  });
});
