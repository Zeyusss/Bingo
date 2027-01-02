// How long a new payout destination waits, and where that number comes from.
//
// It was a constant, then a setting in hours. It is a setting in DAYS now
// (`site_config.payoutDestinationHoldDays`), because the one number that decides how much time a
// seller has to notice an account takeover should be movable without a deploy - Etsy holds five days,
// and a takeover moves in half a day. The unit is calendar days in the marketplace zone: a hold
// counted in 24-hour blocks opens an hour off the wall clock across a DST change, so a hold the
// seller was told was five days ends on the fourth evening.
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
  // The shop mint is not a figure this file is about, but the controller mints through it on its way
  // to the sums, so the double has to answer it: without it the route throws before any case asserts.
  capShopIdOf: (shop: any) => String(shop?.id),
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
  PAYOUT_DESTINATION_HOLD_DAYS,
  destinationHoldDaysOf,
  destinationHoldEndsAt,
} from "@packages/utils/seller-payout-destinations";

const db = prisma as any;
const DAY = 24 * 60 * 60 * 1000;

// The wall-clock date a figure falls on in Cairo, which is the fact a day-based hold promises: not
// "86,400 seconds later" but "the same time on a later date".
const cairoDate = (value: Date | string | number): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));

const cairoDatePlus = (days: number, from: Date = new Date()): string =>
  cairoDate(from.getTime() + days * DAY);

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
    expect(destinationHoldDaysOf(null)).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
    expect(destinationHoldDaysOf(undefined)).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
    expect(destinationHoldDaysOf(12)).toBe(12);
  });

  it("answers the starting value for a stored number the band refuses, including zero", () => {
    // Zero is refused rather than accepted: a hold of zero is not a shorter hold, it is the absence
    // of the defence this module exists for.
    expect(destinationHoldDaysOf(0)).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
    expect(destinationHoldDaysOf(PAYOUT_DESTINATION_HOLD_BOUNDS.max + 1)).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
    expect(destinationHoldDaysOf(1.5)).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
    expect(destinationHoldDaysOf("12")).toBe(PAYOUT_DESTINATION_HOLD_DAYS);
  });

  it("opens on the same wall clock `days` calendar days on, not a day of 24-hour blocks", () => {
    // 29 April 2027 at 19:00Z is 21:00 in Cairo; Egypt moves its clocks on 30 April, so five
    // calendar days later is 18:00Z and not 19:00Z. An hour-based hold would open at the wrong
    // wall clock - the evening of the fourth day, in the seller's own reading.
    const now = new Date("2027-04-29T19:00:00Z");
    expect(destinationHoldEndsAt(5, now).toISOString()).toBe("2027-05-04T18:00:00.000Z");
    // And without a DST change in the window it is the plain five days.
    expect(destinationHoldEndsAt(5, new Date("2027-06-01T09:00:00Z")).toISOString()).toBe(
      "2027-06-06T09:00:00.000Z",
    );
  });
});

describe("saving a destination", () => {
  it("writes the date from the setting, not from the constant", async () => {
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldDays: 12 });

    const before = new Date();
    const { written } = await save();

    // The date, which is the promise: twelve calendar days on in Cairo.
    expect(cairoDate(written.payableAfter)).toBe(cairoDatePlus(12, before));
    // And the shape of it, so a same-instant-in-hours implementation cannot pass by luck.
    const hours = (new Date(written.payableAfter).getTime() - before.getTime()) / (60 * 60 * 1000);
    expect(hours).toBeGreaterThan(12 * 24 - 2);
    expect(hours).toBeLessThan(12 * 24 + 2);
  });

  it("falls back to the starting value when the setting cannot be read", async () => {
    db.site_config.findFirst.mockRejectedValue(new Error("config read failed"));

    const before = new Date();
    const { written } = await save();

    expect(cairoDate(written.payableAfter)).toBe(cairoDatePlus(PAYOUT_DESTINATION_HOLD_DAYS, before));
  });

  it("tells the seller the same number the row carries", async () => {
    // A notice promising a day while the row holds three would be a sentence about a rule the
    // platform is not following, on the one message the seller gets about a takeover signal.
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldDays: 12 });

    await save();

    const notice = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(notice).toContain("12 days");
    expect(notice).not.toContain("hours");
  });
});

describe("the calendar arithmetic, at the two places it is used", () => {
  // The helper is pinned, and its callers were not: reverting either one to plain hour multiplication
  // left every case in this file green, which makes the one thing this cut exists for - a hold the
  // seller was told is five days ending on the fifth day - replaceable without a red. Both cases run
  // at the same instant, an hour before Cairo's clocks move, where the two arithmetics disagree by
  // exactly that hour: 29 April 2027 21:00 Cairo is 19:00Z, five calendar days later is 4 May 21:00
  // Cairo, and Cairo is then on summer time, so the hold ends at 18:00Z. Five times twenty-four
  // hours would end it at 19:00Z, an hour after the day the seller was promised.
  const ACROSS_THE_CHANGE = new Date("2027-04-29T19:00:00.000Z");

  beforeEach(() => {
    jest.useFakeTimers({ now: ACROSS_THE_CHANGE });
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldDays: 5 });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("writes the calendar end onto the row, not now plus days times twenty-four hours", async () => {
    const { written } = await save();

    expect(written.payableAfter).toBeInstanceOf(Date);
    expect((written.payableAfter as Date).toISOString()).toBe("2027-05-04T18:00:00.000Z");
  });

  it("reports the real minutes to that end, so a DST day is an hour short of days times 1,440", async () => {
    const res = makeRes();
    await listPayoutDestinations({ seller: { id: "seller-1" } } as any, res, jest.fn());

    // Five days less the hour the clocks moved. The nominal 7,200 would be the multiplication this
    // case exists to rule out.
    expect(res.json.mock.calls[0][0].coolingMinutes).toBe(5 * 24 * 60 - 60);
  });
});

describe("the screen's copy of the number", () => {
  it("reports the real minutes to the calendar end, from the setting", async () => {
    db.site_config.findFirst.mockResolvedValue({ payoutDestinationHoldDays: 12 });

    const res = makeRes();
    await listPayoutDestinations({ seller: { id: "seller-1" } } as any, res, jest.fn());

    // Twelve days of 1,440 minutes, give or take the seconds between the read and the assertion -
    // and on a DST day it is an hour short, which is the reason this is measured rather than
    // multiplied.
    const minutes = res.json.mock.calls[0][0].coolingMinutes as number;
    expect(minutes).toBeGreaterThan(12 * 24 * 60 - 5);
    expect(minutes).toBeLessThanOrEqual(12 * 24 * 60);
    // And the days themselves travel with the payload, because the seller's form states the hold in
    // the unit the setting speaks. Without this the form went on dividing a constant by sixty and
    // told the seller "120 hours" while the platform held twelve days.
    expect(res.json.mock.calls[0][0].holdDays).toBe(12);
  });

  it("sends the default in days when the row has none, which is what the route would apply", async () => {
    db.site_config.findFirst.mockResolvedValue(null);

    const res = makeRes();
    await listPayoutDestinations({ seller: { id: "seller-1" } } as any, res, jest.fn());

    expect(res.json.mock.calls[0][0].holdDays).toBe(5);
  });
});
