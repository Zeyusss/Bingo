// Whether an order waiting for reconciliation can be cleared yet.
//
// A stamped order (orders.ts flagPaidOrdersWithoutStock) is refused by
// claimableOrderWhere, so clearing the stamp puts it back in front of the
// completion path - and completion is what takes the units. A blind clear is the
// harm #522 fixed, pointed the other way: the order completes by spending stock
// nobody set aside for it.
//
// What completion does with each line, from completeOrders:
//   - commitReservation claims the session's held row and reports the product
//     committed whenever it converts it, whatever the row's quantity. So a
//     partial hold - 1 unit held for an order of 3 - is not "half covered": the
//     line is skipped after the conversion and the order goes Paid for units
//     never taken.
//   - With no held row, it takes available stock while `stock >= quantity`, and
//     only after that falls back to reservedStock, which is another buyer's hold.
//
// So a line is covered when the session still holds all of it, or when it holds
// none of it and available stock covers it. A hold larger than the order needs is
// not coverage either: completion converts the session's whole held row
// (commitReservation), so the excess would leave reservedStock into totalSales for
// units no order contains. That shape is refused here rather than completed - the
// two readers disagree about who owns the excess, and the excess has to be
// released by a person, not sold and not reported as taken from stock.
export interface OrderLine {
  productId: string;
  quantity: number;
}

export interface StockShortfall {
  productId: string;
  needed: number;
  held: number;
  available: number;
  // "short": the units are not there. "surplus": the session holds more than the
  // order needs, so completing would sell units the order does not contain.
  kind: "short" | "surplus";
}

/** The order's lines summed per product: two sizes of one shirt are two lines. */
export const totalByProduct = (lines: Array<OrderLine>): Map<string, number> => {
  const totals = new Map<string, number>();
  for (const line of lines) {
    totals.set(line.productId, (totals.get(line.productId) ?? 0) + Number(line.quantity ?? 0));
  }
  return totals;
};

export const shortfallsAtClear = (
  lines: Array<OrderLine>,
  heldByProduct: Map<string, number>,
  availableByProduct: Map<string, number>,
): StockShortfall[] => {
  const short: StockShortfall[] = [];
  for (const [productId, needed] of totalByProduct(lines)) {
    const held = heldByProduct.get(productId) ?? 0;
    const available = availableByProduct.get(productId) ?? 0;
    if (held > needed) {
      short.push({ productId, needed, held, available, kind: "surplus" });
      continue;
    }
    if (held === needed) continue;
    // No held row at all: completion takes these from available stock.
    if (held === 0 && available >= needed) continue;
    short.push({ productId, needed, held, available, kind: "short" });
  }
  return short;
};

/** The refusal, in words an admin can act on. */
export const describeShortfalls = (short: Array<StockShortfall>): string =>
  short
    .map((item) =>
      item.kind === "surplus"
        ? `${item.productId} holds ${item.held} for an order of ${item.needed}`
        : `${item.productId} needs ${item.needed} (${item.held} still held, ${item.available} in stock)`,
    )
    .join("; ");
