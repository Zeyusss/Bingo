// The trust ladder's four numbers, read and written by the admin dashboard.
//
// Two things this file is here to pin. First, that the four are settable and validated: a threshold
// that turns out to be wrong against real trading has to be fixable without a deploy, which is the
// whole answer to a number chosen from arithmetic on a database with no data in it. Second, that a
// write leaves a row naming both sets of values - these numbers decide when every seller's money
// becomes withdrawable, so "who moved the fast rung to two orders" is a question the record answers.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    // The census the body carries: two aggregations and a list, all empty here. The census has its
    // own cases below; this arm exists so the settings cases do not depend on it.
    orders: { aggregateRaw: jest.fn(async () => []) },
    order_cases: { aggregateRaw: jest.fn(async () => []) },
    shops: { findMany: jest.fn(async () => []) },
    ledger_entries: { aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => undefined),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import {
  getTrustLadder,
  updateTrustLadder,
} from "../../apps/admin-service/src/controllers/admin/trust-ladder";
import {
  TRUST_ESTABLISHED_WAIT_DAYS,
  TRUST_LADDER_DEFAULTS,
  TRUST_NEW_SELLER_WAIT_DAYS,
  TRUST_RELEASE_BUFFER_DAYS,
} from "@packages/utils/trust-ladder";

const db = prisma as any;

