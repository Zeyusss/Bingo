// The withdrawal minimum is a setting an admin changes, and the screen has to be able to tell
// three states apart - never set, set to zero, set to a figure.
//
// This is where it departs from the commission rate beside it: a rate has no zero anybody means,
// so absence and zero both fall to the default there. A minimum has a zero that is a decision, and
// an admin who chose it must not be shown the default back with nothing to explain it. So the body
// names the two states rather than leaving a screen to infer them from a number.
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
  getWithdrawalMinimum,
  updateWithdrawalMinimum,
} from "../../apps/admin-service/src/controllers/admin/withdrawal-minimum";
import {
  PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
  WITHDRAWAL_MINIMUM_MAX_MINOR,
} from "@packages/utils/withdrawal-minimum";

beforeEach(() => {
  // The mocks are shared across the file, and an assertion about what was NOT called is only
  // meaningful when the previous case's calls are gone.
  jest.clearAllMocks();
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const get = async (stored: unknown) => {
  (prisma as any).site_config.findFirst.mockResolvedValueOnce({ withdrawalMinimumMinor: stored });
  const res = makeRes();
  await getWithdrawalMinimum({} as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const patch = async (raw: unknown) => {
  (prisma as any).site_config.findFirst.mockResolvedValueOnce({
    id: "cfg_1",
    withdrawalMinimumMinor: 250_000,
  });
  (prisma as any).site_config.update.mockResolvedValueOnce({});
  const res = makeRes();
  await updateWithdrawalMinimum({ body: { minimumMinor: raw } } as any, res, jest.fn());
  return { body: res.json.mock.calls[0][0], status: res.status.mock.calls[0][0] };
};

describe("reading the setting", () => {
  it("says the default is in force when nobody has set one", async () => {
    const body = await get(null);
    expect(body).toMatchObject({
      minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
      stored: false,
      neverSet: true,
      noMinimum: false,
    });
  });

  it("says an admin decided there is no minimum, rather than that nobody set one", async () => {
    const body = await get(0);
    expect(body).toMatchObject({ minimumMinor: 0, stored: true, neverSet: false, noMinimum: true });
  });

  it("answers a figure that was set", async () => {
    const body = await get(250_000);
    expect(body).toMatchObject({ minimumMinor: 250_000, stored: true, neverSet: false, noMinimum: false });
  });

  it("names a stored value that is not a minimum instead of hiding it", async () => {
    // 25,000,000 piastres is 250,000 EGP - a typing mistake, not a decision. The screen says which
    // number it found, so an admin can see what to correct rather than reading "never set".
    const body = await get(25_000_000);
    expect(body).toMatchObject({
      minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
      stored: false,
      invalidStoredMinimum: 25_000_000,
    });
  });
});

describe("writing it", () => {
  it("refuses an empty box, because zero has to be typed as zero", async () => {
    const { status, body } = await patch("");
    expect(status).toBe(400);
    expect(body.message).toContain("0");
    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
  });

  it("saves zero as a decision and records it", async () => {
    const { status, body } = await patch("0");
    expect(status).toBe(200);
    expect(body).toMatchObject({ minimumMinor: 0, stored: true, noMinimum: true });
    expect((prisma as any).site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { withdrawalMinimumMinor: 0 },
    });
    expect(auditAdminAction).toHaveBeenCalledWith(
      expect.anything(),
      "settings.withdrawal_minimum",
      expect.anything(),
      { minimumFrom: 250_000, minimumTo: 0 },
    );
  });

  it("saves a figure posted as a string", async () => {
    const { status, body } = await patch("300000");
    expect(status).toBe(200);
    expect(body).toMatchObject({ minimumMinor: 300_000, stored: true, noMinimum: false });
  });

  it("refuses a value outside the band", async () => {
    const { status, body } = await patch(WITHDRAWAL_MINIMUM_MAX_MINOR + 1);
    expect(status).toBe(400);
    expect(body.message).toContain("0");
    expect((prisma as any).site_config.update).not.toHaveBeenCalled();
  });

  it("refuses a negative minimum", async () => {
    const { status } = await patch(-5);
    expect(status).toBe(400);
  });
});
