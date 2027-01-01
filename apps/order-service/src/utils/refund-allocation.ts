// Placing a payment's refunds on the orders that payment covers.
//
// One payment can carry several shops' orders, and Stripe reports refunds
// against the charge, not the order. Two ways of recording that were wrong:
//
//   - writing the charge's cumulative `amount_refunded` on every order it named,
//     so two refunds naming two different orders each ended up with the running
//     total, and each order's cap believed more had been refunded than was;
//   - marking the whole payment unattributed whenever no refund named an order,
//     which put a person in the middle of money that could be placed.
//
// What replaces both: each refund is placed once, on the order it names, up to
// what that order was charged for - its goods plus the delivery on it. A refund that names no order - and any part of a named
// refund that will not fit - is split across the orders that still have room, in
// proportion to what those orders were worth, in whole minor units, with the
// remainder landing on the last order by creation so the sum is exact.
//
// The plan is a pure function of the orders and the full refund list, so a
// replayed webhook computes the same numbers and writes nothing new, and a refund
// that cannot be placed is returned as unallocated rather than invented.

export type AllocatableOrder = {
  id: string;
  /** The order's own total for the goods, in minor units. */
  totalMinor: number;
  /**
   * The delivery charge the buyer paid on this order, in minor units.
   *
   * It is part of what the buyer was charged - the payment intent is goods plus delivery - so it is
   * part of what a refund can place. Capping an order at its goods total made a full refund of a
   * shipped order short by exactly this figure: the money was on the charge, no order had room for
   * it, and the payment was marked unattributed with a case held over a refund that had been placed
   * perfectly well. Absent or null on an order placed before delivery was priced, which is zero and
   * not a missing fact.
   */
  shippingFeeMinor?: number | null;
  /** What is already recorded on this order as refunded, in minor units. */
  refundedMinor: number;
  /**
   * How much of that recorded money actually moved - the order's settled marker - in
   * minor units. A case decision writes the amount it is about to pay into
   * refundedMinor before anything leaves, so a row can carry committed money that has
   * not moved, and only this column can tell the two apart.
   */
  settledMinor: number;
  createdAt: Date | string;
};

export type AllocatableRefund = {
  id: string;
  /** The refund's own amount, in minor units, never the charge's running total. */
  amountMinor: number;
  /** The order the refund names in its metadata, when it names one. */
  orderId?: string | null;
};

export type OrderAllocation = {
  orderId: string;
  /** What was already recorded before this plan. */
  alreadyMinor: number;
  /** What the refund list places on this order. */
  plannedMinor: number;
  /** What this plan adds over what is recorded, always >= 0. */
  addedMinor: number;
  /** The absolute value to write: the higher of what is recorded and the plan. */
  targetMinor: number;
  /** The refunds this order's share came from, for the record. */
  refundIds: string[];
};

export type AllocationPlan = {
  allocations: OrderAllocation[];
  /** How much of the refunded total this plan placed. */
  allocatedMinor: number;
  /** What no order had room for. Reported, never written anywhere. */
  unallocatedMinor: number;
  /** The refunded total the plan was built against. */
  refundedMinor: number;
};

/**
 * What a refund may place on this order: the goods it was sold for plus the delivery the buyer paid
 * on it. Never the order's `total` alone - the buyer's charge carries both, so a cap of one leaves
 * the other with nowhere to land.
 */
export const chargedMinor = (order: Pick<AllocatableOrder, "totalMinor" | "shippingFeeMinor">): number =>
  Math.max(0, wholeMinor(order.totalMinor)) + Math.max(0, wholeMinor(order.shippingFeeMinor ?? 0));

