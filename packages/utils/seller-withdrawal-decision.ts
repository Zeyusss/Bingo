// The decisions a withdrawal request can be given, and the one state each may be given from.
//
// A request is a claim on a seller's money, and every move below either commits that claim
// or gives it back. So each one names a single source state rather than a set of states a
// caller might allow, and the write that performs it is a compare-and-set on that state -
// the rule here decides what is legal, and the conditional update is what makes it happen
// once when two people press the button at the same time.
//
// The lesson from the reconciliation stamp, written here because it is the same shape: a
// state that was already handled cannot be excluded by an absence. Approved was handled
// once, so anything asking "does this still need a decision" excludes it by the status the
// decision wrote - never by a timestamp or a reference that a retry could leave unset.
import { isRetiredDestination } from "./seller-payout-retired";
import { settlementChoicesFor } from "./seller-withdrawal";
import type { WithdrawalStatus } from "./seller-withdrawal";

export const WITHDRAWAL_ACTIONS = ["approve", "decline", "cancel", "pay", "fail"] as const;
export type WithdrawalAction = (typeof WITHDRAWAL_ACTIONS)[number];

/**
 * The word for an action once it has been done: "cannot be cancelled", not "cannot be
 * canceld". A map rather than a suffix, because "cancel" + "d" is what the suffix
 * produced on a money refusal, and the next verb someone adds is how that happened. The
 * Record type makes the compiler refuse a verb with no word here.
 */
export const ACTION_DONE: Record<WithdrawalAction, string> = {
  approve: "approved",
  decline: "declined",
  cancel: "cancelled",
  pay: "paid",
  fail: "failed",
};

/** The one state each action may be taken from. Not a list: a legal state, and nothing else. */
export const ACTION_SOURCE: Record<WithdrawalAction, WithdrawalStatus> = {
  approve: "pending",
  decline: "pending",
  cancel: "pending",
  pay: "approved",
  fail: "approved",
};

/**
 * The state each action leaves behind.
 *
 * `fail` has its own state rather than reusing `declined`, and that is a product decision
 * with a reason: a seller whose request was refused and a seller whose approved payout came
 * back from the bank are in different situations, and telling the second one "Declined"
 * while their balance rises is a sentence that contradicts itself. Neither state counts
 * toward the caps, so the money is released the same way.
 */
export const ACTION_TARGET: Record<WithdrawalAction, WithdrawalStatus> = {
  approve: "approved",
  decline: "declined",
  cancel: "cancelled",
  pay: "paid",
  fail: "failed",
};

/** Who may take it. A seller cancels their own request; everything else is the platform's. */
export const ACTION_ACTOR: Record<WithdrawalAction, "seller" | "admin"> = {
  approve: "admin",
  decline: "admin",
  cancel: "seller",
  pay: "admin",
  fail: "admin",
};

export type WithdrawalDecisionInput = {
  action: WithdrawalAction;
  /** The status as it was read, immediately before this decision. */
  status: string;
  now: Date;
  amountMinor: number;
  actor: "seller" | "admin";
  /** The admin's id. A decision with nobody's name on it is not a decision. */
  decidedBy?: string | null;
  /** Why, in the words the seller reads. Required for decline and for fail. */
  note?: string | null;
  /** What the rail reported paying. Required for pay, and never inferred. */
  settledMinor?: number | null;
  /** The rail's own transaction id. Required for pay: a claim that money moved needs it. */
  payoutReference?: string | null;
  /** What the channel promised at approval, from settlementForIssuer. */
  settlementExpectation?: string | null;
  /**
   * The channel the request was made to, which decides which promises it can keep.
   *
   * The approve screen builds its list from this, but the screen is not the guard: a scripted
   * call with a valid admin session could store a window the destination's channel does not
   * publish, and the seller would read it on their own row.
   */
  methodType?: string | null;
  /**
   * Which side pays the rail's fees, in the direction the column defines: `true` means the fee
   * came out of what the seller received, so the seller bears it; `false` means the platform
   * absorbs it. Null means nobody decided, and the send path refuses.
   */
  customerBearsFees?: boolean | null;
};

