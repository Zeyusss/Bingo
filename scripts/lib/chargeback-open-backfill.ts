// The plan for recording a dispute's opening on the order log, and the only place that
// decides which rows need one.
//
// `chargeback_disputes` carries the dispute and the orders carry the stamp, while
// `order_events` is supposed to carry the opening. It does not for two populations: every
// dispute recorded before that arm had a writer (0025), and a write that landed the row
// without the event. Both are repaired the same way, because the key is the dispute and the
// log refuses a second write of one - so this is a script rather than a migration, and it
// covers the historical rows and the crash window in one move.
//
// The plan is separated from the IO so the decision can be read and driven without a
// database: the script loads, calls this, prints, and (only with --apply) writes.

export const OPEN_KIND = "chargeback_opened";

/** A `chargeback_disputes` row, only the columns this plan reads. */
export type DisputeRow = {
  orderId: string;
  disputeId: string;
  state: string | null;
  openedAt: Date | null;
  providerAmountMinor: number | null;
};

/** An `orders` row, only the columns that say whether it records a dispute. */
export type OrderRow = {
  id: string;
  refundStatus: string | null;
  chargebackLostAt: Date | null;
  deletedAt: Date | null;
};

/** One event to write: the key, the clock and the amount it carries. */
export type PlannedOpen = {
  orderId: string;
  disputeId: string;
  state: string | null;
  key: string;
  at: Date | null;
  amountMinor: number | null;
};

/** A dispute the plan leaves alone, with the reason kept beside it. */
export type SkippedRow = {
  orderId: string;
  disputeId: string;
  state: string | null;
};

export type ChargebackOpenPlan = {
  planned: PlannedOpen[];
  alreadyOpen: SkippedRow[];
  noOrder: SkippedRow[];
  deletedOrder: SkippedRow[];
  columnsSilent: SkippedRow[];
  byState: Record<string, number>;
};

// The key the webhook writes under: kind, order and the thing that caused it, joined by
// colons (orderEventKey, apps/order-service/src/utils/order-events.ts). Spelled out here
// rather than imported because the script that loads this is run by ts-node outside the app
// builds, and the spec asserts this spelling equals that function's output rather than
// trusting the copy.
export const openDiscriminator = (disputeId: string): string => `dispute:${disputeId}`;

export const openEventKey = (row: { orderId: string; disputeId: string }): string =>
  `${OPEN_KIND}:${row.orderId}:${openDiscriminator(row.disputeId)}`;

// What "the row carries the dispute" means, in the two places a dispute leaves a mark on an
// order. An order that records no dispute at all is not repaired here: writing an opening
// for it would put a fact on the log that the columns deny, and the disagreement worth a
// person's time is the other direction - a column that says disputed with nothing behind it.
export const carriesDisputeState = (order: OrderRow | null | undefined): boolean =>
  order?.refundStatus === "disputed" || order?.chargebackLostAt != null;

const byState = (rows: PlannedOpen[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const state = row.state == null || row.state === "" ? "(none)" : String(row.state);
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
};

export const planChargebackOpens = ({
  disputes = [],
  orders = new Map<string, OrderRow>(),
  existingKeys = new Set<string>(),
}: {
  disputes?: DisputeRow[];
  orders?: Map<string, OrderRow>;
  existingKeys?: Set<string>;
} = {}): ChargebackOpenPlan => {
  const planned: PlannedOpen[] = [];
  const alreadyOpen: SkippedRow[] = [];
  const noOrder: SkippedRow[] = [];
  const deletedOrder: SkippedRow[] = [];
  const columnsSilent: SkippedRow[] = [];

  for (const dispute of disputes) {
    const row: SkippedRow = {
      orderId: dispute.orderId,
      disputeId: dispute.disputeId,
      state: dispute.state ?? null,
    };
    const key = openEventKey(row);
    if (existingKeys.has(key)) {
      alreadyOpen.push(row);
      continue;
    }
    const order = orders.get(dispute.orderId);
    if (!order) {
      noOrder.push(row);
      continue;
    }
    // A soft-deleted order is left alone: the queue that shows these rows filters it out, so
    // an event written on one is a fact nothing reads. Reported rather than repaired.
    if (order.deletedAt != null) {
      deletedOrder.push(row);
      continue;
    }
    if (!carriesDisputeState(order)) {
      columnsSilent.push(row);
      continue;
    }
    planned.push({
      ...row,
      key,
      // The dispute's own clock, not the script's: the event says when the dispute opened,
      // and a log that dated a 2025 opening to tonight would sort it after every later fact
      // on the order.
      at: dispute.openedAt ?? null,
      // Null stays null. The schema says an absent amount "is not the same as zero", and the
      // event carries the provider's figure only when the provider gave one.
      amountMinor: dispute.providerAmountMinor ?? null,
    });
  }

  return {
    planned,
    alreadyOpen,
    noOrder,
    deletedOrder,
    columnsSilent,
    byState: byState(planned),
  };
};
