// How long a new payout destination waits, and where that number comes from.
//
// It was a constant: `DESTINATION_COOLING_MINUTES = 24 * 60`. It is a setting now
// (`site_config.payoutDestinationHoldHours`), because the one number that decides how much time a
// seller has to notice an account takeover should be movable without a deploy - Etsy holds five days,
// and a takeover moves in half a day, so 24 hours is thin.
//
// The date is written onto the row when the destination is created and nothing recomputes it, so a
// hold that is already running keeps the length it started with. That is the same rule the release
// ladder follows, and it is why this read happens at create time rather than at request time.
// `./shared` builds a Stripe client at import time; this file is about a date on a destination row.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: { findFirst: jest.fn() },
    // The shop the seller trades under: `shopIdFor` reads it before anything else.
    shops: { findUnique: jest.fn(async () => ({ id: "shop-1" })) },
    seller_payout_methods: { findMany: jest.fn(async () => []) },
    seller_payout_audit: { create: jest.fn(async () => ({})) },
    notifications: { create: jest.fn(async () => ({})) },
  },
}));
// The sealing key is a deploy secret and this file is about a date, so the crypto is doubled the way
// the destination specs that came before it double it.
jest.mock("@packages/libs/crypto/payout-field-crypto", () => ({
  __esModule: true,
  encryptIdentifier: jest.fn(() => "sealed"),
  identifierHashOf: jest.fn(() => "hash-1"),
  lastFourOf: jest.fn(() => "5678"),
}));
jest.mock("../../apps/order-service/src/utils/payout-default-guard", () => ({
  __esModule: true,
  writePayoutDestination: jest.fn(async () => ({
    ok: true,
    row: { id: "0123456789abcdef01234568", type: "vodafone", payableAfter: null },
  })),
}));
jest.mock("../../apps/order-service/src/utils/withdrawal-caps", () => ({
  __esModule: true,
  capsCommittedFor: jest.fn(async () => ({ sentTodayMinor: 0, sentThisMonthMinor: 0 })),
  remainingCapsOf: jest.fn(() => ({ remainingTodayMinor: null, remainingThisMonthMinor: null })),
}));

import prisma from "@packages/libs/prisma";
import { writePayoutDestination } from "../../apps/order-service/src/utils/payout-default-guard";
import {
  createPayoutDestination,
  listPayoutDestinations,
} from "../../apps/order-service/src/controllers/order/payout-destinations";
import {
  PAYOUT_DESTINATION_HOLD_BOUNDS,
  PAYOUT_DESTINATION_HOLD_HOURS,
  destinationHoldHoursOf,
} from "@packages/utils/seller-payout-destinations";

const db = prisma as any;
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  jest.clearAllMocks();
  db.site_config.findFirst.mockReset();
  db.site_config.findFirst.mockResolvedValue(null);
  db.notifications.create.mockResolvedValue({});
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const save = async () => {
  const res = makeRes();
  await createPayoutDestination(
    {
      seller: { id: "seller-1" },
      body: { type: "vodafone", holderName: "Zeyad Mohamed", label: "wallet", identifier: "01012345678" },
    } as any,
    res,
    jest.fn(),
  );
  const written = (writePayoutDestination as jest.Mock).mock.calls[0]?.[0];
  if (!written) throw new Error(`no destination was written: ${JSON.stringify(res.json.mock.calls[0]?.[0] ?? res.status.mock.calls)}`);
  return { res, written };
};

describe("the hold in force", () => {
  it("answers the starting value when nothing is stored, and the stored value when one is", () => {
    expect(destinationHoldHoursOf(null)).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
    expect(destinationHoldHoursOf(undefined)).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
    expect(destinationHoldHoursOf(72)).toBe(72);
  });

  it("answers the starting value for a stored number the band refuses, including zero", () => {
    // Zero is refused rather than accepted: a hold of zero is not a shorter hold, it is the absence
    // of the defence this module exists for.
    expect(destinationHoldHoursOf(0)).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
    expect(destinationHoldHoursOf(PAYOUT_DESTINATION_HOLD_BOUNDS.max + 1)).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
    expect(destinationHoldHoursOf(1.5)).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
    expect(destinationHoldHoursOf("72")).toBe(PAYOUT_DESTINATION_HOLD_HOURS);
  });
});

describe("saving a destination", () => {
  it("writes the date from the setting, not from the constant", async () => {
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldHours: 72 });

    const before = Date.now();
    const { written } = await save();

    const payableAfter = new Date(written.payableAfter).getTime();
    expect(payableAfter).toBeGreaterThanOrEqual(before + 72 * HOUR - 1000);
    expect(payableAfter).toBeLessThanOrEqual(Date.now() + 72 * HOUR + 1000);
  });

  it("falls back to the starting value when the setting cannot be read", async () => {
    db.site_config.findFirst.mockRejectedValue(new Error("config read failed"));

    const before = Date.now();
    const { written } = await save();

    const payableAfter = new Date(written.payableAfter).getTime();
    expect(payableAfter).toBeGreaterThanOrEqual(before + PAYOUT_DESTINATION_HOLD_HOURS * HOUR - 1000);
  });

  it("tells the seller the same number the row carries", async () => {
    // A notice promising a day while the row holds three would be a sentence about a rule the
    // platform is not following, on the one message the seller gets about a takeover signal.
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldHours: 72 });

    await save();

    const notice = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(notice).toContain("72 hours");
  });
});

describe("the screen's copy of the number", () => {
  it("reports the hold in minutes from the setting, not from the constant", async () => {
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldHours: 72 });

    const res = makeRes();
    await listPayoutDestinations({ seller: { id: "seller-1" } } as any, res, jest.fn());

    expect(res.json.mock.calls[0][0].coolingMinutes).toBe(72 * 60);
  });
});
