// The wallet's available figure and the request route's cap are the same subtraction.
//
// A pending request is money spoken for. If the wallet screen offers the balance without
// taking it off, the seller is invited to ask for money twice; if the screen takes it off
// itself, there are two subtractions and one of them will drift. So the endpoint does it,
// once, and this case pins that it does.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  reservedRefundHoldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  feeUnknownForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  syncSellerLedgerForOrder: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import {
  discountMinorForShop,
  feeUnknownForShop,
  heldMinorForShop,
  paidDirectlyToSellerMinor,
  readShopLedger,
  reservedRefundHoldMinorForShop,
  unattributedMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";

const db = prisma as any;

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

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop_1" });
  db.withdrawal_requests.findMany.mockResolvedValue([]);
  (readShopLedger as jest.Mock).mockResolvedValue([
    {
      direction: "credit",
      entryType: "sale_earning",
      amountMinor: 500_000,
      availableAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  ]);
  (heldMinorForShop as jest.Mock).mockResolvedValue(0);
  // Nothing reserved in these cases: they are about the pending-request subtraction, and a
  // hold here would move the figure they pin.
  (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  (paidDirectlyToSellerMinor as jest.Mock).mockResolvedValue(0);
  (unattributedMinorForShop as jest.Mock).mockResolvedValue({ minor: 0, count: 0, orderIds: [] });
  (feeUnknownForShop as jest.Mock).mockResolvedValue({ count: 0, orderIds: [] });
  (discountMinorForShop as jest.Mock).mockResolvedValue(0);
});

describe("the wallet's available figure", () => {
  it("is what the seller has, and a pending request is already off it", async () => {
    db.withdrawal_requests.findMany.mockResolvedValue([{ amountMinor: 100_000 }]);
    const res = response();

    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.wallet.grossEarnedMinor).toBe(500_000);
    expect(res.body.wallet.pendingRequestMinor).toBe(100_000);
    expect(res.body.wallet.availableMinor).toBe(400_000);
    // Read in the statuses the caps count, which is what makes the two agree.
    // The read is raw now, so the assertion is on the pipeline's own match: the shop in both id
    // forms, and the statuses the caps count.
    const match = (db.withdrawal_requests.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline[0].$match;
    // And the projection asks for the date the statement line shows, asserted on the pipeline rather
    // than proved through the rows. The double above answers the `findMany` fixture whatever pipeline
    // it is handed, so a case that only reads the answer cannot tell whether the query asked for the
    // field - which is how the missing `requestedAt` walked back in through a green suite once
    // already: dropping it from the `$project` left every case in this file green, and only the
    // `.map` was pinned. A double that answers the fixture cannot prove the query asked for the field;
    // only the pipeline can. The same weakness is row todo-01MB7A5KYYB7MH1PHQF9K7YF23, where seven of
    // ten either-type match sites are pinned only by integration cases for the same reason.
    const pipeline = (db.withdrawal_requests.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline;
    expect(pipeline[1].$project).toMatchObject({ requestedAt: 1, amountMinor: 1, status: 1 });
    expect(match).toEqual({
      shopId: { $in: [{ $oid: "shop_1" }, "shop_1"] },
      status: { $in: ["pending", "approved"] },
    });
  });

  it("offers the whole balance when nothing has been asked for", async () => {
    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());
    expect(res.body.wallet.availableMinor).toBe(500_000);
    expect(res.body.wallet.owedMinor).toBe(0);
    expect(res.body.wallet.pendingRequestMinor).toBe(0);
  });

  it("reports a balance under zero as nothing available plus the shortfall", async () => {
    // A chargeback for more than the shop has earned. The ledger's sum is negative and the
    // page must not print it: what can be withdrawn is zero, and the shortfall gets its own
    // line so the headline and the form still agree.
    (readShopLedger as jest.Mock).mockResolvedValue([
      {
        direction: "credit",
        entryType: "sale_earning",
        amountMinor: 100_000,
        availableAt: new Date("2026-12-01T00:00:00.000Z"),
      },
      { direction: "debit", entryType: "chargeback_loss", amountMinor: 300_000 },
    ]);

    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.body.wallet.availableMinor).toBe(0);
    expect(res.body.wallet.owedMinor).toBe(200_000);
    expect(res.body.wallet.availableMinor).toBeGreaterThanOrEqual(0);
  });

  it("adds up several pending requests rather than reading the first", async () => {
    db.withdrawal_requests.findMany.mockResolvedValue([
      { amountMinor: 100_000 },
      { amountMinor: 50_000 },
    ]);
    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());
    expect(res.body.wallet.pendingRequestMinor).toBe(150_000);
    expect(res.body.wallet.availableMinor).toBe(350_000);
  });
});

// The pending rows are read raw now, so the raw member answers from the same stub each case
// already arms: one arming, two paths, and a case cannot pass by arming only the one the code
// stopped using. The rows come back in the database's shape, `_id` included.
beforeEach(() => {
  (db.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async () => {
    const rows = (await (db.withdrawal_requests.findMany as jest.Mock)()) ?? [];
    return rows.map((row: any, index: number) => ({
      _id: { $oid: `wd-${index}` },
      status: row.status ?? "pending",
      ...("amountMinor" in row ? { amountMinor: row.amountMinor } : {}),
      ...("requestedAt" in row ? { requestedAt: row.requestedAt } : {}),
    }));
  });
});

// The line the seller reads, on the page the seller reads it on.
//
// The first version of this cut proved the helper and not the route: its fixture wrote a
// `requestedAt` into the row by hand, while the route's own read projected the status and the amount
// only. Every request line therefore arrived with a null date, the statement sorts newest first and
// keeps fifty, and a null sorts below every dated row - so for a shop with fifty movements the
// "Withdrawal requested" line was not on the page at all, and the balance still fell with nothing
// accounting for it. The case below builds the row the way the route builds it, through the read the
// route makes, and asks only whether the line is on the page.
describe("the request's line on the wallet's statement", () => {
  it("is on the page, dated, among fifty dated ledger rows", async () => {
    const requestedAt = new Date("2027-01-02T08:00:00.000Z");
    // Fifty dated rows, so the page is full and the merge has to sort the line rather than keep it
    // because there was room. Every one of them is older than the request.
    const ledgerPage = Array.from({ length: 50 }, (_, index) => ({
      direction: "credit",
      entryType: "sale_earning",
      amountMinor: 1_000,
      createdAt: new Date(Date.parse("2026-12-30T00:00:00.000Z") - index * 60_000),
      availableAt: new Date("2026-12-01T00:00:00.000Z"),
    }));
    (readShopLedger as jest.Mock).mockResolvedValue(ledgerPage);
    db.withdrawal_requests.findMany.mockResolvedValue([{ amountMinor: 100_000, requestedAt }]);

    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    const lines = res.body.statement.filter((row: any) => row.type === "withdrawal_requested");
    expect(lines).toHaveLength(1);
    expect(lines[0].at).toEqual(requestedAt);
    expect(lines[0].amountMinor).toBe(100_000);
    // Newest first, and the page is fifty: the line takes a place and the oldest ledger row is what
    // falls off the end.
    expect(res.body.statement).toHaveLength(50);
    expect(res.body.statement[0].type).toBe("withdrawal_requested");
  });
});
