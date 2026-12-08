// The commission rate is a setting an admin changes, not a constant in the code.
//
// Three properties make that safe, and each has a case below. The charge follows
// the setting. A database with no setting charges the default rather than zero -
// a zero that arrives by absence is free commission on every order until
// somebody notices. And a rate change never rewrites an order already paid: the
// fee is snapshotted onto `orders.platformFeeMinor` when the order is charged,
// and every reader reads that column rather than recomputing from the rate.
//
// The write side is a money action, so it is refused outside the band and it
// leaves an audit row with the rate before and after.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: {
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn() }));
jest.mock("@packages/libs/audit/audit-log", () => ({
  writeAuditLog: jest.fn(),
  reportAuditFailure: jest.fn(),
  // The real one keeps ids and fixed words only; the assertion here is about the
  // numbers going in, so the pass-through is enough.
  safeAuditMetadata: (metadata: any) => metadata ?? {},
}));

import prisma from "@packages/libs/prisma";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import {
  PLATFORM_FEE_RATE,
  PLATFORM_FEE_RATE_MAX,
  isPlatformFeeRate,
  platformFeeMinorUnits,
} from "@packages/utils/platform-fee";
import { orderMoneyOf } from "@packages/utils/order-money";
import { currentPlatformFeeRate } from "../../apps/order-service/src/utils/platform-fee-rate";
import {
  getPlatformFeeRate,
  updatePlatformFeeRate,
} from "../../apps/admin-service/src/controllers/admin/platform-fee-rate";

const db = prisma as any;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.site_config.findFirst.mockResolvedValue(null);
  db.site_config.update.mockResolvedValue({ id: "cfg-1" });
  db.site_config.create.mockResolvedValue({ id: "cfg-1" });
});

describe("the rate a new charge uses", () => {
  it("is the stored setting", async () => {
    db.site_config.findFirst.mockResolvedValue({ platformFeeRate: 0.15 });

    const rate = await currentPlatformFeeRate();

    expect(rate).toBe(0.15);
    // And the charge follows it: 15% of 200 EGP is 3,000 piastres.
    expect(platformFeeMinorUnits(200, rate)).toBe(3000);
  });

  it("takes the seller id an override will need, and ignores it today", async () => {
    // The answer was one global rate. The id is in the signature so that adding
    // an override later is a branch inside this function rather than a change to
    // the charge and every other caller.
    db.site_config.findFirst.mockResolvedValue({ platformFeeRate: 0.12 });

    expect(await currentPlatformFeeRate("seller-1")).toBe(0.12);
    expect(await currentPlatformFeeRate(null)).toBe(0.12);
    expect(await currentPlatformFeeRate()).toBe(0.12);
  });

  it("is the default when nothing has been set, never zero", async () => {
    db.site_config.findFirst.mockResolvedValue(null);

    expect(await currentPlatformFeeRate()).toBe(PLATFORM_FEE_RATE);
    expect(PLATFORM_FEE_RATE).toBeGreaterThan(0);
  });

  // The other half of "never zero": zero is a rate an admin can choose, so it has
  // to be charged as zero rather than read as absence and replaced by the
  // default. Absent and zero are the same value to a truthiness test, and this is
  // the one site where that would turn a waived commission into a 10% one.
  it("charges a stored zero as zero, not as the default", async () => {
    db.site_config.findFirst.mockResolvedValue({ platformFeeRate: 0 });

    const rate = await currentPlatformFeeRate();

    expect(rate).toBe(0);
    // And the charge follows it: nothing is taken on a 200 EGP order.
    expect(platformFeeMinorUnits(200, rate)).toBe(0);
  });

  it("is the default when the stored value is not a rate", async () => {
    // 10 typed where 0.10 was meant. Charging it would take 1000% of an order.
    db.site_config.findFirst.mockResolvedValue({ platformFeeRate: 10 });

    expect(await currentPlatformFeeRate()).toBe(PLATFORM_FEE_RATE);
  });

  it("is the default when the setting cannot be read at all", async () => {
    db.site_config.findFirst.mockRejectedValue(new Error("mongo is down"));

    expect(await currentPlatformFeeRate()).toBe(PLATFORM_FEE_RATE);
  });
});

