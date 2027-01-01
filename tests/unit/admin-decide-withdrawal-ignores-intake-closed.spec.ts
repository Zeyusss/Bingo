// The console's sentence says intake is closed but requests already in the queue can still be
// decided and paid. That is true today because nothing on the decision path reads the withdrawals
// switch - the refusal lives on the create route only.
//
// It is true only until someone makes the decide route consult it, and a case that asserted the
// console's text would pass whatever the decide route did. So this drives the handler itself with
// the switch forced shut and asserts it still decides: the day the switch reaches this path, this
// reds rather than the sentence quietly becoming a lie.
//
// The switch is mocked at its own module, not through the constant it replaced. That matters: the
// first version of this case overrode `WITHDRAWALS_OPEN` on the destinations module, and once the
// switch moved out of that module the override reached nothing - the case stayed green with a
// refusal added to the decide route, which is the opposite of what it is for. Mocking the module the
// route would have to call is what makes the guard live again.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: { findUnique: jest.fn(async () => null) },
    seller_payout_methods: { findUnique: jest.fn(async () => null) },
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
// The switch the create route refuses on, forced shut here. Every other export is the real one, so
// the handler is judged against the real rules around it - and the refusal helper in the destinations
// module reads this same mocked function, so a decide route that asked it would see a shut door.
jest.mock("@packages/utils/withdrawals-switch", () => ({
  __esModule: true,
  withdrawalsOpen: () => false,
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

import { adminDecideWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";
import { decideWithdrawalById } from "../../apps/order-service/src/utils/withdrawal-decide";
import { withdrawalsOpen } from "@packages/utils/withdrawals-switch";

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
  expect(withdrawalsOpen()).toBe(false);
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
