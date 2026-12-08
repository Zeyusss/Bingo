// The account check: the one action that makes "verified" mean something, and the gate that
// makes the promise true.
//
// Two properties are pinned here. A check is only recorded when there is something to compare
// the name against - the seller's reviewed identity documents - so the route refuses instead of
// accepting a click that checked nothing. And approve and pay are refused on an unchecked
// account, whatever the screen does: the gate is on the server, and reverting it turns the
// first case below red.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(async () => []),
    },
    seller_payout_methods: { findUnique: jest.fn(), update: jest.fn() },
    sellers: { findUnique: jest.fn() },
    seller_payout_audit: { create: jest.fn(async ({ data }: any) => data) },
    notifications: { create: jest.fn(async ({ data }: any) => data) },
    shops: { findUnique: jest.fn(async () => ({ name: "Noor Store" })) },
    ledger_entries: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import {
  adminDecideWithdrawal,
  adminVerifyWithdrawalDestination,
} from "../../apps/order-service/src/controllers/order/withdrawals";
import { destinationDecisionRefusal } from "@packages/utils/seller-payout-destinations";
import { SETTLEMENT_NOT_SCHEDULED, settlementForIssuer } from "@packages/utils/seller-withdrawal";

const withdrawals = prisma.withdrawal_requests as any;
const methods = prisma.seller_payout_methods as any;
const sellers = prisma.sellers as any;
const audits = prisma.seller_payout_audit as any;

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

const request = (over: Record<string, any> = {}) => ({
  id: "wd_1",
  shopId: "shop_1",
  sellerId: "seller_1",
  methodId: "m1",
  methodType: "vodafone",
  methodMasked: "Vodafone ****5678",
  status: "pending",
  ...over,
});

const destination = (over: Record<string, any> = {}) => ({
  id: "m1",
  type: "vodafone",
  holderName: "Zeyad Mohamed Ali",
  label: "My wallet",
  identifierLast4: "5678",
  verifiedStatus: "unverified",
  verifiedAt: null,
  payableAfter: null,
  archivedAt: null,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  ...over,
});

const call = async (handler: any, req: any) => {
  const res = response();
  const next = jest.fn();
  await handler(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  withdrawals.findUnique.mockResolvedValue(request());
  methods.findUnique.mockResolvedValue(destination());
  methods.update.mockResolvedValue(destination({ verifiedStatus: "verified" }));
  sellers.findUnique.mockResolvedValue({ verificationStatus: "Approved" });
});

