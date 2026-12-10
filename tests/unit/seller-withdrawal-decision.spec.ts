// The decisions a withdrawal request can be given, without a database.
//
// Every case here is a state machine question: which move is legal from which state, what
// each move must record, and what it must refuse rather than guess. The write that performs
// them is a conditional update on the state read, so the rule below is what decides, and a
// legal move missing here is a payout nobody can complete.
import {
  ACTION_ACTOR,
  ACTION_DONE,
  ACTION_SOURCE,
  ACTION_TARGET,
  WITHDRAWAL_ACTIONS,
  decideWithdrawal,
} from "@packages/utils/seller-withdrawal-decision";
import {
  COUNTED_TOWARD_CAPS,
  SETTLEMENT_NOT_SCHEDULED,
  settlementChoicesFor,
  settlementForIssuer,
} from "@packages/utils/seller-withdrawal";

const ISSUERS = [
  "vodafone",
  "etisalat",
  "orange",
  "bank_wallet",
  "bank_card",
  "instant_bank",
  "post",
] as const;

const NOW = new Date("2026-12-08T10:00:00.000Z");

const base = (over: Record<string, any> = {}) => ({
  action: "approve" as const,
  status: "pending",
  now: NOW,
  amountMinor: 50_000,
  actor: "admin" as const,
  decidedBy: "admin_1",
  note: null,
  settledMinor: null,
  payoutReference: null,
  settlementExpectation: "Arrives immediately",
  methodType: "vodafone",
  customerBearsFees: false,
  ...over,
});

describe("approve", () => {
  it("moves a pending request to approved and records the promise and who decided", () => {
    const decision = decideWithdrawal(base());
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.to).toBe("approved");
    expect(decision.update).toMatchObject({
      status: "approved",
      decidedAt: NOW,
      decidedBy: "admin_1",
      settlementExpectation: "Arrives immediately",
      customerBearsFees: false,
    });
  });

  it("stores the fee answer exactly as it was given, in both directions", () => {
    // The column means "the fee came out of what the seller received" (schema.prisma:1354),
    // so a checked "the seller bears the fees" has to arrive as true and an unchecked one as
    // false. Nothing reads this field to compute money yet, which is why it has to be right
    // now: it is the record someone will trust when payouts open.
    for (const answer of [true, false]) {
      const decision = decideWithdrawal(base({ customerBearsFees: answer }));
      expect(decision.ok).toBe(true);
      if (decision.ok) expect(decision.update.customerBearsFees).toBe(answer);
    }
  });

  it("refuses a promise the request's own channel does not publish", () => {
    // The screen derives its list from the methodType, but the screen is not the guard: a
    // scripted call with a valid admin session could store a wallet's instant promise on a
    // post destination, and the seller would read that sentence on their own row.
    const walletOnPost = decideWithdrawal(
      base({ methodType: "post", settlementExpectation: "Arrives immediately" }),
    );
    expect(walletOnPost.ok).toBe(false);
    if (!walletOnPost.ok) {
      expect(walletOnPost.status).toBe(400);
      expect(walletOnPost.message).toMatch(/cannot promise that/);
      expect(walletOnPost.message).toContain("post");
      expect(walletOnPost.message).toMatch(/reload/i);
    }

    // Every channel in the table, refused the same way: one full stop at the end of the
    // sentence whatever the labels it quotes do (two of them end with one of their own), the
    // channel named, and the way out named. A channel added next month with a trailing period
    // cannot reintroduce the ".." this composes away.
    for (const issuer of ISSUERS) {
      const allowed = settlementChoicesFor(issuer);
      const foreign = allowed.includes("Arrives immediately")
        ? "Arrives within 3 working days"
        : "Arrives immediately";
      const decision = decideWithdrawal(
        base({ methodType: issuer, settlementExpectation: foreign }),
      );
      expect(decision.ok).toBe(false);
      if (decision.ok) continue;
      expect(decision.status).toBe(400);
      expect(decision.message).not.toContain("..");
      expect(decision.message.endsWith(".")).toBe(true);
      expect(decision.message).toContain(issuer.replace(/_/g, " "));
      expect(decision.message).toMatch(/reload/i);
    }

    // The post channel's own window, and the unscheduled answer, are both accepted.
    const ownWindow = decideWithdrawal(
      base({ methodType: "post", settlementExpectation: settlementForIssuer("post").label }),
    );
    expect(ownWindow.ok).toBe(true);
    expect(
      decideWithdrawal(base({ methodType: "post", settlementExpectation: SETTLEMENT_NOT_SCHEDULED }))
        .ok,
    ).toBe(true);
  });

  it("reaches a live non-Paymob rail: the unscheduled answer is accepted, an invented window is refused", () => {
    // Reachability rather than the predicate: this is the approval path itself, driven with a
    // methodType that is not a Paymob issuer. The unscheduled answer has to be recordable (the
    // row's whole complaint was that nothing else was), and a window the channel does not
    // publish has to be a 400 refusal, not a 500 and not a stored promise.
    const wise = decideWithdrawal(
      base({ methodType: "wise", settlementExpectation: SETTLEMENT_NOT_SCHEDULED }),
    );
    expect(wise.ok).toBe(true);
    const invented = decideWithdrawal(
      base({ methodType: "wise", settlementExpectation: "Arrives within a few hours" }),
    );
    expect(invented.ok).toBe(false);
    if (!invented.ok) {
      expect(invented.status).toBe(400);
      expect(invented.message).toMatch(/cannot promise that/);
      expect(invented.message).toContain("wise");
    }
  });

  it("refuses without the promise it would have to store, and without who pays the fees", () => {
    const noPromise = decideWithdrawal(base({ settlementExpectation: "   " }));
    expect(noPromise.ok).toBe(false);
    if (!noPromise.ok) expect(noPromise.message).toMatch(/has to say what the seller can expect/);

    const noFees = decideWithdrawal(base({ customerBearsFees: null }));
    expect(noFees.ok).toBe(false);
    if (!noFees.ok) expect(noFees.message).toMatch(/which side pays the rail's fees/);
  });
});