const wholeMinor = (value: unknown): number => {
  const n = Math.round(Number(value ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const creationOrder = (a: AllocatableOrder, b: AllocatableOrder): number => {
  const at = new Date(a.createdAt).getTime();
  const bt = new Date(b.createdAt).getTime();
  if (at !== bt) return at - bt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * Split `amount` across the orders that still have room, in proportion to their
 * totals, in whole minor units, with the remainder on the last order by creation.
 *
 * `room` is mutated: the caller keeps the running capacity. Anything that fits
 * nowhere comes back as the return value instead of being dropped silently.
 */
const splitProportionally = (
  amount: number,
  orders: AllocatableOrder[],
  room: Map<string, number>
): { placed: Map<string, number>; leftover: number } => {
  const placed = new Map<string, number>();
  let pool = amount;

  // Water-filling: a round places floors of each order's proportional share, and
  // whatever an order could not take goes back into the pool for the next round.
  // Three rounds is plenty for two or three orders; the bound only stops a
  // pathological input from spinning.
  for (let round = 0; round < 10 && pool > 0; round += 1) {
    const eligible = orders.filter((order) => (room.get(order.id) ?? 0) > 0);
    if (eligible.length === 0) break;

    const weight = eligible.reduce((sum, order) => sum + order.totalMinor, 0);
    let placedThisRound = 0;

    if (weight <= 0) {
      // No order has a total to weigh by: one minor unit each, last by creation
      // first, until the pool runs out or there is no room left.
      for (const order of [...eligible].reverse()) {
        if (pool - placedThisRound <= 0) break;
        const take = Math.min(1, room.get(order.id) ?? 0, pool - placedThisRound);
        if (take <= 0) continue;
        placed.set(order.id, (placed.get(order.id) ?? 0) + take);
        room.set(order.id, (room.get(order.id) ?? 0) - take);
        placedThisRound += take;
      }
    } else {
      for (const order of eligible) {
        const share = Math.floor((pool * order.totalMinor) / weight);
        const take = Math.min(share, room.get(order.id) ?? 0, pool - placedThisRound);
        if (take <= 0) continue;
        placed.set(order.id, (placed.get(order.id) ?? 0) + take);
        room.set(order.id, (room.get(order.id) ?? 0) - take);
        placedThisRound += take;
      }

      // The remainder, in whole minor units, on the last order by creation that
      // still has room, then the one before it, until it is all placed.
      let rest = pool - placedThisRound;
      for (const order of [...eligible].reverse()) {
        if (rest <= 0) break;
        const take = Math.min(rest, room.get(order.id) ?? 0);
        if (take <= 0) continue;
        placed.set(order.id, (placed.get(order.id) ?? 0) + take);
        room.set(order.id, (room.get(order.id) ?? 0) - take);
        placedThisRound += take;
        rest -= take;
      }
    }

    if (placedThisRound <= 0) break;
    pool -= placedThisRound;
  }

  return { placed, leftover: pool };
};

/**
 * Build the plan for a charge's refunds.
 *
 * `orders` is every live order on the payment; `refunds` is the charge's full
 * refund list, each with its own amount and the order it names if it names one.
 * Orders are placed in creation order, and the plan is order-independent with
 * respect to the refund list, so a replayed or reordered event plans identically.
 */
export const planRefundAllocation = (
  orders: AllocatableOrder[],
  refunds: AllocatableRefund[]
): AllocationPlan => {
  const sorted = [...orders].sort(creationOrder);
  // Capacity is what this order was charged for - its goods plus the delivery the buyer paid on
  // it - never its remaining headroom: the plan is absolute and is computed from the refund list
  // alone, so a replayed event plans the same targets. What is already recorded only decides
  // whether a target is an increase (see `targetMinor`), never how much the refund list can place.
  const room = new Map<string, number>();
  for (const order of sorted) {
    room.set(order.id, chargedMinor(order));
  }

  // Named refunds are absolute: the refund says which order it belongs to, so the
  // plan's figure for that order is the money it names.
  const namedPlaced = new Map<string, number>();
  const refundIds = new Map<string, string[]>();
  const add = (orderId: string, amount: number, refundId: string) => {
    if (amount <= 0) return;
    namedPlaced.set(orderId, (namedPlaced.get(orderId) ?? 0) + amount);
    room.set(orderId, (room.get(orderId) ?? 0) - amount);
    const ids = refundIds.get(orderId) ?? [];
    if (!ids.includes(refundId)) ids.push(refundId);
    refundIds.set(orderId, ids);
  };

  // Sorted by id and deduplicated: the same refund twice, or a list that arrives
  // in a different order, must plan to the same numbers. When capacity forces a
  // refund to be truncated, which one is truncated must not depend on delivery.
  const byId = new Map<string, AllocatableRefund>();
  for (const refund of refunds) {
    const amount = wholeMinor(refund.amountMinor);
    if (amount <= 0) continue;
    const id = String(refund.id ?? "");
    if (!id || byId.has(id)) continue;
    byId.set(id, { ...refund, id, amountMinor: amount });
  }
  const ordered = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const refundedMinor = ordered.reduce((sum, refund) => sum + refund.amountMinor, 0);
  const known = new Set(sorted.map((order) => order.id));
  let pool = 0;
  const poolFrom: string[] = [];

  // Named refunds first: the money already says which order it belongs to.
  for (const refund of ordered) {
    const amount = refund.amountMinor;
    const named = refund.orderId && known.has(refund.orderId) ? refund.orderId : null;
    if (!named) {
      pool += amount;
      poolFrom.push(refund.id);
      continue;
    }
    const fits = Math.min(amount, room.get(named) ?? 0);
    add(named, fits, refund.id);
    if (amount > fits) {
      pool += amount - fits;
      poolFrom.push(refund.id);
    }
  }

  // What the orders already record between them. The pool may only place what the
  // charge says moved and the record does not already hold: placing it against the
  // record and then planning it as if it were absolute ratchets the record past
  // the charge, one event at a time.
  const recordedTotal = sorted.reduce((sum, order) => sum + wholeMinor(order.refundedMinor), 0);
  const placeablePool = Math.min(pool, Math.max(0, refundedMinor - recordedTotal));

  // Then everything that named no order, or named one with no room left. The room
  // is what the order has left below its own total once the record and its named
  // refunds are counted, because pool money is planned on top of both.
  const poolRoom = new Map<string, number>();
  for (const order of sorted) {
    const total = chargedMinor(order);
    const base = Math.max(wholeMinor(order.refundedMinor), namedPlaced.get(order.id) ?? 0);
    poolRoom.set(order.id, Math.max(0, total - base));
  }
  const { placed, leftover } = splitProportionally(placeablePool, sorted, poolRoom);
  for (const [orderId, amount] of placed) {
    if (amount <= 0) continue;
    const ids = refundIds.get(orderId) ?? [];
    for (const refundId of poolFrom) if (!ids.includes(refundId)) ids.push(refundId);
    refundIds.set(orderId, ids);
  }

  const allocations: OrderAllocation[] = sorted.map((order) => {
    const alreadyMinor = wholeMinor(order.refundedMinor);
    const namedMinor = namedPlaced.get(order.id) ?? 0;
    const poolMinor = placed.get(order.id) ?? 0;
    // Named money is absolute: the refund says which order it belongs to. Pool
    // money goes on top of what the order already holds, because that is the room
    // it was placed against.
    const plannedMinor = Math.max(alreadyMinor, namedMinor) + poolMinor;
    // What the refund list may place on this order is what the buyer was charged for it - its goods
    // plus the delivery - because the money has to land somewhere or the payment reads as
    // unattributed. What is WRITTEN to the order's own committed column stops at the goods total,
    // because the delivery was never the shop's money: every seller-side reader prices from that
    // column (`netRevenueOf`, `sellerEarningMinorOf`, `reversalEntryFor`), so recording the delivery
    // there would debit a seller's wallet for postage the platform pays. The two figures are
    // different facts and this is the one place they are told apart.
    //
    // The higher of the record and the write stands: a decision that recorded a refund Stripe still
    // reports as pending can leave the order ahead of this list, and writing the plan over it would
    // lower the cap and make the difference payable again.
    const goodsMinor = Math.max(0, wholeMinor(order.totalMinor));
    const targetMinor = Math.max(alreadyMinor, Math.min(plannedMinor, goodsMinor));
    return {
      orderId: order.id,
      alreadyMinor,
      plannedMinor,
      addedMinor: Math.max(0, targetMinor - alreadyMinor),
      targetMinor,
      refundIds: refundIds.get(order.id) ?? [],
    };
  });

  const allocatedMinor = sorted.reduce(
    (sum, order) => sum + (namedPlaced.get(order.id) ?? 0) + (placed.get(order.id) ?? 0),
    0
  );

  // Pool money the plan did not place is either already recorded, which is a
  // replay and needs nothing, or money nobody can act on. The record covers it
  // only up to what the charge says moved: when the orders already record more
  // than that, the excess explains nothing and the pool is left reported.
  const poolNotPlaced = pool - placeablePool;
  const namedTotal = sorted.reduce((sum, order) => sum + (namedPlaced.get(order.id) ?? 0), 0);
  // Only money that actually moved covers the pool. A reservation is a decision's plan
  // to pay, not proof that it paid: an order carrying 300.00 reserved and nothing
  // settled does not explain an unattributed 300.00, it only happens to add up to it.
  // Counting the reservation here reported the pool as covered and placed nothing, so
  // the payment looked accounted for while the money was on nobody's marker and a case
  // on that order could still be paid by hand over the provider's refund.
  const settledTotal = sorted.reduce((sum, order) => sum + wholeMinor(order.settledMinor), 0);
  const coveredByRecord =
    recordedTotal > refundedMinor
      ? 0
      : Math.min(poolNotPlaced, Math.max(0, settledTotal - namedTotal));
  const unallocatedMinor = Math.max(0, leftover + poolNotPlaced - coveredByRecord);

  return {
    allocations,
    allocatedMinor,
    unallocatedMinor,
    refundedMinor,
  };
};
