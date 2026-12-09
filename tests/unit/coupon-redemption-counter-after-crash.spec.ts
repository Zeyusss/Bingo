// The window a crash leaves in row 698's counter, pinned rather than closed.
//
// The boot that builds the coupon redemption key also lowers `usedCount` for the
// coupons whose duplicate rows it deleted. It can only do that for rows IT deleted:
// the lowering is driven by `removedByCoupon`, which gains a coupon only when this
// process's own delete reported a row (coupon-redemption-index.ts:278). A process that
// dies after the deletes have committed and before that write lands therefore leaves
// the counter high, and no later boot repairs it - the next boot finds no duplicate
// keys, so the collapse returns with nothing to do, then creates the index and serves,
// and every boot after that returns as soon as it sees the index (:433).
//
// The repair is the hourly reconcile, and it does repair it: the write is
// direction-agnostic (`data: { usedCount: item.rows }`, coupon-usage-reconcile.ts:249-250)
// and a counter above the row count is one of the `differing` coupons it fixes.
//
// This case pins both halves. It is here so the limitation is a fact with a test rather
// than a sentence in a comment: when someone makes the boot repair a previous boot's
// counter, this is the case that changes. It does not defend the window, and it should
// not be read as saying the window is acceptable - only that it is what the code does
// today.
//
// The death is modelled by making the row count throw, which is the first thing the
// lowering does after the deletes have committed. From the store's point of view that is
// the same state a killed process leaves: rows gone, counter untouched, no index.
import {
  COUPON_REDEMPTION_ARCHIVE,
  COUPON_REDEMPTION_INDEX,
  collapseDuplicateRedemptionKeys,
  ensureCouponRedemptionIndex,
} from "../../apps/order-service/src/utils/coupon-redemption-index";
import { reconcileCouponUsage } from "../../apps/order-service/src/utils/coupon-usage-reconcile";

type Row = {
  id: string;
  couponId: string;
  userId: string;
  orderId: string | null;
  dedupeKey: string;
  createdAt: Date;
};

const COUPON = "507f1f77bcf86cd799439011";
const CODE = "EID20";
const BUYER = "507f1f77bcf86cd799439021";
const ORDER = "507f1f77bcf86cd799439031";

const twoRowsForOneUse = (): Row[] => [
  {
    id: "507f1f77bcf86cd7994390a1",
    couponId: COUPON,
    userId: BUYER,
    orderId: ORDER,
    dedupeKey: `o:${ORDER}|u:${BUYER}|c:${COUPON}`,
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
  },
  {
    id: "507f1f77bcf86cd7994390a2",
    couponId: COUPON,
    userId: BUYER,
    orderId: ORDER,
    dedupeKey: `o:${ORDER}|u:${BUYER}|c:${COUPON}`,
    createdAt: new Date("2026-12-01T10:00:00.400Z"),
  },
];

// One store, two boots. Everything the boot and the reconcile touch is here, so the
// second boot reads exactly what the first one left behind.
const store = {
  redemptions: [] as Row[],
  coupons: [] as Array<{ id: string; discountCode: string; usedCount?: number | null }>,
  indexes: [] as any[],
  archive: [] as any[],
  // Set to make the lowering's row count throw, which is the crash.
  rowCountThrows: false,
};

const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };

