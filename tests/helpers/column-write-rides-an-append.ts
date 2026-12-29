// A write of `orders.refundedMinor` and the append that records what moved it commit together.
//
// The column is the figure readers price from and the order's log is the account it has to match.
// Every writer of the column is supposed to move it inside the same transaction as the append that
// says what happened - that is what makes the heal (`logConsistentBase`, order-events.ts) a repair
// for rows written before the rule rather than a routine correction - and until this helper that
// claim rested on reading each writer, which is a reading and not a measurement.
//
// What it asserts, on the transaction handle a path was driven with: an append on that handle whose
// own figure is the figure the write moved. Not a count of appends - counting is not the claim, and
// that was measured rather than argued: removing the `cancelled` append from the cancel route leaves
// `refund_committed` on the same transaction, so a rule that counted appends stayed green with the
// right append deleted.
//
// A path whose append names the refund by id rather than by amount passes `carries: "id"` and says
// so in its own case, instead of this helper lowering the rule for every path. `appendSetOf(tx)`
// prints what each append carried, so a report can show whether a mutation was decisive or masked by
// a second append.
//
// READ THIS BEFORE WRITING A CASE AGAINST THIS HELPER. Two things cost hours today.
//
//   1. THE APPEND CANNOT BE FOUND FROM THE EVENT KIND. `refund_settled` alone is written to the
//      order log from nine sites across five files as of the head this landed on - and that number
//      is given as a warning, not as a list to trust: it was two, then five, then nine while three
//      of us counted it in one afternoon, and a line-numbered list here would rot the same way and
//      be believed. Probe the frame instead: drive the path, wrap the append the double records, and
//      read the stack for the file and line that actually appended. Two mutations of the first two
//      `refund_settled` sites left 195 cases green; only the stack named the site the case was about.
//
//   2. THE MUTATION MUST REMOVE THE CALL, NOT RENAME ITS KIND. Renaming the kind reds only 2 of 195,
//      because this helper matches on the figure the append carries and not on its kind. That is the
//      helper working as designed. A reader who tries the rename first sees two reds, concludes the
//      case is weak, and stops - which is why the mutation that counts is the one that deletes the
//      append and shows the assertion red with `Expected: >= 1, Received: 0`.
//
// WHAT IT DOES NOT SEE, stated rather than left to be found. It reads the double, so it measures the
// paths a spec drives and no others - a path whose own spec stops at the returned descriptor is
// invisible until a case drives its caller. It compares the figure only where the case names one;
// an append that carries no figure at all cannot satisfy the rule, and that is the signal to ask
// whether the path accounts for the fact and not the money rather than to loosen the rule.
export type ColumnWriteAndAppend = {
  /** Every `orders` write on the handle whose `data` carries `refundedMinor`. */
  columnWrites: any[];
  /** Every append on the handle, with the figure each one carried. */
  appends: { kind: string | null; amountMinor: number | null }[];
  /** The appends whose own figure is the one the case is about. */
  matching: { kind: string | null; amountMinor: number | null }[];
};

const figureOf = (entry: any): number | null => {
  const raw = entry?.amountMinor ?? entry?.data?.amountMinor;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n) : null;
};

export const columnWriteAndAppendOn = (tx: any): ColumnWriteAndAppend => {
  const columnWrites = (((tx?.orders?.updateMany?.mock?.calls ?? []) as any[][]) as any[])
    .map((call) => call?.[0])
    .filter((args) => args && args.data && "refundedMinor" in args.data);
  const appends = ((tx?.order_events?.create?.mock?.calls ?? []) as any[][]).map((call) => {
    const entry = call?.[0] ?? {};
    return { kind: entry?.data?.kind ?? entry?.kind ?? null, amountMinor: figureOf(entry?.data ?? entry) };
  });
  return { columnWrites, appends, matching: [] };
};

/**
 * Assert that a column write is ridden by the append that records the same figure.
 *
 * `figureMinor` is the figure the case is about - what the write moved, or the amount the release
 * took off. An append whose `data.amountMinor` is that figure is the append for this write; an
 * append that merely happened on the same transaction is not, and a rule that counted appends would
 * pass with the right append deleted (measured: removing `cancelled` from the cancel route left
 * `refund_committed` on the same transaction and the count rule stayed green).
 *
 * Pass `carries: "id"` for a path whose append names the refund by id rather than by amount: the
 * assertion then requires an append whose data carries the id, and the case says so, rather than
 * this helper lowering the rule for every path.
 */
export const expectColumnWriteRidesAnAppend = (
  tx: any,
  options: { figureMinor?: number; carries?: "id"; refundId?: string } = {},
): ColumnWriteAndAppend => {
  const pairing = columnWriteAndAppendOn(tx);
  expect(pairing.columnWrites.length).toBeGreaterThanOrEqual(1);
  const matching =
    options.carries === "id"
      ? ((tx?.order_events?.create?.mock?.calls ?? []) as any[][])
          .map((call) => call?.[0] ?? {})
          .filter((entry) => {
            const id = entry?.data?.refundId ?? entry?.refundId ?? null;
            return options.refundId ? id === options.refundId : typeof id === "string" && id.length > 0;
          })
          .map((entry) => ({ kind: entry?.data?.kind ?? entry?.kind ?? null, amountMinor: figureOf(entry?.data ?? entry) }))
      : pairing.appends.filter((entry) => entry.amountMinor !== null && entry.amountMinor === options.figureMinor);
  expect(matching.length).toBeGreaterThanOrEqual(pairing.columnWrites.length);
  return { ...pairing, matching };
};

/** What the handle's appends carried, for a report that has to say whether a mutation was masked. */
export const appendSetOf = (tx: any): string =>
  columnWriteAndAppendOn(tx).appends.map((a) => `${a.kind}:${a.amountMinor}`).join(", ") || "(none)";
