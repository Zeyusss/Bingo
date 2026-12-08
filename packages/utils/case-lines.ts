// The record a refunding decision leaves behind, and the one rule for reading it.
//
// A decision that gives money back names the lines it gave it back for, as
// [{ lineId, productId, amountMinor }] in minor units: order_cases.decisionLines
// holds the current decision, and the same allocation sits on that decision's
// event in case_events.metadata.lines, which is what a reopened case leaves
// behind. Two services read that record - the order-service card that says what a
// seller earned, and the seller-service card that ranks products - so the shape
// and the parser live here rather than in either of them. A second parser of the
// same field would drift from this one the first time either changed, and nothing
// would notice: both would keep answering, with different numbers.

/**
 * One line's share of a refund, in minor units: the shape a decision stores.
 *
 * `lineId` says which line came back, `productId` says whose product it is, and
 * `amountMinor` is the money that line took off the shop. It is deliberately the
 * shape a ledger wants - one debit per line, in the unit the ledger writes - so
 * the record a decision leaves behind is the record a wallet ledger can read,
 * rather than a number it would have to split again from an order that has moved
 * on since.
 */
export type DecisionLineAllocation = {
  lineId: string;
  productId: string;
  amountMinor: number;
};

/** One refunding decision, as a reader needs it: what it gave back and to which lines. */
export type RecordedRefund = {
  amountMinor: number;
  allocations: DecisionLineAllocation[];
};

/** The allocations a case row or a case event stores, read back as written. */
export const storedAllocations = (
  value: unknown,
  /** Where this row came from, so a row that cannot be read can be found again. */
  context = "a recorded refund allocation",
): DecisionLineAllocation[] => {
  if (value === null || value === undefined) return [];
  // The stored shape is this code's own write, so anything else is a row that
  // cannot be read rather than a row with nothing in it. Skipping it would take
  // less money off a product than the refund actually took, which on a revenue
  // card is indistinguishable from a product that earned it. The throw names the
  // case it came from, because the failure surfaces on a card the seller is
  // looking at and the row has to be findable from there.
  if (!Array.isArray(value)) {
    throw new Error(`${context} is not a list: ${JSON.stringify(value)}`);
  }
  return value.map((row) => {
    const candidate = row as Partial<DecisionLineAllocation> | null;
    const lineId = typeof candidate?.lineId === "string" ? candidate.lineId : "";
    const productId = typeof candidate?.productId === "string" ? candidate.productId : "";
    const amountMinor = Number(candidate?.amountMinor);
    if (!lineId || !productId || !Number.isFinite(amountMinor)) {
      throw new Error(`${context} cannot be read: ${JSON.stringify(row)}`);
    }
    return { lineId, productId, amountMinor: Math.round(amountMinor) };
  });
};

/**
 * Whether the recorded decisions explain the whole of an order's refund.
 *
 * Three things have to hold, and the point of checking them is that a reader which
 * takes a partial record at face value credits money that was given back: every
 * refunding decision named its lines, the decisions' amounts add up to the money
 * that actually went back, and there was money to explain. An order is never
 * half-allocated - a partial record cannot say which of the remaining money
 * belongs to which line - so an order that fails any of these falls back whole,
 * and the caller says which arm it used.
 */
export const recordedRefundExplains = (input: {
  /** The order's money that went back, in minor units: total minus net revenue. */
  moneyBackMinor: number;
  recorded: RecordedRefund[];
}): boolean => {
  if (!(input.moneyBackMinor > 0)) return false;
  if (input.recorded.length === 0) return false;
  if (input.recorded.some((decision) => decision.allocations.length === 0)) return false;
  const recordedMinor = input.recorded.reduce((sum, decision) => sum + decision.amountMinor, 0);
  return recordedMinor === input.moneyBackMinor;
};

/** What the recorded decisions gave back on each product, in minor units. */
export const refundedMinorByProduct = (
  recorded: RecordedRefund[],
): Map<string, number> => {
  const byProduct = new Map<string, number>();
  for (const decision of recorded) {
    for (const allocation of decision.allocations) {
      byProduct.set(
        allocation.productId,
        (byProduct.get(allocation.productId) ?? 0) + allocation.amountMinor,
      );
    }
  }
  return byProduct;
};
