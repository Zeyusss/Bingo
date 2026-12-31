import type { Prisma } from "@prisma/client";
// Performing a withdrawal decision: the compare-and-set, and the debit it writes.
//
// The rule that decides what is legal lives in packages/utils/seller-withdrawal-decision.ts
// and touches no database. This file does the two things a rule cannot: it claims the row
// with a conditional update on the state the rule read, so two people pressing the same
// button produce one transition, and on `pay` it writes the ledger debit in the same
// transaction as the status - a row that says paid with no debit is a payout the wallet
// never counts, and a debit with no paid row is money taken twice on the next attempt.
import prisma from "@packages/libs/prisma";
import { formatEgp } from "@packages/utils/currency";
import { formatDay } from "@packages/utils/date";
import {
  LEDGER_DIRECTION,
  SELLER_ENTRY,
  SELLER_LEDGER_ACCOUNT,
  walletBalanceOf,
} from "@packages/utils/seller-ledger";
import {
  WALLET_LOCK_RETRY_ATTEMPTS,
  bumpWalletLock,
  sleep,
  walletLockBackoffMsFor,
} from "./wallet-lock";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
} from "./seller-ledger-write";
import { readShopLedgerWithGaps } from "./seller-ledger-gap";
import { findLedgerRowsWithoutCreatedAt, isConversionFailure } from "./seller-ledger-malformed";
import { pendingRequestRowsFor, rivalRequestFor } from "./withdrawal-request-rows";
import { COUNTED_TOWARD_CAPS, withdrawalWaitSplitOf } from "@packages/utils/seller-withdrawal";
import { createLogger } from "@packages/libs/logs/structured-logger";

// The service's own logger, the same one the withdrawal handlers use: a refusal nobody can
// find afterwards is a support ticket with no evidence.
const logger = createLogger("order-service");
import {
  decideWithdrawal,
  type WithdrawalAction,
  type WithdrawalDecisionInput,
} from "@packages/utils/seller-withdrawal-decision";
import { isUncommittedAbort, isWriteConflict } from "@packages/utils/write-conflict";

/**
 * A ledger the payout read could not convert, so the balance it would pay from is a sum over
 * rows it did not read. Carried as an error out of the transaction so the refusal lands once,
 * in the catch below, rather than at the throw site - the transaction must abort either way,
 * and the sentence belongs to the caller that answers the admin.
 */
const withdrawalLedgerIncompleteMessage = (droppedRows: number): string =>
  `This shop's ledger has ${droppedRows} row(s) with no readable date, so the balance cannot be read in full and the payout was not made. Nothing was paid and the request is unchanged; a person has to repair those rows first.`;

class WithdrawalLedgerIncomplete extends Error {
  constructor(readonly droppedRows: number) {
    super(withdrawalLedgerIncompleteMessage(droppedRows));
    this.name = "WithdrawalLedgerIncomplete";
  }
}

export type DecideWithdrawalOutcome =
  | { ok: true; withdrawal: Record<string, any> }
  | { ok: false; reason: "refused"; status: number; message: string }
  | { ok: false; reason: "lost-claim" };

export type DecideWithdrawalRequest = {
  id: string;
  action: WithdrawalAction;
  actor: "seller" | "admin";
  /** The seller or admin taking the decision, when the caller knows it. */
  actorId?: string | null;
  note?: string | null;
  settledMinor?: number | null;
  payoutReference?: string | null;
  settlementExpectation?: string | null;
  customerBearsFees?: boolean | null;
  now?: Date;
};

/** The ledger key of a payout's debit. One request, one debit, however many retries. */
export const withdrawalLedgerKey = (id: string): string => `withdrawal:${id}`;

/**
 * The refusal for a rail reference that another request of the same shop already carries.
 *
 * One transfer is one payment: recording it on a second request makes both rows read paid
 * while the seller received it once, and the two debits in the ledger are then a payout the
 * shop never got. The sentence names the other request, because the admin's next step depends
 * on which request the rail actually paid, and that is the only place the answer is written.
 */
const referenceTakenMessage = (reference: string, rival: Record<string, any> | null): string => {
  const paidAt = rival?.payoutAt ? new Date(rival.payoutAt) : null;
  const when =
    paidAt && !Number.isNaN(paidAt.getTime()) ? `, paid ${formatDay(paidAt)}` : "";
  return (
    `The rail's reference ${reference} is already recorded on request ${String(rival?.id ?? "")}${when}. ` +
    "Nothing was recorded here and no debit was taken. One transfer pays one request: if the rail " +
    "sent a single transfer meant to cover both, this request was never paid, and it needs its own " +
    "transfer under its own reference."
  );
};

