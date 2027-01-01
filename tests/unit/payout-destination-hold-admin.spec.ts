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
import initializeConfig from "apps/api-gateway/src/libs/initializeSiteConfig";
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

describe("a row written before the unit moved", () => {
  it("reads a stored hours value as days rather than answering that nobody has set one", async () => {
    // The rename is a drop plus a create in Mongo: the document keeps `payoutDestinationHoldHours`
    // and the new field arrives absent. Reading only the new one would say "nobody has set this"
    // over a number somebody did set - and would lengthen a hold an admin had chosen shorter.
    (prisma as any).site_config.findFirst.mockResolvedValueOnce({
      id: "cfg_1",
      payoutDestinationHoldDays: undefined,
      payoutDestinationHoldHours: 72,
    });
    const res = makeRes();
    await getPayoutDestinationHold({} as any, res, jest.fn());

    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 3, stored: true, neverSet: false });
    // And the read writes nothing. This was a GET that rewrote its own row, which is the shape
    // prefetchers, retries and a console refresh multiply - `check-route-guards` refuses it as a
    // state-changing GET. The conversion lives at boot now, and this case pins that the read is a
    // read: a future edit that puts the write back reds here before it reds the gate.
    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
  });

  it("rounds a part day up, because a security hold may not be shortened by a conversion", async () => {
    // Thirty-six hours, not twelve: twelve floors to zero and the band's floor puts it back at one,
    // so a case built on twelve passes whether the conversion rounds up or down and pins nothing.
    // This figure separates them - two days rounding up, one rounding down.
    (prisma as any).site_config.findFirst.mockResolvedValueOnce({
      id: "cfg_1",
      payoutDestinationHoldDays: undefined,
      payoutDestinationHoldHours: 36,
    });
    const res = makeRes();
    await getPayoutDestinationHold({} as any, res, jest.fn());

    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 2, stored: true });
  });

  it("takes the larger of the two when the row carries both", async () => {
    (prisma as any).site_config.findFirst.mockResolvedValueOnce({
      id: "cfg_1",
      payoutDestinationHoldDays: 9,
      payoutDestinationHoldHours: 72,
    });
    const res = makeRes();
    await getPayoutDestinationHold({} as any, res, jest.fn());

    // Nine days against three: days is the larger, so the answer is nine and the read still writes
    // nothing. The pair that matters - a stale field larger than a decision - is the case below.
    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 9, stored: true });
    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
  });
});

describe("the conversion runs at boot, once", () => {
  // The rename is a drop plus a create, so a document keeps its hours and has no days. Somewhere has
  // to write the converted figure back, and it is not a GET: this is the same seed that creates the
  // row, which runs once per process, so a prefetch or a retry cannot multiply the write.
  const boot = async (row: any) => {
    (prisma as any).site_config.findFirst.mockReset();
    // Every call, not one: the seed reads the row to decide whether to create it, and the conversion
    // reads it again with its two unit columns selected.
    (prisma as any).site_config.findFirst.mockResolvedValue(row);
    await initializeConfig();
  };

  it("converts a row still in hours and clears the old field", async () => {
    await boot({ id: "cfg_1", payoutDestinationHoldDays: undefined, payoutDestinationHoldHours: 72 });

    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { payoutDestinationHoldDays: 3, payoutDestinationHoldHours: null },
    });
  });

  it("clears a leftover hours value even when the days figure is the larger one", async () => {
    (prisma as any).site_config.update.mockClear();
    await boot({ id: "cfg_1", payoutDestinationHoldDays: 9, payoutDestinationHoldHours: 72 });

    // Nine days beats three, so the figure does not move - but the old field is cleared anyway,
    // because a value left on the row is what the next reader has to reason about, and the whole
    // point of the conversion is that the old field stops mattering.
    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { payoutDestinationHoldDays: 9, payoutDestinationHoldHours: null },
    });
  });

  it("takes the larger figure when a rolling deploy left both fields on the row", async () => {
    // The direction a takeover defence cannot afford to get wrong: an old admin-service instance
    // serves the PATCH, writes hours, leaves days alone, and the admin's thirty days must not become
    // the one day that was already there. Larger wins, so a stale field can only lengthen a hold.
    (prisma as any).site_config.update.mockClear();
    await boot({ id: "cfg_1", payoutDestinationHoldDays: 1, payoutDestinationHoldHours: 720 });

    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { payoutDestinationHoldDays: 30, payoutDestinationHoldHours: null },
    });
  });

  it("answers the larger figure on the read too, before any boot has run", async () => {
    (prisma as any).site_config.findFirst.mockResolvedValueOnce({
      id: "cfg_1",
      payoutDestinationHoldDays: 1,
      payoutDestinationHoldHours: 720,
    });
    const res = makeRes();
    await getPayoutDestinationHold({} as any, res, jest.fn());

    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 30, stored: true });
  });

  it("writes nothing when there is no row at all", async () => {
    (prisma as any).site_config.update.mockClear();
    (prisma as any).site_config.findFirst.mockReset();
    (prisma as any).site_config.findFirst.mockResolvedValue(null);
    await initializeConfig();

    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
  });
});

describe("writing the hold", () => {
  it("saves a figure in the band and records who changed it, with the figure before", async () => {
    const res = await patch(7);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ holdDays: 7, stored: true });
    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      // The old unit's field is cleared in the same write: an admin has now decided the figure, and
      // a leftover hours number on the row would be a second answer to the same question.
      data: { payoutDestinationHoldDays: 7, payoutDestinationHoldHours: null },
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
      data: {
        categories: [],
        subCategories: {},
        payoutDestinationHoldDays: 3,
        payoutDestinationHoldHours: null,
      },
    });
  });
});
