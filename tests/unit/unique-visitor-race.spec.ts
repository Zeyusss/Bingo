// Row 556. The unique-visitor counter was gated on a read taken before the write:
// findUnique, then an upsert that swallows a collision, then an increment if the
// read had found nothing. The read is stale by the time the write lands, so two
// first visits that race both read "nobody" and both increment. The double below
// is the database's side of that race: a unique store that enforces the compound
// key on create (P2002) and whose reads are stale, answering null the way a read
// taken before the other visit committed does.
const visitors = new Set<string>();

jest.mock("@packages/libs/prisma", () => {
  const key = (w: any) => `${w.shopId}:${w.userId}`;
  const prisma: any = {
    uniqueShopVisitors: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        await Promise.resolve();
        if (visitors.has(key(data))) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        visitors.add(key(data));
        return data;
      }),
      update: jest.fn(async () => ({})),
      upsert: jest.fn(async ({ where }: any) => {
        visitors.add(key(where.shopId_userId));
        return {};
      }),
    },
    shopAnalytics: {
      findUnique: jest.fn(async () => ({
        countryStats: null,
        cityStats: null,
        deviceStats: null,
        updatedAt: new Date(0),
      })),
      upsert: jest.fn(async () => ({})),
      create: jest.fn(),
    },
    // The shop-stat increment (row 428) is one `update` command on the client; this
    // file counts the commands that carry `totalVisitors`, so the answer only has to
    // say the row matched.
    $runCommandRaw: jest.fn(async () => ({ n: 1, nModified: 1 })),
    shops: { findUnique: jest.fn(async () => ({ id: "aaaaaaaaaaaaaaaaaaaaaaaa" })) },
    users: { findUnique: jest.fn(async () => ({ id: "u1" })) },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { updateShopAnalytics } from "../../apps/kafka-service/src/services/analytics.service";
import { trackShopVisitor } from "../../apps/seller-service/src/controllers/seller/analytics";

const db = prisma as any;
const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";

const kafkaIncrements = () =>
  db.$runCommandRaw.mock.calls.filter(
    (c: any[]) => c[0]?.updates?.[0]?.u?.$inc?.totalVisitors,
  ).length;
const sellerIncrements = () =>
  db.shopAnalytics.upsert.mock.calls.filter((c: any[]) => c[0].update.totalVisitors).length;

const track = async () => {
  const res: any = { status: jest.fn(() => res), json: jest.fn() };
  const next = jest.fn();
  await trackShopVisitor({ body: { shopId: SHOP }, user: { id: "u1" } } as any, res, next);
  expect(next).not.toHaveBeenCalled();
};

beforeEach(() => {
  jest.clearAllMocks();
  visitors.clear();
});

describe("a unique visitor counted once however many first visits race", () => {
  it("event path: two concurrent first visits add one visitor", async () => {
    const event = { shopId: SHOP, userId: "u1", action: "shop_visit" };
    await Promise.all([updateShopAnalytics(event), updateShopAnalytics(event)]);
    expect(kafkaIncrements()).toBe(1);
  });

  it("event path: a visitor whose row already exists is not counted again, whatever the stale read said", async () => {
    visitors.add(`${SHOP}:u1`);
    await updateShopAnalytics({ shopId: SHOP, userId: "u1", action: "shop_visit" });
    expect(kafkaIncrements()).toBe(0);
  });

  it("seller path: two concurrent first visits add one visitor", async () => {
    await Promise.all([track(), track()]);
    expect(sellerIncrements()).toBe(1);
  });

  it("seller path: a visitor whose row already exists is not counted again", async () => {
    visitors.add(`${SHOP}:u1`);
    await track();
    expect(sellerIncrements()).toBe(0);
  });
});
