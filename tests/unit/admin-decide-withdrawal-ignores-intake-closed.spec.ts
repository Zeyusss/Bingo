// The console's sentence says intake is closed but requests already in the queue can still be
// decided and paid. That is true today because nothing on the decision path reads the withdrawals
// switch - the refusal lives on the create route only.
//
// It is true only until someone makes the decide route consult it, and a case that asserted the
// console's text would pass whatever the decide route did. So this drives the handler itself with
// the switch forced shut and asserts it still decides: the day the switch reaches this path, this
// reds rather than the sentence quietly becoming a lie.
//
// The switch is mocked at the module the route would have to call to read it, not at the value it
// used to read. That matters: the first version of this case overrode a constant on the destinations
// module, and once the switch moved out of that module the override reached nothing - the case
// stayed green with a refusal added to the decide route, which is the opposite of what it is for.
// Then it mocked the switch module itself, which was right while the switch was read from the
// environment and wrong the moment it became a database setting: the decide route would now ask
// `currentWithdrawalsOpen()`, and a mock of a module it no longer imports would answer nothing.
// Mocking the reader is what makes the guard live.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: { findUnique: jest.fn(async () => null) },
    seller_payout_methods: { findUnique: jest.fn(async () => null) },
    // The trail row a decision leaves. It exists here so a case can read what the route wrote; with
    // the member missing the write failed into the logger and the assertion had nothing to read.
    audit_logs: { create: jest.fn(async () => ({})) },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
// The reader the create route refuses on, forced shut here, so a decide route that asked whether the
// intake is open would see a shut door and refuse - and this case would red instead of the console's
// sentence quietly becoming a lie.
jest.mock("../../apps/order-service/src/utils/withdrawals-open", () => ({
  __esModule: true,
  currentWithdrawalsOpen: async () => false,
}));
jest.mock("../../apps/order-service/src/utils/withdrawal-decide", () => ({
  decideWithdrawalById: jest.fn(async () => ({
    ok: true,
    withdrawal: { id: "w1", status: "approved", amountMinor: 1000 },
  })),
}));
jest.mock("../../apps/order-service/src/utils/withdrawal-notify", () => ({
  notifyAdminsOfWithdrawalRequest: jest.fn(async () => ({})),
  notifySellerOfWithdrawalDecision: jest.fn(async () => ({})),
}));

import prisma from "@packages/libs/prisma";
import { adminDecideWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";
import { decideWithdrawalById } from "../../apps/order-service/src/utils/withdrawal-decide";
import { currentWithdrawalsOpen } from "../../apps/order-service/src/utils/withdrawals-open";

const decide = decideWithdrawalById as jest.Mock;

const respond = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("decides a queued request while intake is closed", async () => {
  // The switch is shut for this file, so a decision that stopped here would be visible.
  expect(await currentWithdrawalsOpen()).toBe(false);
  const res = respond();

  await adminDecideWithdrawal(
    { params: { id: "w1" }, body: { action: "approve" }, admin: { id: "a1" } },
    res,
    jest.fn(),
  );

  // The decision ran. A refusal here would leave an approved-but-unpayable queue behind the closed
  // door, which is the opposite of what the console promises.
  expect(decide).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(200);
});

// The decision names the admin who took it, in the trail every other admin action already leaves.
//
// The request's own row records who approved it and who paid it, and nothing recorded who refused
// one or which admin answered for the click - so the activity page could not answer "which money
// decisions did this admin take". These cases read the row the route wrote, because a case that only
// asserted the response would pass with no audit at all.
describe("the trail row a money decision leaves", () => {
  const written = () => (prisma as any).audit_logs.create.mock.calls[0]?.[0]?.data;

  it("names the admin, the request and the transition on an approval", async () => {
    const res = respond();
    await adminDecideWithdrawal(
      { params: { id: "w1" }, body: { action: "approve" }, admin: { id: "a1" }, requestId: "req-1" },
      res,
      jest.fn(),
    );

    expect(written()).toMatchObject({
      actorType: "admin",
      actorId: "a1",
      action: "withdrawal.approve",
      targetType: "withdrawal_request",
      targetId: "w1",
      requestId: "req-1",
    });
    expect(written().metadata).toMatchObject({ statusTo: "approved", amountMinor: 1000 });
  });

  it("says refuse on a decline, pay on a payment and fail when the rail did not pay, so the four are told apart", async () => {
    for (const [action, expected] of [
      ["decline", "withdrawal.refuse"],
      ["pay", "withdrawal.pay"],
      ["fail", "withdrawal.fail"],
    ] as const) {
      jest.clearAllMocks();
      const res = respond();
      await adminDecideWithdrawal(
        { params: { id: "w1" }, body: { action, note: "why not" }, admin: { id: "a2" } },
        res,
        jest.fn(),
      );
      expect({ action, wrote: written().action }).toEqual({ action, wrote: expected });
      expect(written().actorId).toBe("a2");
    }
  });
});
