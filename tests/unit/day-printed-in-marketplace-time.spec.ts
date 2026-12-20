// A day printed in UTC is the previous day for anything recorded after local midnight in Cairo.
//
// Two sentences print a day a person acts on. The fee repair's line names the day an unpriced order
// was created, and it is read by whoever decides who to ask about money; the case route's 409 tells
// the buyer the day their case was opened. Both read `toISOString().slice(0, 10)`, which is the UTC
// day: 00:30 in Cairo on 10 December is 22:30 UTC on 9 December, so both printed 2026-12-09 for a
// row a person saw on the 10th.
//
// `formatDay` reads the marketplace's zone, the clock every other day on Bingo is read in. One
// instant below is the one that tells the two apart, and each case drives the real function that
// builds its sentence.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// 00:30 on 10 December in Cairo (UTC+2), which is 22:30 on 9 December in UTC.
const JUST_AFTER_LOCAL_MIDNIGHT = new Date("2026-12-09T22:30:00.000Z");

const tx = {
  order_cases: { aggregateRaw: jest.fn(async () => []), create: jest.fn() },
  help_requests: { updateMany: jest.fn() },
  orders: { updateMany: jest.fn() },
  case_events: { create: jest.fn() },
};
const prisma: any = {
  orders: { findUnique: jest.fn() },
  order_items: { findMany: jest.fn(async () => []) },
  products: { findMany: jest.fn(async () => []) },
  users: { findMany: jest.fn(async () => [{ id: "admin-1" }]) },
  order_cases: {
    aggregateRaw: jest.fn(async () => []),
    findMany: jest.fn(async () => []),
    findFirst: jest.fn(),
    create: jest.fn(),
  },
  help_requests: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(asTransactionHandle(tx))),
};
prisma.__tx = tx;

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));

import { unpricedRowLabel } from "../../apps/order-service/src/utils/platform-fee-repair-filters";
import { openCase } from "../../apps/order-service/src/controllers/order/cases";

const { deleteCasePhoto } = require("@packages/libs/imagekit/case-photos");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const order = {
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  estimatedDeliveryAt: null,
  refundStatus: null,
  fundsFrozenAt: null,
  openCaseId: null,
};

const helpRequest = {
  id: "req-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "damaged",
  message: "the box arrived crushed and the screen is cracked down the left side",
  createdAt: new Date("2026-12-01T09:00:00.000Z"),
  caseOpenedAt: null,
};

const conflict = () =>
  Object.assign(new Error("Transaction failed due to a write conflict or a deadlock."), { code: "P2034" });

describe("a day printed on a line a person acts on", () => {
  it("names the marketplace's day on the operator's unpriced line, not the UTC one", () => {
    const line = unpricedRowLabel({
      id: "order-1",
      shopId: "shop-1",
      total: 250,
      createdAt: JUST_AFTER_LOCAL_MIDNIGHT,
    });

    expect(line).toContain("10 Dec 2026");
    expect(line).not.toContain("2026-12-09");
  });

  it("names the marketplace's day in the sentence that tells a buyer when their case was opened", async () => {
    // The same instant, through the route that builds the sentence: a second ask met an open case,
    // and the buyer is told the day it was opened.
    prisma.orders.findUnique.mockResolvedValue({ ...order });
    prisma.help_requests.findUnique.mockResolvedValue({ ...helpRequest });
    prisma.help_requests.findFirst.mockResolvedValue({ ...helpRequest });
    prisma.$transaction.mockRejectedValue(conflict());
    let openReads = 0;
    prisma.order_cases.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.helpRequestId) return null;
      const statuses: string[] = args?.where?.status?.in ?? [];
      if (statuses.includes("decided") || statuses.includes("closed")) return null;
      openReads += 1;
      return openReads === 1
        ? null
        : {
            id: "case-winner",
            orderId: "order-1",
            status: "awaiting_seller",
            helpRequestId: "help-other-ask",
            openedAt: JUST_AFTER_LOCAL_MIDNIGHT,
          };
    });
    (deleteCasePhoto as jest.Mock).mockClear();
    const res = makeRes();

    await openCase(
      { body: { orderId: "order-1", photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1" } } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("opened on 10 Dec 2026");
    expect(message).not.toContain("2026-12-09");
  });
});
