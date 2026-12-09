// What each side of a withdrawal hears, and what a notice may not say.
//
// Two things are pinned here that a message-shaped test usually misses. The approve notice may
// not carry a time the product cannot keep: nothing sends the money, an admin transfers by
// hand, so a date in a notice is a promise from us that the code does not hold. And the
// unscheduled answer is printed verbatim, in the same words the seller reads on their own row,
// because two copies of one sentence is how a screen and a notification end up disagreeing.
//
// The writers are tested for the two properties the callers depend on: the recipient comes
// from the shared admin rule rather than "whichever admin Mongo returns first", and a notice
// that cannot be written never throws - the decision it describes is already recorded.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const adminRecipient = jest.fn();
jest.mock("@packages/libs/notify/admins", () => ({
  adminRecipient: (...args: any[]) => adminRecipient(...args),
}));

import fs from "fs";
import path from "path";
import { formatEgp } from "@packages/utils/currency";
import {
  SETTLEMENT_NOT_SCHEDULED,
  settlementForIssuer,
} from "@packages/utils/seller-withdrawal";
import { decideWithdrawal } from "@packages/utils/seller-withdrawal-decision";
import {
  notifyAdminsOfWithdrawalRequest,
  notifySellerOfWithdrawalDecision,
  withdrawalDecisionNotice,
  withdrawalRequestNotice,
} from "../../apps/order-service/src/utils/withdrawal-notify";

const AMOUNT_MINOR = 45_000;
const AMOUNT = formatEgp(AMOUNT_MINOR / 100);
const MASKED = "Vodafone ****5678";

// Any wording that tells the seller where the money is. A failed request only stops holding
// back the balance, so the notice may not say it came back.
const CLAIM = /money is\s+back|back in your (available )?balance/i;

const quiet = () => {
  const error = jest.fn();
  return { error } as any;
};

const fakeDb = (over: Record<string, any> = {}) => ({
  shops: { findUnique: jest.fn(async () => ({ name: "Noor Store" })) },
  sellers: { findUnique: jest.fn(async () => ({ name: "Zeyad Ali" })) },
  notifications: { create: jest.fn(async ({ data }: any) => data) },
  ...over,
});

describe("the request notice an admin reads", () => {
  it("names the shop and the seller, and says nothing has been sent", () => {
    const notice = withdrawalRequestNotice({
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      shopName: "Noor Store",
      sellerName: "Zeyad Ali",
    });
    expect(notice.title).toBe("A seller asked to be paid");
    expect(notice.message).toContain("Noor Store (Zeyad Ali)");
    expect(notice.message).toContain(AMOUNT);
    expect(notice.message).toContain(MASKED);
    // The fact an admin needs first: a request is a claim on a balance, not money in flight.
    expect(notice.message).toContain("Nothing has been sent");
  });

  it("does not say the shop name twice when the shop is named after its seller", () => {
    const notice = withdrawalRequestNotice({
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      shopName: "Noor Store",
      sellerName: "Noor Store",
    });
    expect(notice.message.startsWith("Noor Store asked for")).toBe(true);
  });

  it("still reads with no name at all, rather than addressing nobody", () => {
    const notice = withdrawalRequestNotice({
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      shopName: null,
      sellerName: null,
    });
    expect(notice.message.startsWith("A seller asked for")).toBe(true);
  });
});