const referenceTaken = (reference: string, rival: Record<string, any> | null) =>
  Object.assign(new Error(referenceTakenMessage(reference, rival)), { code: "REFERENCE_TAKEN" });

/**
 * A seam for the one case that has to prove the serialization point, and for nothing else:
 * the live race case holds the payout between its balance read and its write so the reversal
 * can commit in that gap. Production passes no hooks, so the callback is never installed
 * there - the same shape, and the same reason, as withdrawal-commit.ts's afterPendingRead.
 */
export type WithdrawalPayHooks = {
  afterBalanceRead?: (attempt: number) => Promise<void>;
};

/**
 * A money figure as a number, or null when it was not read.
 *
 * Null rather than zero, because zero is a fact about the seller's money and absence is not. Used on
 * a figure that is persisted and printed, so a default here becomes a claim a person reads.
 */
const minorOrNull = (value: unknown): number | null => {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : null;
};

export const decideWithdrawalById = async (
  request: DecideWithdrawalRequest,
  client: any = prisma,
  hooks: WithdrawalPayHooks = {},
): Promise<DecideWithdrawalOutcome> => {
  const row = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
  if (!row) {
    return { ok: false, reason: "refused", status: 404, message: "That request does not exist." };
  }

  const input: WithdrawalDecisionInput = {
    action: request.action,
    status: String(row.status ?? ""),
    now: request.now ?? new Date(),
    amountMinor: Number(row.amountMinor),
    actor: request.actor,
    decidedBy: request.actorId ?? null,
    note: request.note ?? null,
    settledMinor: request.settledMinor ?? null,
    payoutReference: request.payoutReference ?? null,
    settlementExpectation: request.settlementExpectation ?? null,
    // The channel the request was made to, so the approval's promise is checked against the
    // list that channel can actually keep.
    methodType: String((row as any).methodType ?? "") || null,
    customerBearsFees: request.customerBearsFees ?? null,
  };

  const decision = decideWithdrawal(input);
  if (!decision.ok) {
    return { ok: false, reason: "refused", status: decision.status, message: decision.message };
  }

  if (request.action !== "pay") {
    const claimed = await client.withdrawal_requests.updateMany({
      where: { id: request.id, status: decision.from },
      data: decision.update,
    });
    if (claimed?.count !== 1) return { ok: false, reason: "lost-claim" };
    const after = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
    return { ok: true, withdrawal: after as Record<string, any> };
  }

  // The pay transition: the debit is what the rail paid, keyed per request, and it is
  // written under the same conditional claim as the status, so the two cannot disagree.
  const settled = Number(decision.update.settledMinor);
  // The reference the pay decision wrote, and the key the duplicate guard is built on.
  const reference = String(decision.update.payoutReference ?? "");
  try {
    let attemptNumber = 0;
    const payOnce = () =>
      client.$transaction(async (tx: Prisma.TransactionClient) => {
      attemptNumber += 1;
      // What the shop holds at this moment, read through the transaction's own client so
      // the figure cannot come from outside it. The request's own amount is added back
      // because an approved request is already subtracted from available: the question is
      // whether the wallet covers the payout, not whether it covers it twice.
      const shopId = String(row.shopId);
      const [ledgerRead, heldMinor, refundReservedMinor, pendingRows] = await Promise.all([
        readShopLedgerWithGaps(shopId, {}, tx),
        heldMinorForShop(shopId, tx),
        reservedRefundHoldMinorForShop(shopId, tx),
        // Both id forms, for the reason `shop-wallet-figures` gives: the rows the caps count are
        // money already claimed, and one this read cannot see is money the wallet offers twice.
        pendingRequestRowsFor(tx, shopId, COUNTED_TOWARD_CAPS),
      ]);
      // A ledger this read could not convert is not a ledger to pay from: the balance is a sum
      // over rows, and the direction of the error depends on which row was dropped - a credit
      // dropped understates what the seller may take, a debit dropped overstates it. The payout
      // stops with a sentence rather than paying on an incomplete sum, and the shop and the
      // dropped ids go to the log so the refusal can be found and acted on afterwards.
      if (ledgerRead.gap.count > 0) {
        logger.error(
          `withdrawal ${request.id} refused: shop ${shopId}'s ledger has ${ledgerRead.gap.count} row(s) with no readable date (${ledgerRead.gap.ids.join(", ")}), so the balance cannot be read in full`,
        );
        throw new WithdrawalLedgerIncomplete(ledgerRead.gap.count);
      }
      const ledgerRows = ledgerRead.rows;
      // The same split the seller's screen reads, with this request left out: an approved
      // request is already subtracted from available, and the question here is whether the
      // wallet covers the payout, not whether it covers it twice (row 1220).
      const pendingRequestMinor = withdrawalWaitSplitOf(pendingRows as any[], {
        excludeRequestId: request.id,
      }).countedTowardCapsMinor;
      const available = walletBalanceOf(ledgerRows, {
        now: new Date(),
        heldMinor,
        pendingRequestMinor,
        refundReservedMinor,
      }).availableMinor;
      if (hooks.afterBalanceRead) await hooks.afterBalanceRead(attemptNumber);
      // The shop's barrier, taken after the reads above and before any write: a reversal
      // that commits between this transaction's snapshot and this bump makes the bump
      // conflict, this transaction abort, and the retry re-read the balance - which now
      // includes the reversal and refuses the payout.
      await bumpWalletLock(tx, shopId);
      // One transfer is one request. The reference is typed by the admin from the rail's own
      // confirmation, so nothing stops two requests of one shop from being given the same id;
      // the partial unique index refuses the write, and this read refuses it first with a
      // sentence that names the row the reference is already on. Read through the
      // transaction's client so the answer comes from the snapshot the write below uses.
      // Both id forms on the shop, so the rival request is reached whichever way it was written;
      // the request being paid is excluded by its own id in the helper.
      const rival = await rivalRequestFor(tx, shopId, reference, String(request.id));
      if (rival) throw referenceTaken(reference, rival);
      if (settled > available) {
        const refusal: any = new Error("insufficient balance");
        refusal.code = "INSUFFICIENT_BALANCE";
        refusal.availableMinor = available;
        // The decision was made on the settled figure, so the sentence and the row carry
        // that one rather than falling back to the amount that was asked for.
        refusal.settledMinor = settled;
        throw refusal;
      }
      const claimed = await tx.withdrawal_requests.updateMany({
        where: { id: request.id, status: decision.from },
        // A successful pay clears the refusal pair in the same write that marks the row
        // paid: the column should not go on saying a paid payout was refused, and clearing
        // it here keeps every reader from having to guard on the status.
        data: {
          ...decision.update,
          payRefusedAt: null,
          payRefusedAvailableMinor: null,
          payRefusedSettledMinor: null,
        },
      });
      if (claimed?.count !== 1) {
        // The claim matched nothing. Either another writer holds the row - the truth is
        // "lost" - or this transaction is the one that committed while the client saw the
        // abort, in which case the row is paid and answering "lost" would be false about a
        // payout that did land. The P2002 arm below re-reads for the same reason.
        const after = await tx.withdrawal_requests.findUnique({ where: { id: request.id } });
        if (after && String(after.status) === String(decision.update.status ?? "paid")) {
          return after;
        }
        return null;
      }
      await tx.ledger_entries.create({
        data: {
          orderId: null,
          shopId: String(row.shopId),
          account: SELLER_LEDGER_ACCOUNT,
          entryType: SELLER_ENTRY.withdrawal,
          amountMinor: settled,
          direction: LEDGER_DIRECTION.debit,
          memo: `Withdrawal paid to ${String(row.methodMasked ?? "your destination")}`,
          idempotencyKey: withdrawalLedgerKey(request.id),
        },
      });
      return tx.withdrawal_requests.findUnique({ where: { id: request.id } });
    });

    // The retry ships with the barrier, never after it: a lock without a retry turns a lost
    // conflict into a 500 on a payout, which is worse than the race it fixes. Same shape and
    // numbers as the request commit (withdrawal-commit.ts).
    let paid: any = null;
    for (let attempt = 1; attempt <= WALLET_LOCK_RETRY_ATTEMPTS; attempt += 1) {
      try {
        paid = await payOnce();
        break;
      } catch (error: any) {
    if (error instanceof WithdrawalLedgerIncomplete) {
      return { ok: false, reason: "refused", status: 409, message: String(error.message) };
    }
    if (isConversionFailure(error)) {
      // The gap read runs inside the transaction, and a statement that fails leaves that
      // transaction unable to run the recovery reads that would say which row it was. So the
      // failure can arrive here with no gap in hand: find the rows outside the transaction
      // and refuse with the same sentence, rather than letting a P2032 become a 500 on a
      // payout.
      const refusedShopId = String(row.shopId);
      const unreadable = await findLedgerRowsWithoutCreatedAt(refusedShopId, client);
      // Same boundary as the reopen route, and the same test: with no unreadable row there is
      // nothing for the ledger sentence to be true of, whatever column the error named. A row whose
      // amount will not convert is invisible to a read that only looks for rows it cannot date, and
      // the sentence would print a zero about dates. It leaves as it did before the widen.
      if (unreadable.count === 0) throw error;
      logger.error(
        `withdrawal ${request.id} refused: shop ${refusedShopId}'s ledger has ${unreadable.count} row(s) with no readable date (${unreadable.ids.join(", ")}), so the balance cannot be read in full`,
      );
      return {
        ok: false,
        reason: "refused",
        status: 409,
        message: withdrawalLedgerIncompleteMessage(unreadable.count),
      };
    }
        // Both facts, asked for by name: another writer won the race, or the transaction ended
        // and the client cannot say whether it committed. The second is only retryable here,
        // where the write is keyed and the retry re-reads the row.
        if (!isWriteConflict(error) && !isUncommittedAbort(error)) throw error;
        if (attempt === WALLET_LOCK_RETRY_ATTEMPTS) {
          return {
            ok: false,
            reason: "refused",
            status: 409,
            message:
              "The wallet kept changing while this payout was being recorded, so nothing was " +
              "written and the request is still approved. Check the rail for a transfer under this " +
              "reference before paying again: if one went out, record it here once the wallet " +
              "covers it; if none did, pay it.",
          };
        }
        await sleep(walletLockBackoffMsFor(attempt));
      }
    }
    if (!paid) return { ok: false, reason: "lost-claim" };
    return { ok: true, withdrawal: paid as Record<string, any> };
  } catch (error: any) {
    // The debit is already written under this key: a second pay of the same request. The
    // row is not approved any more, so the claim above would normally have refused it;
    // this arm is what covers the case where the first attempt wrote the debit and died
    // before its status landed.
    if (error?.code === "INSUFFICIENT_BALANCE") {
      // The row stays approved and records the refusal on its own two fields rather than
      // in decisionNote: that field is scoped to why a decision was made, and the fail
      // path already writes it. Two meanings in one column is how a reader ends up
      // trusting the wrong one.
      // A refusal whose error carries no figure is not a refusal of zero. `Number(...) || 0` wrote
      // 0 to `payRefusedAvailableMinor` and printed "The wallet held 0.00 EGP of the X it tried to
      // pay" - a statement about the seller's money made from a figure nobody read, kept on the row
      // and read back by the admin page. The only thrower of this code sets the figure today, so
      // this arm is unreachable as things stand; it is written for the second thrower, because the
      // column is nullable and the sentence has to survive it.
      const heldRead = minorOrNull(error.availableMinor);
      const refusedSettledMinor = Math.max(
        0,
        Math.round(Number(error.settledMinor ?? settled) || 0),
      );
      await client.withdrawal_requests
        .updateMany({
          where: { id: request.id, status: "approved" },
          data: {
            payRefusedAt: new Date(),
            payRefusedAvailableMinor: heldRead,
            payRefusedSettledMinor: refusedSettledMinor,
            updatedAt: new Date(),
          },
        })
        // A refused payout whose record did not land is a 409 with nothing on the row: the
        // seller sees no explanation and the admin sees a row that looks untouched. The
        // refusal itself is still correct, so this is logged rather than thrown.
        .catch((writeError: any) => {
          console.error("[withdrawal] refusal not recorded on the row", {
            withdrawalId: String(request.id),
            settledMinor: refusedSettledMinor,
            availableMinor: heldRead,
            error: writeError?.message ?? writeError,
          });
        });
      return {
        ok: false,
        reason: "refused",
        status: 409,
        // The state, not a cause: the code knows the wallet did not cover the payout. A
        // chargeback, a second payout, a new case hold or a reservation all produce the
        // same figure, so naming a refund here would be false in those cases.
        message:
          (heldRead === null
            ? `The wallet could not cover the ${formatEgp(refusedSettledMinor / 100)} it tried to ` +
              "pay, and how much it held could not be read. The request stays "
            : `The wallet held ${formatEgp(heldRead / 100)} of the ` +
              `${formatEgp(refusedSettledMinor / 100)} it tried to pay. The request stays `) +
          // "can be paid", not "will pay": nothing re-attempts a refused payout. Every
          // reader and writer of payRefusedAt is the two pages and this service, and no
          // job touches withdrawal_requests, so a promise of automatic payment would be
          // one the code does not keep.
          "approved and can be paid once the wallet covers it.",
      };
    }
    if (error?.code === "REFERENCE_TAKEN") {
      return { ok: false, reason: "refused", status: 409, message: String(error.message) };
    }
    if (error?.code === "P2002" || error?.code === 11000) {
      const after = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
      if (after && String(after.status) === "paid") return { ok: true, withdrawal: after };
      // The other shape a duplicate key takes here: the index refused the reference because
      // another request of this shop took it between the read above and this write. The same
      // refusal as the read path, so one situation reads as one sentence to the admin.
      const rival = await rivalRequestFor(client, String(row.shopId), reference, String(request.id));
      if (rival) {
        return {
          ok: false,
          reason: "refused",
          status: 409,
          message: referenceTakenMessage(reference, rival),
        };
      }
      return { ok: false, reason: "lost-claim" };
    }
    throw error;
  }
};
