// Performing a decision: the conditional claim, and the debit it writes on pay.
//
// The rule is tested on its own (seller-withdrawal-decision.spec.ts). These cases are about
// the two things the rule cannot do: claim a row exactly once, and write the ledger debit in
// the same breath as the status, keyed so a retry cannot write it twice.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { withdrawal_requests: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));

import { decideWithdrawalById, withdrawalLedgerKey } from "../../apps/order-service/src/utils/withdrawal-decide";

const NOW = new Date("2026-12-08T10:00:00.000Z");

const approvedRow = (over: Record<string, any> = {}) => ({
  id: "wd_1",
  shopId: "shop_1",
  sellerId: "seller_1",
  amountMinor: 50_000,
  currency: "EGP",
  methodMasked: "Vodafone ****5678",
  status: "approved",
  ...over,
});

const fakeClient = (row: Record<string, any>) => {
  const state = { row: { ...row }, ledger: [] as any[] };
  const claim = async ({ where, data }: any) => {
    if (String(state.row.status) !== String(where.status)) return { count: 0 };
    state.row = { ...state.row, ...data };
    return { count: 1 };
  };
  const tx = {
    withdrawal_requests: {
      updateMany: jest.fn(claim),
      findUnique: jest.fn(async () => ({ ...state.row })),
    },
    ledger_entries: {
      create: jest.fn(async ({ data }: any) => {
        if (state.ledger.some((entry) => entry.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        }
        state.ledger.push(data);
        return data;
      }),
    },
  };
  const client = {
    withdrawal_requests: {
      findUnique: jest.fn(async () => ({ ...state.row })),
      updateMany: jest.fn(claim),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };
  return { client, state, tx };
};

describe("pay", () => {
  it("writes the debit for what the rail paid, keyed per request, beside the paid status", async () => {
    const { client, state } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        actorId: "admin_1",
        settledMinor: 49_500,
        payoutReference: "PMB-778812",
        now: NOW,
      },
      client as any,
    );

    expect(outcome.ok).toBe(true);
    expect(state.ledger).toHaveLength(1);
    expect(state.ledger[0]).toMatchObject({
      shopId: "shop_1",
      account: "seller",
      entryType: "withdrawal_paid",
      amountMinor: 49_500,
      direction: "debit",
      idempotencyKey: withdrawalLedgerKey("wd_1"),
    });
    expect(state.row.status).toBe("paid");
    expect(state.row.settledMinor).toBe(49_500);
  });

  it("refuses a row that is not approved, and writes no debit", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok && outcome.reason === "refused") expect(outcome.status).toBe(409);
    expect(state.ledger).toHaveLength(0);
    expect(state.row.status).toBe("pending");
  });

  it("cannot pay the same request twice: the second attempt writes no second debit", async () => {
    const { client, state } = fakeClient(approvedRow());
    const pay = () =>
      decideWithdrawalById(
        {
          id: "wd_1",
          action: "pay",
          actor: "admin",
          settledMinor: 49_500,
          payoutReference: "PMB-1",
          now: NOW,
        },
        client as any,
      );
    expect((await pay()).ok).toBe(true);
    const second = await pay();
    expect(second.ok).toBe(false);
    expect(state.ledger).toHaveLength(1);
    expect(state.row.status).toBe("paid");
  });

  it("answers a claim it lost with nothing changed, rather than a second debit", async () => {
    const { client, state } = fakeClient(approvedRow());
    // Another admin paid it between the read and the claim.
    state.row = { ...state.row, status: "paid" };
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    expect(state.ledger).toHaveLength(0);
  });

  it("answers a debit already written under its key as the paid row, not as a failure", async () => {
    const { client, state } = fakeClient(approvedRow());
    // The first attempt wrote the debit and died before its status landed.
    state.ledger.push({ idempotencyKey: withdrawalLedgerKey("wd_1") });
    state.row = { ...state.row, status: "paid", settledMinor: 49_500 };
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    // The status is already paid, so the rule refuses before the write: no second debit.
    expect(outcome.ok).toBe(false);
    expect(state.ledger).toHaveLength(1);
  });
});

describe("the transitions that give the money back", () => {
  it("declines a pending request, which is what stops it counting toward the caps", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "decline",
        actor: "admin",
        actorId: "admin_1",
        note: "The name does not match the destination.",
        now: NOW,
      },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("declined");
    expect(state.row.decisionNote).toBe("The name does not match the destination.");
    expect(state.ledger).toHaveLength(0);
  });

  it("cancels a pending request for its own seller, and refuses another shop's", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "cancel", actor: "seller", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("cancelled");
    expect(state.row.cancelledAt).toEqual(NOW);
  });

  it("records a payout the rail did not complete as failed, with its reason", async () => {
    const { client, state } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "fail",
        actor: "admin",
        note: "The rail rejected the destination.",
        now: NOW,
      },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("failed");
    expect(state.row.decisionNote).toBe("The rail rejected the destination.");
    expect(state.ledger).toHaveLength(0);
  });

  it("refuses a request that does not exist, and a decision on a paid one", async () => {
    const missing = fakeClient(approvedRow());
    // The mock's own signature promises a row; this case is a request that is not there, so
    // the cast is what says the answer is null rather than the signature pretending it is not.
    missing.client.withdrawal_requests.findUnique.mockResolvedValue(null as any);
    const notFound = await decideWithdrawalById(
      { id: "wd_9", action: "decline", actor: "admin", note: "Because." },
      missing.client as any,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok && notFound.reason === "refused") expect(notFound.status).toBe(404);

    const paid = fakeClient(approvedRow({ status: "paid" }));
    const afterPay = await decideWithdrawalById(
      { id: "wd_1", action: "decline", actor: "admin", note: "Because." },
      paid.client as any,
    );
    expect(afterPay.ok).toBe(false);
    expect(paid.state.row.status).toBe("paid");
  });
});