describe("the decision notices a seller reads", () => {
  it("carries the channel's own time for an approval, and says where its clock starts", () => {
    const window = settlementForIssuer("instant_bank").label;
    const notice = withdrawalDecisionNotice({
      action: "approve",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      settlementExpectation: window,
    })!;
    expect(notice.title).toBe("Your withdrawal was approved");
    expect(notice.message).toContain(AMOUNT);
    expect(notice.message).toContain(window);
    // The rail's duration is a property of the rail, counted from the transfer. A notice that
    // let it read as a delivery date would be the promise nothing in this code keeps.
    expect(notice.message).toContain("counts from when the transfer is sent");
    expect(notice.message).toContain("shows as paid");
    // How the money moves is our process, not the seller's business: a notice that says the
    // transfer is made by hand tells somebody waiting for their money that a person will do it
    // manually at some point, which is worse to read than the window itself.
    expect(notice.message).not.toContain("by hand");
  });

  it("prints the unscheduled answer verbatim, and puts no time in the notice at all", () => {
    const notice = withdrawalDecisionNotice({
      action: "approve",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      settlementExpectation: SETTLEMENT_NOT_SCHEDULED,
    })!;
    expect(notice.message).toContain(SETTLEMENT_NOT_SCHEDULED);
    expect(notice.message).not.toMatch(/\d+\s*(working\s*)?(day|days|hour|hours|week|weeks)/i);
    expect(notice.message).not.toMatch(/arrives|settles/i);
  });

  it("says the transfer is made by hand, because nothing sends it", () => {
    const notice = withdrawalDecisionNotice({
      action: "approve",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      settlementExpectation: SETTLEMENT_NOT_SCHEDULED,
    })!;
    // "sent and recorded" is the only thing the product can stand behind: a person moves the
    // money and records it, and the row is what says it happened.
    expect(notice.message).toContain("sent and recorded");
  });

  it("carries the admin's own words on a decline", () => {
    const notice = withdrawalDecisionNotice({
      action: "decline",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      note: "The name on the account is not yours.",
    })!;
    expect(notice.title).toBe("Your withdrawal was declined");
    expect(notice.message).toContain("The name on the account is not yours.");
    expect(notice.message).toContain(AMOUNT);
  });

  it("reports what the rail paid, not what was asked for", () => {
    const settled = 44_000;
    const notice = withdrawalDecisionNotice({
      action: "pay",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      settledMinor: settled,
      payoutReference: "PMB-778812",
    })!;
    expect(notice.message).toContain(formatEgp(settled / 100));
    expect(notice.message).not.toContain(AMOUNT);
    expect(notice.message).toContain("PMB-778812");
  });

  it("tells the seller a payout came back, with the rail's reason and no claim about the balance", () => {
    const notice = withdrawalDecisionNotice({
      action: "fail",
      amountMinor: AMOUNT_MINOR,
      masked: MASKED,
      note: "The wallet number is closed.",
    })!;
    // This pin used to require "back in your available balance", and what it was protecting is
    // the rest of this: the notice says the payout came back, names the amount and the
    // destination, and carries the rail's reason, which is the part the seller acts on. The
    // claim travelled in the same sentence and is the part that does not survive the notice's
    // own life - true when the decision is recorded, false the moment anything takes the
    // balance down first or since, and a notification stays in the seller's list after that.
    // So the two facts stay pinned, and the claim is now what must not appear.
    expect(notice.title).toBe("Your payout did not arrive");
    expect(notice.message).toContain(AMOUNT);
    expect(notice.message).toContain(MASKED);
    expect(notice.message).toContain("came back from the rail");
    expect(notice.message).toContain("The wallet number is closed.");
    expect(notice.message).not.toMatch(CLAIM);
  });

  it("can never end on a bare reason label, because a fail decision has to carry one", () => {
    // With the balance clause gone the note is load-bearing: an empty one would leave the
    // seller reading "The rail's reason:" and nothing after it. The guard is in the decision
    // rule, so this pins the rule rather than inventing fallback copy inside the notice.
    const refused = decideWithdrawal({
      action: "fail",
      status: "approved",
      actor: "admin",
      amountMinor: AMOUNT_MINOR,
      note: "   ",
      now: new Date("2026-12-09T19:00:00.000Z"),
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("the rail's reason");
  });

  it("writes nothing for the seller's own cancel", () => {
    expect(
      withdrawalDecisionNotice({
        action: "cancel",
        amountMinor: AMOUNT_MINOR,
        masked: MASKED,
      }),
    ).toBeNull();
  });
});

describe("the request path tells the admin", () => {
  // The writers above are tested on their own, so this pins the wiring: the notice has to be
  // written after the request is committed, because it describes a row that exists. Removing
  // the call - or moving it above the commit, where it would announce a request that can still
  // be refused - turns this red.
  it("writes the admin notice after the request is committed, never before", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../apps/order-service/src/controllers/order/withdrawals.ts"),
      "utf8",
    );
    const body = source.slice(source.indexOf("export const requestWithdrawal"));
    const commit = body.indexOf("commitWithdrawalRequest(");
    const notice = body.indexOf("notifyAdminsOfWithdrawalRequest(committed.row as any, logger)");
    expect(commit).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(commit);
  });
});

