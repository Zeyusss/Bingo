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
import { orphanedFeeWriteWhere } from "./platform-fee-repair-filters";

export type RepairedFeeShare = {
  /** Whether this run recorded the fee. False means the row was already repaired or moved. */
  feeWritten: boolean;
  /**
   * What the ledger answered, when the fee was written this run. `written` empty means the fee
   * landed and the earning did not - the row this repair exists to stop leaving behind.
   */
  earning: { written: string[]; skipped?: string; dropped?: unknown; refusals?: unknown[] } | null;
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
  if (!written?.count) return { feeWritten: false, earning: null };
  // The fee is on the row, so the ledger can price the earning from it. Awaited rather than
  // fired and forgotten: the caller reports which rows came out with both sides and which came
  // out with one, and a promise nobody awaits cannot say that.
  return { feeWritten: true, earning: await args.sync(args.orderId) };
};