describe("recording the check", () => {
  it("marks the destination verified and records who asserted it, when, and which account", async () => {
    const { res, next } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "wd_1" },
      admin: { id: "admin_1" },
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(methods.update).toHaveBeenCalledTimes(1);
    expect(methods.update.mock.calls[0][0]).toMatchObject({
      where: { id: "m1" },
      data: { verifiedStatus: "verified" },
    });
    expect(audits.create).toHaveBeenCalledTimes(1);
    const { data } = audits.create.mock.calls[0][0];
    expect(data).toMatchObject({
      action: "verified",
      actorRole: "admin",
      actorId: "admin_1",
      shopId: "shop_1",
      sellerId: "seller_1",
      methodId: "m1",
      changedFields: ["verifiedStatus"],
    });
    expect(data.at).toBeInstanceOf(Date);
    expect(res.body.success).toBe(true);
    expect(res.body.destination.verifiedStatus).toBe("verified");
  });

  it("refuses when the seller's identity has not been reviewed, and writes nothing", async () => {
    // The assertion is "the name matches the seller's identity documents". With no reviewed
    // identity there is nothing to compare against, so a click here would record a check
    // nobody made - which is exactly the rubber stamp this route exists to avoid.
    sellers.findUnique.mockResolvedValue({ verificationStatus: "Pending" });
    const { res, next } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "wd_1" },
      admin: { id: "admin_1" },
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/identity has not been reviewed/);
    expect(methods.update).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it("refuses a request that is already decided", async () => {
    withdrawals.findUnique.mockResolvedValue(request({ status: "paid" }));
    const { res } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "wd_1" },
      admin: { id: "admin_1" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/already decided/);
    expect(methods.update).not.toHaveBeenCalled();
  });

  it("answers 200 without a second audit when the account is already checked", async () => {
    methods.findUnique.mockResolvedValue(destination({ verifiedStatus: "verified" }));
    const { res } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "wd_1" },
      admin: { id: "admin_1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.alreadyVerified).toBe(true);
    expect(methods.update).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it("refuses when the account the request points at is gone", async () => {
    methods.findUnique.mockResolvedValue(null);
    const { res } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "wd_1" },
      admin: { id: "admin_1" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/nothing to check/);
  });

  it("404s a request that does not exist", async () => {
    withdrawals.findUnique.mockResolvedValue(null);
    const { res } = await call(adminVerifyWithdrawalDestination, {
      params: { id: "nope" },
      admin: { id: "admin_1" },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("the gate the check makes true", () => {
  const decide = (body: Record<string, any>) =>
    call(adminDecideWithdrawal, { params: { id: "wd_1" }, body, admin: { id: "admin_1" } });

  it("refuses an approval on an account nobody has checked, and changes nothing", async () => {
    const { res } = await decide({
      action: "approve",
      settlementExpectation: "Arrives immediately",
      customerBearsFees: false,
    });

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(
      destinationDecisionRefusal({ verifiedStatus: "unverified", gone: false }),
    );
    expect(withdrawals.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a payout on an account nobody has checked", async () => {
    // The message is the gate's own, not just "some 409": with only the status asserted, the
    // pay arm of the gate could be deleted and this case would still pass on a refusal from
    // further down the route.
    withdrawals.findUnique.mockResolvedValue(request({ status: "approved" }));
    const { res } = await decide({
      action: "pay",
      settledMinor: 45_000,
      payoutReference: "PMB-1",
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(
      destinationDecisionRefusal({ verifiedStatus: "unverified", gone: false }),
    );
    expect(withdrawals.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an approval whose answer the request's channel does not offer", async () => {
    // The screen cannot offer a bank's window on a wallet request any more. This is the guard
    // behind the screen: a scripted call with a valid admin session and token gets the same
    // refusal the screen would never have shown.
    methods.findUnique.mockResolvedValue(destination({ verifiedStatus: "verified" }));
    const { res } = await decide({
      action: "approve",
      settlementExpectation: settlementForIssuer("bank_card").label,
      customerBearsFees: false,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/cannot promise that/);
    expect(res.body.message).toContain("vodafone");
    expect(res.body.message).toMatch(/reload/i);
    expect(withdrawals.updateMany).not.toHaveBeenCalled();
  });

  it("lets a checked account through after it was removed", async () => {
    // The rule this pins: archiving blocks the check, not the decision. The request was made
    // against the account the seller named while it was live, and declining is only legal from
    // pending, so refusing here would leave an approved request that can be neither paid nor
    // declined - the money would sit in a row nobody can move.
    methods.findUnique.mockResolvedValue(
      destination({ verifiedStatus: "verified", archivedAt: new Date("2026-12-05T09:00:00Z") }),
    );
    withdrawals.updateMany.mockResolvedValue({ count: 1 });
    withdrawals.findUnique
      .mockResolvedValueOnce(request({ status: "pending" }))
      .mockResolvedValueOnce(request({ status: "pending" }))
      .mockResolvedValue(
        request({ status: "approved", settlementExpectation: SETTLEMENT_NOT_SCHEDULED }),
      );

    const { res } = await decide({
      action: "approve",
      settlementExpectation: SETTLEMENT_NOT_SCHEDULED,
      customerBearsFees: false,
    });

    expect(res.statusCode).toBe(200);
    expect(withdrawals.updateMany).toHaveBeenCalledTimes(1);
  });

  it("points at a decline when the account is gone and nobody checked it", async () => {
    // Nothing to compare the name against, and no way to record a check on an account that no
    // longer exists. The refusal names the one action left instead of sending the admin to a
    // button that would refuse them too.
    methods.findUnique.mockResolvedValue(
      destination({ archivedAt: new Date("2026-12-05T09:00:00Z") }),
    );

    const { res } = await decide({
      action: "approve",
      settlementExpectation: SETTLEMENT_NOT_SCHEDULED,
      customerBearsFees: false,
    });

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/Decline the request instead/);
    expect(withdrawals.updateMany).not.toHaveBeenCalled();
  });

  it("lets the approval through once the check is recorded", async () => {
    methods.findUnique.mockResolvedValue(destination({ verifiedStatus: "verified" }));
    withdrawals.updateMany.mockResolvedValue({ count: 1 });
    // Three reads: the gate's, the decision's own, and the row as it stands after the write.
    withdrawals.findUnique
      .mockResolvedValueOnce(request({ status: "pending" }))
      .mockResolvedValueOnce(request({ status: "pending" }))
      .mockResolvedValue(
        request({ status: "approved", settlementExpectation: "Arrives immediately" }),
      );

    const { res } = await decide({
      action: "approve",
      settlementExpectation: "Arrives immediately",
      customerBearsFees: false,
    });

    expect(res.statusCode).toBe(200);
    expect(withdrawals.updateMany).toHaveBeenCalledTimes(1);
    // And the seller hears it, once, through the notice the decision writes.
    expect(prisma.notifications.create).toHaveBeenCalledTimes(1);
    const { data } = (prisma.notifications.create as jest.Mock).mock.calls[0][0];
    expect(data.receiverId).toBe("seller_1");
    expect(data.message).toContain("Arrives immediately");
  });
});
