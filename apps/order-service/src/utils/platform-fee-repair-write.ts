// One repaired row: the fee the repair records, and the seller's earning it has to record with
// it (row 1073).
//
// The fee alone is half a two-sided number. The seller's earning is written by the ledger, and
// the ledger earns a Paid, Delivered, platform-held row once the fee is recorded - but nothing
// called it from this repair, so the fee landed and the earning did not, and the order read
// settled with nobody paid. The old answer was to refuse those rows; the answer here is to
// finish them.
//
// Idempotency is the two writers' own and is proven, not added: the fee write is guarded on
// "still unmarked, still zero" (orphanedFeeWriteWhere), so a second run matches nothing and
// never reaches the ledger; and the ledger's earning insert is keyed on
// `order:<id>:earning`, so even a second call writes nothing new.
import { earningKeyOf } from "@packages/utils/seller-ledger";
import { orphanedFeeWriteWhere } from "./platform-fee-repair-filters";

/**
 * What came of one repaired row.
 *
 * An empty `written` is not the same as a missing earning, and the ledger answers it in three
 * situations that look identical from the array: a destination charge, which never had an
 * earning to write; a row whose earning the ledger already holds; and a row the ledger refused.
 * Reporting all three as missing made every run that touched a destination charge exit 2 with a
 * blank reason, which teaches an operator to ignore the exit code the reporting exists for.
 */
export type FeeRepairOutcome = "earned" | "already-earned" | "nothing-to-earn" | "missing";

export const classifyFeeRepair = (args: {
  /** The plan's own reading: a destination charge paid the seller at capture. */
  fundsHeldBy: string | null;
  /** Whether the order's money was cash the courier collected, which can still earn. */
  isCash?: boolean;
  earning: { written: string[]; skipped?: string; dropped?: unknown; refusals?: unknown[] } | null;
  /** Whether the ledger already holds this order's earning, read by its own key. */
  earningAlreadyHeld: boolean;
}): { outcome: FeeRepairOutcome; reason: string | null } => {
  const earning = args.earning;
  if (!earning) return { outcome: "missing", reason: "the fee was not written" };
  if ((earning.written ?? []).length > 0) return { outcome: "earned", reason: null };
  const refused = Array.isArray(earning.refusals) && earning.refusals.length > 0;
  if (earning.dropped || refused || (typeof earning.skipped === "string" && earning.skipped.length > 0)) {
    // A skip that names a reason, a dropped movement or a refusal is a real miss: the fee
    // landed and something on the seller's side did not.
    return {
      outcome: "missing",
      reason: earning.skipped && earning.skipped.length > 0
        ? earning.skipped
        : earning.dropped
          ? "the ledger dropped a movement"
          : "the ledger refused the earning",
    };
  }
  if (args.earningAlreadyHeld) return { outcome: "already-earned", reason: null };
  // Nothing was written and nothing was refused: the row had no earning to write. A platform
  // row is the one that cannot be explained that way, so it stays a miss.
  if (args.fundsHeldBy === "platform" && !args.isCash) {
    return { outcome: "missing", reason: "the ledger wrote nothing for a platform row" };
  }
  return { outcome: "nothing-to-earn", reason: null };
};

export type RepairedFeeShare = {
  /** Whether this run recorded the fee. False means the row was already repaired or moved. */
  feeWritten: boolean;
  /**
   * What the ledger answered, when the fee was written this run. `written` empty means the fee
   * landed and the earning did not - the row this repair exists to stop leaving behind.
   */
  earning: { written: string[]; skipped?: string; dropped?: unknown; refusals?: unknown[] } | null;
  /** Whether the ledger holds this order's earning after the call, by its own key. */
  earningAlreadyHeld: boolean;
};

export const repairFeeShare = async (args: {
  orderId: string;
  feeMinor: number;
  fundsHeldBy: string | null;
  /** The guarded write's client. Defaults to the shared Prisma client in the caller. */
  client: any;
  /** The ledger call, injected so the caller owns the client and a spec owns the answer. */
  sync: (orderId: string) => Promise<{
    written: string[];
    skipped?: string;
    dropped?: unknown;
    refusals?: unknown[];
  }>;
  now?: Date;
}): Promise<RepairedFeeShare> => {
  const written = await args.client.orders.updateMany({
    where: orphanedFeeWriteWhere(args.orderId) as any,
    data: {
      platformFeeMinor: args.feeMinor,
      platformFeeRecordedAt: args.now ?? new Date(),
      fundsHeldBy: args.fundsHeldBy,
    },
  });
  if (!written?.count) return { feeWritten: false, earning: null, earningAlreadyHeld: false };
  // The fee is on the row, so the ledger can price the earning from it. Awaited rather than
  // fired and forgotten: the caller reports which rows came out with both sides and which came
  // out with one, and a promise nobody awaits cannot say that.
  const earning = await args.sync(args.orderId);
  // Read by the ledger's own key rather than guessed from an empty `written`: a second run, or a
  // row another path already earned, answers with nothing to write and that is completion.
  const held = (earning?.written ?? []).length > 0
    ? true
    : Boolean(await args.client.ledger_entries?.findFirst?.({
        where: { idempotencyKey: earningKeyOf(args.orderId) },
        select: { id: true },
      }));
  return { feeWritten: true, earning, earningAlreadyHeld: held };
};