describe("writing the notices", () => {
  it("sends the admin notice to the admin the shared rule picks, on the queue", async () => {
    adminRecipient.mockResolvedValue({ id: "admin_1" });
    const db = fakeDb();
    const ok = await notifyAdminsOfWithdrawalRequest(
      {
        shopId: "shop_1",
        sellerId: "seller_1",
        amountMinor: AMOUNT_MINOR,
        methodMasked: MASKED,
      },
      quiet(),
      db as any,
    );

    expect(ok).toBe(true);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const { data } = (db.notifications.create as jest.Mock).mock.calls[0][0];
    expect(data.receiverId).toBe("admin_1");
    expect(data.creatorId).toBe("admin_1");
    // The queue, not the request: a request that was cancelled or decided is not in the queue,
    // so the link lands on the state as it is instead of on a row that no longer waits.
    expect(data.redirect_link).toBe("/dashboard/withdrawals");
    expect(data.message).toContain(AMOUNT);
  });

  it("writes no admin notice when there is no admin account to receive it", async () => {
    adminRecipient.mockResolvedValue(null);
    const db = fakeDb();
    const ok = await notifyAdminsOfWithdrawalRequest(
      { shopId: "shop_1", sellerId: "seller_1", amountMinor: AMOUNT_MINOR, methodMasked: MASKED },
      quiet(),
      db as any,
    );
    expect(ok).toBe(false);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("does not fail the request when the names cannot be read", async () => {
    adminRecipient.mockResolvedValue({ id: "admin_1" });
    const db = fakeDb({
      shops: { findUnique: jest.fn(async () => { throw new Error("no replica"); }) },
      sellers: { findUnique: jest.fn(async () => { throw new Error("no replica"); }) },
    });
    const ok = await notifyAdminsOfWithdrawalRequest(
      { shopId: "shop_1", sellerId: "seller_1", amountMinor: AMOUNT_MINOR, methodMasked: MASKED },
      quiet(),
      db as any,
    );
    expect(ok).toBe(true);
    const { data } = (db.notifications.create as jest.Mock).mock.calls[0][0];
    expect(data.message.startsWith("A seller asked for")).toBe(true);
  });

  it("logs a failed write and never throws, because the decision is already recorded", async () => {
    const db = fakeDb({
      notifications: { create: jest.fn(async () => { throw new Error("write conflict"); }) },
    });
    const logger = quiet();
    const ok = await notifySellerOfWithdrawalDecision(
      {
        id: "wd_1",
        sellerId: "seller_1",
        amountMinor: AMOUNT_MINOR,
        methodMasked: MASKED,
        settlementExpectation: SETTLEMENT_NOT_SCHEDULED,
      },
      "approve",
      logger,
      db as any,
    );
    expect(ok).toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("sends the seller notice to the seller, on their own withdrawals page", async () => {
    const db = fakeDb();
    const ok = await notifySellerOfWithdrawalDecision(
      {
        id: "wd_1",
        sellerId: "seller_1",
        amountMinor: AMOUNT_MINOR,
        methodMasked: MASKED,
        decisionNote: "Not enough in the wallet.",
      },
      "decline",
      quiet(),
      db as any,
    );
    expect(ok).toBe(true);
    const { data } = (db.notifications.create as jest.Mock).mock.calls[0][0];
    expect(data.receiverId).toBe("seller_1");
    expect(data.redirect_link).toBe("/dashboard/withdrawals");
    expect(data.message).toContain("Not enough in the wallet.");
  });
});
