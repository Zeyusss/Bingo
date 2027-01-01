// The seller's withdrawals list is the JSON their browser receives. The note on a row is their
// own copy of a decision that went against them on a declined or failed row - the page prints it
// under the chip - and on a paid row it is the admin's account of how the money moved, which a
// retired rail now requires and which is internal. Nothing rendered it on a paid row, so the
// leak was the payload itself: readable in devtools even with no element printing it. These
// cases assert the response body, both directions.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    // The list carries the withdrawals switch, and the switch is the admin dashboard's setting:
    // `currentWithdrawalsOpen()` reads this row on every call. Armed in `list()` so a case reads the
    // setting the way the route does rather than falling through a missing mock to "closed".
    site_config: { findFirst: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import { listShopWithdrawals } from "../../apps/order-service/src/controllers/order/withdrawals";

const shops = prisma.shops as any;
const withdrawals = prisma.withdrawal_requests as any;
const config = prisma.site_config as any;

const response = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

const row = (over: Record<string, any>) => ({
  id: "wd_1",
  shopId: "shop_owner",
  sellerId: "seller_1",
  amountMinor: 50000,
  currency: "EGP",
  methodType: "stripe_connect",
  methodMasked: "Stripe ****4417",
  status: "paid",
  requestedAt: new Date("2026-12-08T09:00:00Z"),
  decidedAt: new Date("2026-12-08T10:00:00Z"),
  decisionNote: "Paid by hand from the ops account.",
  settledMinor: 50000,
  settledAt: new Date("2026-12-08T11:00:00Z"),
  payoutReference: "HAND-8821",
  ...over,
});

const list = async () => {
  shops.findUnique.mockResolvedValue({ id: "shop_owner" });
  const res = response();
  await listShopWithdrawals({ seller: { id: "seller_1" } } as any, res as any, () => {});
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  // Nobody has opened withdrawals unless a case says so: that is the default a fresh database has,
  // and it is what the switch reads as here. `clearAllMocks` leaves implementations alone, so this
  // is armed once per case and a case can override it.
  config.findFirst.mockResolvedValue({ withdrawalsOpen: null });
});

it("leaves the admin's note out of a paid row's payload, not just off the screen", async () => {
  withdrawals.findMany.mockResolvedValue([row({ status: "paid" })]);
  const res = await list();

  expect(res.statusCode).toBe(200);
  const paid = res.body.withdrawals[0];
  // The key is absent, not null: a null would still tell the seller a note exists and invite
  // them to go looking for it.
  expect(Object.prototype.hasOwnProperty.call(paid, "decisionNote")).toBe(false);
  expect(JSON.stringify(res.body)).not.toContain("Paid by hand from the ops account.");
  // The rest of the row is untouched, including the reference the seller reconciles against.
  expect(paid).toMatchObject({ id: "wd_1", status: "paid", payoutReference: "HAND-8821" });
});

it("keeps the note on a declined row, where it is written for the seller to read", async () => {
  withdrawals.findMany.mockResolvedValue([row({ status: "declined" })]);
  const res = await list();

  const declined = res.body.withdrawals[0];
  expect(declined.decisionNote).toBe("Paid by hand from the ops account.");
});

it("keeps the note on a failed row, for the same reason", async () => {
  withdrawals.findMany.mockResolvedValue([row({ status: "failed" })]);
  const res = await list();

  expect(res.body.withdrawals[0].decisionNote).toBe("Paid by hand from the ops account.");
});

// The pending rows are read raw now, so the raw member answers from the same stub each case
// already arms: one arming, two paths, and a case cannot pass by arming only the one the code
// stopped using. The rows come back in the database's shape, `_id` included.
beforeEach(() => {
  (withdrawals.aggregateRaw as jest.Mock).mockImplementation(async () => {
    const rows = (await (withdrawals.findMany as jest.Mock)()) ?? [];
    // The whole row, not a projection: the payload cases read the note and the timestamps off it,
    // and a mirror that kept only the money columns would answer a narrower row than the driver.
    return rows.map((row: any, index: number) => ({
      ...row,
      _id: { $oid: String(row.id ?? `wd-${index}`) },
    }));
  });
});

it("carries the setting itself, so the list and the request route cannot disagree", async () => {
  // The seller's list decides whether to say "withdrawals aren't open yet" from this field alone,
  // and the request route refuses on the same read. A literal here would keep the list right while
  // the route opened, which is the screen-and-endpoint disagreement the field exists to prevent - so
  // the field is asserted against the setting in both directions rather than against a value that
  // happens to be true today.
  //
  // Both arms, and the closed one is the absent row: since this cut, nobody having set the switch
  // reads CLOSED, not open. A case that still expected an unset row to open the door would be
  // asserting the environment variable this replaces.
  expect((await list()).body.withdrawalsOpen).toBe(false);

  config.findFirst.mockResolvedValue({ withdrawalsOpen: true });
  expect((await list()).body.withdrawalsOpen).toBe(true);

  config.findFirst.mockResolvedValue({ withdrawalsOpen: false });
  expect((await list()).body.withdrawalsOpen).toBe(false);
});