beforeEach(() => {
  // `clearAllMocks` leaves queued once-values behind, and a queued value an earlier case never
  // consumed is answered to the wrong call: a case that refuses a body before reading the row leaves
  // its stub for the next case's read.
  jest.clearAllMocks();
  db.site_config.findFirst.mockReset();
  db.site_config.update.mockReset();
  db.site_config.create.mockReset();
  db.shops.findMany.mockReset();
  db.shops.findMany.mockResolvedValue([]);
  // The census and the "paid and not delivered" count are two calls to the same aggregation, run in
  // one `Promise.all`, so which one a queued answer reaches is a race. Each is answered by what it
  // asked for instead.
  db.orders.aggregateRaw.mockReset();
  db.orders.aggregateRaw.mockImplementation(async ({ pipeline }: any) =>
    pipeline?.[0]?.$match?.status === "Paid" ? [{ n: 0 }] : [],
  );
  db.order_cases.aggregateRaw.mockReset();
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.aggregateRaw.mockReset();
  db.ledger_entries.aggregateRaw.mockResolvedValue([]);
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const get = async (config: Record<string, unknown> | null) => {
  db.site_config.findFirst.mockResolvedValueOnce(config);
  const res = makeRes();
  await getTrustLadder({} as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const patch = async (body: Record<string, unknown>, stored: Record<string, unknown> | null = null) => {
  db.site_config.findFirst.mockResolvedValueOnce(
    stored ? { id: "cfg_1", ...stored } : { id: "cfg_1" },
  );
  db.site_config.update.mockImplementationOnce(async ({ data }: any) => ({ id: "cfg_1", ...data }));
  const res = makeRes();
  await updateTrustLadder({ body } as any, res, jest.fn());
  return res;
};

describe("reading the ladder", () => {
  it("answers the starting values, and says that none of them was set", async () => {
    const body = await get({});

    expect(body.thresholds.minDeliveredOrders).toBe(TRUST_LADDER_DEFAULTS.minDeliveredOrders);
    expect(body.thresholds.maxCaseRateBps).toBe(TRUST_LADDER_DEFAULTS.maxCaseRateBps);
    expect(body.thresholds.minAccountAgeDays).toBe(TRUST_LADDER_DEFAULTS.minAccountAgeDays);
    expect(body.thresholds.releaseBufferDays).toBe(TRUST_RELEASE_BUFFER_DAYS);
    expect(body.stored).toEqual({
      minDeliveredOrders: false,
      maxCaseRateBps: false,
      minAccountAgeDays: false,
      releaseBufferDays: false,
    });
    // An empty box and a starting value must not look the same on the screen.
    expect(body.startingValues.minDeliveredOrders).toBe(TRUST_LADDER_DEFAULTS.minDeliveredOrders);
  });

  it("sends the two waits as the decision they are, not as settings", async () => {
    const body = await get({});

    // The waits are the shape of the ladder: a screen prints them and does not edit them, because a
    // platform that could make the fast rung slower than the slow one has a ladder with no rungs.
    expect(body.waits).toEqual({
      newSellerDays: TRUST_NEW_SELLER_WAIT_DAYS,
      establishedDays: TRUST_ESTABLISHED_WAIT_DAYS,
    });
    expect(body.caseWindowDays).toBe(90);
  });

  it("names a stored number the band refuses instead of applying it", async () => {
    const body = await get({ trustEstablishedMinDeliveredOrders: 99_999 });

    expect(body.thresholds.minDeliveredOrders).toBe(TRUST_LADDER_DEFAULTS.minDeliveredOrders);
    expect(body.stored.minDeliveredOrders).toBe(true);
    expect(body.invalidStored).toEqual({ minDeliveredOrders: 99_999 });
  });
});

describe("writing the ladder", () => {
  it("takes a whole number in the band and records both sets of values", async () => {
    const res = await patch({ minDeliveredOrders: 12 }, {
      trustEstablishedMinDeliveredOrders: TRUST_LADDER_DEFAULTS.minDeliveredOrders,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].thresholds.minDeliveredOrders).toBe(12);
    const [, action, target, metadata] = (auditAdminAction as jest.Mock).mock.calls[0];
    expect(action).toBe("settings.trust_ladder");
    expect(target).toEqual({ type: "settings", id: "cfg_1", label: "trust ladder" });
    // Before and after, not just after: a threshold change is read by whoever asks why a seller's
    // wait moved, and the old number is the other half of the answer.
    expect(metadata.fields).toEqual(["minDeliveredOrders"]);
    expect(metadata.before.minDeliveredOrders).toBe(TRUST_LADDER_DEFAULTS.minDeliveredOrders);
    expect(metadata.after.minDeliveredOrders).toBe(12);
  });

  it("takes zero where zero is a decision, and does not read it as an empty box", async () => {
    const res = await patch({ maxCaseRateBps: 0 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].thresholds.maxCaseRateBps).toBe(0);
    expect(res.json.mock.calls[0][0].stored.maxCaseRateBps).toBe(true);
  });

  it("refuses an empty box, a number outside the band and a number that is not whole", async () => {
    for (const body of [
      { minDeliveredOrders: "" },
      { minDeliveredOrders: -1 },
      { maxCaseRateBps: 10_001 },
      { minAccountAgeDays: 2.5 },
      { releaseBufferDays: "many" },
    ]) {
      const res = await patch(body);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(db.site_config.update).not.toHaveBeenCalled();
      expect(auditAdminAction).not.toHaveBeenCalled();
    }
  });

  it("refuses a body that names none of the four", async () => {
    const res = await patch({ somethingElse: 4 });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.site_config.update).not.toHaveBeenCalled();
  });

  it("creates the config row rather than failing on a database that has none", async () => {
    db.site_config.findFirst.mockResolvedValue(null);
    db.site_config.create.mockImplementationOnce(async ({ data }: any) => ({ id: "cfg_new", ...data }));
    const res = makeRes();

    await updateTrustLadder({ body: { releaseBufferDays: 5 } } as any, res, jest.fn());

    expect(db.site_config.create).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].thresholds.releaseBufferDays).toBe(5);
  });
});

describe("the census the card prints", () => {
  it("counts the sellers on each rung from the same decision the ledger makes", async () => {
    const now = Date.now();
    db.shops.findMany.mockResolvedValueOnce([
      // Established: enough delivered orders, an old enough account, no cases.
      { id: "shop-established", sellers: { createdAt: new Date(now - 400 * 86400000), releaseDelayDays: null } },
      // New: a young account.
      { id: "shop-new", sellers: { createdAt: new Date(now - 10 * 86400000), releaseDelayDays: null } },
      // An admin's own number, which is not a rung.
      { id: "shop-override", sellers: { createdAt: new Date(now - 400 * 86400000), releaseDelayDays: 30 } },
    ]);
    db.orders.aggregateRaw.mockImplementation(async ({ pipeline }: any) =>
      pipeline?.[0]?.$match?.status === "Paid"
        ? [{ n: 0 }]
        : [
            { _id: "shop-established", all: 40, inWindow: 40 },
            { _id: "shop-new", all: 40, inWindow: 40 },
            { _id: "shop-override", all: 40, inWindow: 40 },
          ],
    );

    const body = await get({});

    expect(body.census.sellers).toBe(3);
    expect(body.census.established).toBe(1);
    expect(body.census.new).toBe(1);
    expect(body.census.override).toBe(1);
  });

  it("counts the orders whose money is paid and not yet delivered, and the releases already written", async () => {
    db.orders.aggregateRaw.mockImplementation(async ({ pipeline }: any) =>
      pipeline?.[0]?.$match?.status === "Paid" ? [{ n: 7 }] : [],
    );
    db.ledger_entries.aggregateRaw.mockImplementation(async () => [{ n: 12 }]);

    const body = await get({});

    // The two numbers an admin wants before moving a threshold: how much is in flight, and how many
    // release dates are already written on a row and will not move.
    expect(body.census.ordersPaidNotDelivered).toBe(7);
    expect(body.census.releasesWritten).toBe(12);
  });
});