export type WithdrawalDecision =
  | {
      ok: true;
      action: WithdrawalAction;
      from: WithdrawalStatus;
      to: WithdrawalStatus;
      update: Record<string, unknown>;
    }
  | { ok: false; status: number; message: string };

const isWithdrawalStatus = (value: string): value is WithdrawalStatus =>
  (["pending", "approved", "declined", "cancelled", "paid"] as readonly string[]).includes(value);

// A figure the rail reported is a number of minor units or it is nothing. A string that
// happens to read as one is a body that was built by hand, and money is not read from it.
const positiveIntegerOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;

const sentence = (status: string): string => {
  switch (status) {
    case "pending":
      return "still waiting for a decision";
    case "approved":
      return "already approved";
    case "declined":
      return "already declined";
    case "cancelled":
      return "already cancelled";
    case "paid":
      return "already paid";
    default:
      return `in a state this cannot read (${status || "none"})`;
  }
};

export const decideWithdrawal = (input: WithdrawalDecisionInput): WithdrawalDecision => {
  const action = input.action;
  if (!(WITHDRAWAL_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, status: 400, message: "That is not a decision this request can be given." };
  }
  const status = String(input.status ?? "").trim();
  if (!isWithdrawalStatus(status)) {
    return {
      ok: false,
      status: 409,
      message: `This request is ${sentence(status)}, so it cannot be ${ACTION_DONE[action]}. Nothing was changed.`,
    };
  }
  if (input.actor !== ACTION_ACTOR[action]) {
    return {
      ok: false,
      status: 403,
      message:
        action === "cancel"
          ? "Only the seller who made this request can cancel it."
          : "Only an admin can decide this request.",
    };
  }
  const from = ACTION_SOURCE[action];
  if (status !== from) {
    return {
      ok: false,
      status: 409,
      message: `This request is ${sentence(status)}, so it cannot be ${ACTION_DONE[action]}. Nothing was changed.`,
    };
  }

  const now = input.now;
  const to = ACTION_TARGET[action];

  switch (action) {
    case "approve": {
      const expectation = String(input.settlementExpectation ?? "").trim();
      if (!expectation) {
        return {
          ok: false,
          status: 400,
          // What the approval has to answer is what the seller can expect, not a date: an
          // honest answer may be that nothing is scheduled yet, and a refusal that asked for
          // "when the money will be final" would be telling an admin to invent a time.
          message:
            "Approving a request has to say what the seller can expect - the channel's own time, or that the transfer has not been scheduled yet - because that sentence is stored on the request and the seller reads it. Nothing was changed.",
        };
      }
      // The answer has to be one this request's own channel can give. The list is the same one
      // the approve screen renders, and it is read from the request's methodType rather than
      // from the four windows a destination might have had: an admin could otherwise promise
      // "Arrives immediately" on a post destination and the seller would read it on their row.
      const allowed = settlementChoicesFor(input.methodType ?? null);
      if (!allowed.includes(expectation)) {
        // The sentence is composed, so it has to survive the labels it quotes: two of them end
        // with a full stop of their own, and appending one after the list printed ".." on a
        // post destination while a bank card read cleanly. Stripping the trailing stops here
        // means one full stop at the end of the sentence for every channel in the table,
        // including one added next month with a period of its own.
        const channel = String(input.methodType ?? "").trim().replace(/_/g, " ") || "unknown";
        const labels = allowed.map((answer) => String(answer).trim().replace(/\.+$/, ""));
        return {
          ok: false,
          status: 400,
          // The realistic route to this refusal is a screen that is out of date - a tab opened
          // before the request changed channel - so it says so, and says what to do instead of
          // leaving the admin to press the same button again.
          message:
            `This ${channel} request cannot promise that. What its channel offers is: ` +
            `${labels.join(" / ")}. The screen is showing an out-of-date list - reload it to ` +
            `see this request's current channel, then choose again. Nothing was changed.`,
        };
      }
      if (typeof input.customerBearsFees !== "boolean") {
        return {
          ok: false,
          status: 400,
          message:
            "Approving a request has to say which side pays the rail's fees. Nothing was changed.",
        };
      }
      return {
        ok: true,
        action,
        from,
        to,
        update: {
          status: to,
          decidedAt: now,
          decidedBy: String(input.decidedBy ?? "") || null,
          settlementExpectation: expectation,
          customerBearsFees: input.customerBearsFees,
        },
      };
    }
    case "decline":
    case "fail": {
      const note = String(input.note ?? "").trim();
      if (!note) {
        return {
          ok: false,
          status: 400,
          message:
            action === "fail"
              ? "A payout that did not arrive has to record the rail's reason, because the seller was told it was approved and needs to read why it was not paid. Nothing was changed."
              : "A decline has to say why, in the words the seller reads. Nothing was changed.",
        };
      }
      return {
        ok: true,
        action,
        from,
        to,
        update: {
          status: to,
          decidedAt: now,
          decidedBy: String(input.decidedBy ?? "") || null,
          decisionNote: note,
        },
      };
    }
    case "cancel":
      return {
        ok: true,
        action,
        from,
        to,
        update: { status: to, cancelledAt: now },
      };
    case "pay": {
      const settled = positiveIntegerOrNull(input.settledMinor);
      if (settled === null) {
        return {
          ok: false,
          status: 400,
          message:
            "Paying a request has to record what the rail actually paid, in minor units. Nothing was changed, because a figure nobody measured is worse than none.",
        };
      }
      if (settled > Math.round(Number(input.amountMinor) || 0)) {
        return {
          ok: false,
          status: 409,
          message:
            "The rail's figure is more than the request asked for, so one of the two is wrong. Nothing was changed.",
        };
      }
      const reference = String(input.payoutReference ?? "").trim();
      if (!reference) {
        return {
          ok: false,
          status: 400,
          message:
            "Paying a request has to record the rail's own transaction id. Nothing was changed.",
        };
      }
      // The admin's own words travel with a pay on a destination whose rail was retired under
      // an approved request: no rail could have sent that money, a person moved it by hand and
      // typed the transfer's reference into the rail's field, and without the sentence the paid
      // row reads exactly like a rail settlement. Scoped to the retired case and not offered
      // on a rail that still pays, because the note is printed as the seller's status tooltip
      // and an admin's remark about an ordinary pay is not the seller's to read.
      const handNote = String(input.note ?? "").trim();
      // Required on a retired destination. A note that arrives for a rail that can still pay is
      // ignored rather than recorded - the write below takes it only for a retired destination -
      // so this is not an optional field on every pay. The screen asks for the sentence and will
      // not submit without it, and this refuses it too: a rule that lives only in the screen is a
      // rule a scripted call with an admin session walks around, which is the same reason the
      // settlement expectation is checked here.
      if (isRetiredDestination(input.methodType) && !handNote) {
        return {
          ok: false,
          status: 400,
          message:
            "This destination's rail was retired, so a person moved this money rather than the rail paying it. Paying it has to say how it moved, in your own words: the reference alone reads like a rail settlement. Nothing was changed.",
        };
      }
      return {
        ok: true,
        action,
        from,
        to,
        update: {
          status: to,
          payoutReference: reference,
          payoutAt: now,
          settledAt: now,
          settledMinor: settled,
          // The payer, not the approver. `decidedBy` is left exactly as the decision wrote it: the
          // pay transition used to write it too, so paying an approved request replaced the admin
          // who approved it with the admin who paid, while `decidedAt` stayed at the approval - one
          // name standing for two acts at one instant. The two acts have a column each now, and a
          // request's history is readable from the row: asked on a date, approved (or refused) by
          // this admin on a date, paid by this admin on a date with this reference.
          paidBy: String(input.decidedBy ?? "") || null,
          ...(isRetiredDestination(input.methodType) && handNote ? { decisionNote: handNote } : {}),
        },
      };
    }
    default:
      return { ok: false, status: 400, message: "That is not a decision this request can be given." };
  }
};