const client: any = {
  $runCommandRaw: async (command: any) => {
    if (command.listIndexes) return { cursor: { firstBatch: store.indexes } };
    if (command.createIndexes) {
      for (const index of command.indexes ?? []) store.indexes.push({ ...index });
      return { ok: 1 };
    }
    if (command.insert) {
      const writeErrors: any[] = [];
      for (const document of command.documents ?? []) {
        const id = document?._id?.$oid;
        if (store.archive.some((row) => row._id?.$oid === id)) {
          writeErrors.push({ code: 11000, errmsg: "duplicate key" });
          continue;
        }
        store.archive.push(document);
      }
      return writeErrors.length > 0 ? { writeErrors } : { ok: 1 };
    }
    if (command.aggregate) {
      // The one pipeline the collapse sends: match keyed rows, oldest first, group by
      // key, keep the groups with more than one row.
      const keyed = store.redemptions
        .filter((row) => typeof row.dedupeKey === "string" && row.dedupeKey > "")
        .slice()
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
      const groups = new Map<string, any[]>();
      for (const row of keyed) {
        const bucket = groups.get(row.dedupeKey) ?? [];
        bucket.push({ $oid: row.id });
        groups.set(row.dedupeKey, bucket);
      }
      const batch = [...groups.entries()]
        .filter(([, ids]) => ids.length > 1)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, ids]) => ({ _id: key, n: ids.length, ids }));
      return { cursor: { firstBatch: batch } };
    }
    if (command.count) {
      // counterIsAbsent: does this coupon's row lack a counter?
      const id = command.query?._id?.$oid;
      const coupon = store.coupons.find((row) => row.id === id);
      return { n: coupon && (coupon.usedCount === null || coupon.usedCount === undefined) ? 1 : 0 };
    }
    throw new Error(`unmodelled raw command ${JSON.stringify(Object.keys(command))}`);
  },
  coupon_redemptions: {
    findMany: async ({ where }: any) => {
      const ids: string[] = where?.id?.in ?? [];
      return store.redemptions.filter((row) => ids.includes(row.id));
    },
    deleteMany: async ({ where }: any) => {
      const before = store.redemptions.length;
      store.redemptions = store.redemptions.filter((row) => row.id !== where?.id);
      return { count: before - store.redemptions.length };
    },
    count: async ({ where }: any) => {
      if (store.rowCountThrows) throw new Error("the process died here");
      return store.redemptions.filter((row) => row.couponId === where?.couponId).length;
    },
    groupBy: async () => {
      const byCoupon = new Map<string, number>();
      for (const row of store.redemptions) {
        byCoupon.set(row.couponId, (byCoupon.get(row.couponId) ?? 0) + 1);
      }
      return [...byCoupon.entries()].map(([couponId, count]) => ({
        couponId,
        _count: { _all: count },
      }));
    },
  },
  discount_codes: {
    findUnique: async ({ where }: any) => {
      const coupon = store.coupons.find((row) => row.id === where?.id);
      return coupon ? { ...coupon } : null;
    },
    findMany: async () => store.coupons.map((row) => ({ ...row })),
    updateMany: async ({ where, data }: any) => {
      const coupon = store.coupons.find((row) => row.id === where?.id);
      if (!coupon) return { count: 0 };
      // The compare-and-set the boot and the reconcile both use: the stored value in
      // the filter, or nothing written.
      if ("usedCount" in where && coupon.usedCount !== where.usedCount) return { count: 0 };
      coupon.usedCount = data?.usedCount;
      return { count: 1 };
    },
  },
};

beforeEach(() => {
  store.redemptions = twoRowsForOneUse();
  store.coupons = [{ id: COUPON, discountCode: CODE, usedCount: 2 }];
  store.indexes = [];
  store.archive = [];
  store.rowCountThrows = false;
  jest.clearAllMocks();
});

describe("a boot that dies between the deletes and the counter", () => {
  it("leaves the counter high, and no later boot lowers it", async () => {
    // The first boot collapses the pair and dies at the lowering.
    store.rowCountThrows = true;
    await expect(
      ensureCouponRedemptionIndex(client, logger),
    ).rejects.toThrow("the process died here");

    // The deletes committed: one row per key, the removal on record, no index yet.
    expect(store.redemptions).toHaveLength(1);
    expect(store.archive).toHaveLength(1);
    expect(store.archive[0].keptId.$oid).toBe("507f1f77bcf86cd7994390a1");
    expect(store.indexes).toHaveLength(0);
    expect(store.coupons[0].usedCount).toBe(2);

    // The next boot has nothing to collapse - the rows are gone - so it creates the
    // index and serves, and the counter is still two against one row.
    store.rowCountThrows = false;
    const second = await ensureCouponRedemptionIndex(client, logger);
    expect(second).toEqual({ state: "created", name: COUPON_REDEMPTION_INDEX, groups: 0, removed: 0 });
    expect(store.redemptions).toHaveLength(1);
    expect(store.coupons[0].usedCount).toBe(2);

    // And every boot after that does no work at all, so nothing here will ever lower it.
    const third = await ensureCouponRedemptionIndex(client, logger);
    expect(third).toEqual({ state: "present", name: COUPON_REDEMPTION_INDEX, groups: 0, removed: 0 });
    expect(store.coupons[0].usedCount).toBe(2);

    // The repair is the hourly reconcile, which lowers a counter above the rows it can
    // see. This is the half that makes the window bounded in practice.
    const result = await reconcileCouponUsage({ prisma: client, logger, apply: true });
    expect(result.differing).toBe(1);
    expect(result.fixed).toBe(1);
    expect(store.coupons[0].usedCount).toBe(1);
  });

  it("lowers the counter in the same pass when the boot survives", async () => {
    // The control: the same collapse without the death lowers the counter to the row
    // count, which is what makes the first case a window rather than the design.
    const result = await collapseDuplicateRedemptionKeys(client, logger);
    expect(result).toEqual({ groups: 1, removed: 1 });
    expect(store.redemptions).toHaveLength(1);
    expect(store.coupons[0].usedCount).toBe(1);
    expect(store.archive[0].removedBy).toBe(COUPON_REDEMPTION_INDEX);
    expect(store.archive[0]._id.$oid).toBe("507f1f77bcf86cd7994390a2");
  });
});