describe("the admin write", () => {
  it("reports the default and says nobody has set it", async () => {
    db.site_config.findFirst.mockResolvedValue(null);
    const res = makeRes();

    await getPlatformFeeRate({} as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.rate).toBe(PLATFORM_FEE_RATE);
    expect(res.body.stored).toBe(false);
  });

  // A stored value the platform will not charge is not the same as no value:
  // the row holds 10, and the screen has to say that instead of claiming nobody
  // has set anything while the default is being charged.
  it("says the stored rate is invalid rather than that nothing is set", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "cfg-1", platformFeeRate: 10 });
    const res = makeRes();

    await getPlatformFeeRate({} as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.rate).toBe(PLATFORM_FEE_RATE);
    expect(res.body.stored).toBe(false);
    expect(res.body.invalidStoredRate).toBe(10);
  });

  it("reports nothing invalid when the row has never been set", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "cfg-1", platformFeeRate: null });
    const res = makeRes();

    await getPlatformFeeRate({} as any, res, jest.fn());

    expect(res.body.rate).toBe(PLATFORM_FEE_RATE);
    expect(res.body.invalidStoredRate).toBeNull();
  });

  it("saves a rate and leaves the before and after in the audit trail", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "cfg-1", platformFeeRate: 0.1 });
    const res = makeRes();

    await updatePlatformFeeRate({ body: { rate: 0.125 }, user: { id: "admin-1" } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(db.site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg-1" },
      data: { platformFeeRate: 0.125 },
    });
    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "admin",
        actorId: "admin-1",
        action: "settings.platform_fee_rate",
        metadata: expect.objectContaining({ rateFrom: 0.1, rateTo: 0.125 }),
      }),
    );
  });

  it("takes a form's percent string and stores the fraction", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "cfg-1", platformFeeRate: null });
    const res = makeRes();

    await updatePlatformFeeRate({ body: { rate: "0.12" } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(db.site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg-1" },
      data: { platformFeeRate: 0.12 },
    });
  });

  it("refuses a rate outside the band, and writes nothing", async () => {
    for (const rate of [1.5, -0.1, PLATFORM_FEE_RATE_MAX + 0.01]) {
      const res = makeRes();
      await updatePlatformFeeRate({ body: { rate } } as any, res, jest.fn());

      expect(res.statusCode).toBe(400);
      expect(db.site_config.update).not.toHaveBeenCalled();
    }
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a rate that is not a number", async () => {
    for (const rate of ["abc", "", null, undefined, {}, NaN]) {
      const res = makeRes();
      await updatePlatformFeeRate({ body: { rate } } as any, res, jest.fn());

      expect(res.statusCode).toBe(400);
    }
    expect(db.site_config.update).not.toHaveBeenCalled();
  });

  it("accepts the ends of the band", () => {
    // Zero is a waived commission and the ceiling is the guard; both are legal
    // values, which is what stops the check being a check on 10%.
    expect(isPlatformFeeRate(0)).toBe(true);
    expect(isPlatformFeeRate(PLATFORM_FEE_RATE_MAX)).toBe(true);
  });
});

describe("an order already paid", () => {
  it("keeps the fee it was charged when the rate changes", () => {
    // What payment.ts writes at charge time: 10% of a 200 EGP order.
    const order = {
      total: 200,
      platformFeeMinor: 2000,
      paymentMethod: "Credit Card",
      refundedMinor: null,
      refundStatus: null,
      refundUnattributedAt: null,
    };

    const before = orderMoneyOf(order as any);
    // The admin doubles the rate. A reader that recomputed from the rate would
    // now report a 40 EGP fee on an order that was charged 20.
    const wouldChargeNow = platformFeeMinorUnits(200, 0.2);
    const after = orderMoneyOf(order as any);

    expect(before.platformFee).toBe(20);
    expect(after).toEqual(before);
    expect(wouldChargeNow).toBe(4000);
  });
});
