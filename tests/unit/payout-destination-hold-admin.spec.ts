// The payout destination hold is a setting an admin changes, and the screen has to be able to tell
// three states apart - never set, set to a figure, or holding a number the band refuses.
//
// The row it comes from: the hold landed as a column with a default and no door, so nothing could
// change it. This is the door, and what it has to get right is the band. Zero is refused rather
// than accepted, because a hold of zero is not a shorter hold - it is the absence of the defence
// that stops an account takeover paying out before the seller notices - and a typo must not hold a
// shop for a year. Every write is audited with the figure before it, the same record the
// withdrawals switch carries.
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
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => undefined),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import {
  getPayoutDestinationHold,
  updatePayoutDestinationHold,
} from "../../apps/admin-service/src/controllers/admin/payout-destination-hold";
import {
  PAYOUT_DESTINATION_HOLD_BOUNDS,
  PAYOUT_DESTINATION_HOLD_DAYS,
} from "@packages/utils/seller-payout-destinations";

beforeEach(() => {
  jest.clearAllMocks();
  // `clearAllMocks` empties the call log and leaves queued `mockResolvedValueOnce` answers in
  // place, so a case that reads the config would hand its answer to the next one. The read is
  // reset rather than cleared, which is what makes the "no row yet" case meet a real absence.
  (prisma as any).site_config.findFirst.mockReset();
  (prisma as any).site_config.update.mockReset();
  (prisma as any).site_config.create.mockReset();
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const get = async (stored: unknown) => {
  (prisma as any).site_config.findFirst.mockResolvedValueOnce({ payoutDestinationHoldDays: stored });
  const res = makeRes();
  await getPayoutDestinationHold({} as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const patch = async (raw: unknown) => {
  (prisma as any).site_config.findFirst.mockResolvedValueOnce({ id: "cfg_1", payoutDestinationHoldDays: 5 });
  (prisma as any).site_config.update.mockResolvedValueOnce({});
  const res = makeRes();
  await updatePayoutDestinationHold({ body: { holdDays: raw }, user: { id: "admin-1" } } as any, res, jest.fn());
  return res;
};

describe("reading the hold", () => {
  it("says the default is in force when nobody has set one", async () => {
    const body = await get(null);
    expect(body).toMatchObject({
      holdDays: PAYOUT_DESTINATION_HOLD_DAYS,
      stored: false,
      neverSet: true,
      invalidStoredHold: null,
    });
  });

  it("answers the stored figure and the band it sits in", async () => {
    const body = await get(12);
    expect(body).toMatchObject({ holdDays: 12, stored: true, neverSet: false });
    expect(body.minHoldDays).toBe(PAYOUT_DESTINATION_HOLD_BOUNDS.min);
    expect(body.maxHoldDays).toBe(PAYOUT_DESTINATION_HOLD_BOUNDS.max);
  });

  it("names a stored value the band refuses instead of printing it as the rule", async () => {
    // A row seeded in hours is the shape this catches: 24 is outside a 1-to-30 band of DAYS, and a
    // screen that printed it would tell an admin the platform holds destinations for 24 days.
    const body = await get(240);
    expect(body).toMatchObject({
      holdDays: PAYOUT_DESTINATION_HOLD_DAYS,
      stored: false,
      neverSet: true,
      invalidStoredHold: 240,
    });
  });
});

describe("writing the hold", () => {
  it("saves a figure in the band and records who changed it, with the figure before", async () => {
    const res = await patch(7);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 7, stored: true });
    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { payoutDestinationHoldDays: 7 },
    });
    expect(auditAdminAction).toHaveBeenCalledWith(
      expect.anything(),
      "settings.payout_destination_hold",
      expect.objectContaining({ type: "settings" }),
      { holdDaysFrom: 5, holdDaysTo: 7 },
    );
  });

  it("refuses zero, a figure past the band, a fraction and an empty box, and writes nothing", async () => {
    for (const raw of [0, PAYOUT_DESTINATION_HOLD_BOUNDS.max + 1, 1.5, "", "  "]) {
      const res = await patch(raw);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(String(res.json.mock.calls[0][0].message)).toMatch(/whole number of days|empty box/);
    }
    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
    expect(auditAdminAction).not.toHaveBeenCalled();
  });

  it("takes a figure posted as a string, because a form posts strings", async () => {
    const res = await patch("9");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 9 });
  });

  it("creates the row when a database has none yet, rather than answering 500", async () => {
    (prisma as any).site_config.findFirst.mockResolvedValueOnce(null);
    (prisma as any).site_config.create.mockResolvedValueOnce({});
    const res = makeRes();
    await updatePayoutDestinationHold({ body: { holdDays: 3 }, user: { id: "admin-1" } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect((prisma as any).site_config.create).toHaveBeenCalledWith({
      data: { categories: [], subCategories: {}, payoutDestinationHoldDays: 3 },
    });
  });
});