describe("decline", () => {
  it("moves a pending request to declined and records the reason", () => {
    const decision = decideWithdrawal(base({ action: "decline", note: "The name does not match." }));
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.update).toMatchObject({
      status: "declined",
      decisionNote: "The name does not match.",
      decidedAt: NOW,
    });
  });

  it("refuses a decline with no reason", () => {
    const decision = decideWithdrawal(base({ action: "decline", note: "  " }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.message).toMatch(/has to say why/);
  });
});

describe("cancel", () => {
  it("moves a pending request to cancelled, for the seller only", () => {
    const decision = decideWithdrawal(base({ action: "cancel", actor: "seller" }));
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.update).toMatchObject({ status: "cancelled", cancelledAt: NOW });
  });

  it("is not an admin's move", () => {
    const decision = decideWithdrawal(base({ action: "cancel", actor: "admin" }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(403);
  });
});

describe("pay", () => {
  it("records what the rail paid, not what was asked for", () => {
    const decision = decideWithdrawal(
      base({
        action: "pay",
        status: "approved",
        settledMinor: 49_500,
        payoutReference: "PMB-778812",
      }),
    );
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.update).toMatchObject({
      status: "paid",
      settledMinor: 49_500,
      payoutReference: "PMB-778812",
      payoutAt: NOW,
    });
    expect((decision.update as any).amountMinor).toBeUndefined();
  });

  it("refuses to pay without the rail's figure, rather than recording the requested amount", () => {
    const decision = decideWithdrawal(
      base({ action: "pay", status: "approved", payoutReference: "PMB-1" }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.message).toMatch(/what the rail actually paid/);
  });

  it("refuses a figure above the request, and a payout with no reference", () => {
    const tooMuch = decideWithdrawal(
      base({ action: "pay", status: "approved", settledMinor: 60_000, payoutReference: "PMB-1" }),
    );
    expect(tooMuch.ok).toBe(false);
    if (!tooMuch.ok) expect(tooMuch.status).toBe(409);

    const noReference = decideWithdrawal(
      base({ action: "pay", status: "approved", settledMinor: 49_500, payoutReference: "" }),
    );
    expect(noReference.ok).toBe(false);
    if (!noReference.ok) expect(noReference.message).toMatch(/transaction id/);
  });

  it("refuses a figure that is not a positive whole number of minor units", () => {
    for (const settledMinor of [0, -100, 1.5, "500" as any]) {
      const decision = decideWithdrawal(
        base({ action: "pay", status: "approved", settledMinor, payoutReference: "PMB-1" }),
      );
      expect(decision.ok).toBe(false);
    }
  });
});

describe("a payout the rail never completed", () => {
  it("leaves approved for its own failed state, carrying the rail's reason, not for pending", () => {
    // Not `declined`: the seller was told this was approved, and a refusal reads as a
    // decision the platform made about them rather than a bank that sent the money back.
    const decision = decideWithdrawal(
      base({ action: "fail", status: "approved", note: "The rail rejected the destination." }),
    );
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.update).toMatchObject({
      status: "failed",
      decisionNote: "The rail rejected the destination.",
    });
  });

  it("refuses without the reason the seller was promised", () => {
    const decision = decideWithdrawal(base({ action: "fail", status: "approved", note: "" }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.message).toMatch(/the rail's reason/);
  });
});

describe("the state each move may be taken from", () => {
  const states = ["pending", "approved", "declined", "cancelled", "paid", "failed"];

  it("is exactly one state per action, and every other state is refused with no update", () => {
    for (const action of WITHDRAWAL_ACTIONS) {
      for (const status of states) {
        const decision = decideWithdrawal(
          base({
            action,
            status,
            actor: action === "cancel" ? "seller" : "admin",
            note: "Because.",
            settledMinor: 40_000,
            payoutReference: "PMB-1",
          }),
        );
        if (status === ACTION_SOURCE[action]) {
          expect(decision.ok).toBe(true);
          if (decision.ok) expect(decision.to).toBe(ACTION_TARGET[action]);
        } else {
          expect(decision.ok).toBe(false);
          if (!decision.ok) {
            expect(decision.status).toBe(409);
            expect(decision.message).toMatch(/Nothing was changed/);
          }
        }
      }
    }
  });

  it("refuses a status it cannot read instead of treating it as pending", () => {
    const decision = decideWithdrawal(base({ status: "waiting" }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(409);
  });
});

describe("the money a decision may not move", () => {
  it("never writes the amount, in any transition", () => {
    for (const action of WITHDRAWAL_ACTIONS) {
      const decision = decideWithdrawal(
        base({
          action,
          status: ACTION_SOURCE[action],
          actor: action === "cancel" ? "seller" : "admin",
          note: "Because.",
          settledMinor: 40_000,
          payoutReference: "PMB-1",
        }),
      );
      expect(decision.ok).toBe(true);
      if (decision.ok) expect(decision.update.amountMinor).toBeUndefined();
    }
  });

  it("stops counting a paid request toward the caps, and a failed one too", () => {
    expect(COUNTED_TOWARD_CAPS).not.toContain("paid");
    expect(COUNTED_TOWARD_CAPS).not.toContain("failed");
    expect(COUNTED_TOWARD_CAPS).toContain("pending");
  });
});

// A refusal is read by a seller, so its verb has to be a word. The sentence used to be
// built as ${action}d, which read "cannot be canceld" on a money refusal - live, at
// 6c7cf3b0 - while decline and approve came out right by luck and pay was special-cased.
describe("the verb in a refusal", () => {
  it("names every action's past tense, and cancel is cancelled", () => {
    // The map is what the sentence reads from, so a verb added to the actions without a
    // word here is a compile error rather than a misspelling a seller has to read.
    expect(ACTION_DONE).toEqual({
      approve: "approved",
      decline: "declined",
      cancel: "cancelled",
      pay: "paid",
      fail: "failed",
    });
  });

  it("reads as a word for every action, not as the action with a d on the end", () => {
    for (const action of WITHDRAWAL_ACTIONS) {
      // A legal state the action may not be taken from, with the actor that may take it,
      // so every one of them reaches the sentence rather than an earlier refusal.
      const status = ACTION_SOURCE[action] === "pending" ? "paid" : "pending";
      const decision = decideWithdrawal({
        action,
        actor: ACTION_ACTOR[action],
        status,
        now: new Date("2026-12-10T12:00:00Z"),
      } as any);
      expect(decision.ok).toBe(false);
      const message = (decision as any).message as string;
      expect(message).toContain(`so it cannot be ${ACTION_DONE[action]}.`);
      expect(message).not.toContain("canceld");
    }
  });
});
