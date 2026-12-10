// The repair pass for the seller ledger, and the schedule that runs it.
//
// Three states need it. A run that recorded a remittance and then failed to write the
// earning row leaves the seller owed money the wallet does not count; a card order that
// was delivered and never earned leaves the same hole with no remittance to point at; a
// run that flipped an order to refunded and then failed to write the reversal leaves the
// wallet counting money the buyer already has back. All three are derivable from the
// order record alone, which is what makes a sweep possible: the writer is idempotent by
// key, so writing a row a second time is a no-op rather than a double payment.
//
// Two bounds, and neither of them caps the cash arm. The card arm reads deliveries from
// the last CARD_EARNING_WINDOW_DAYS days and no older: a card order earns on the delivery
// transition, so a hole older than that is one the sweep can no longer tell apart from an
// order the platform never owed. Both earning arms skip an order whose updatedAt is newer
// than REPAIR_SETTLE_MS - one schedule interval - because an order that moved that
// recently may be sitting between its record write and its sync, and a sweep that arrives
// in that gap is racing the live writer rather than repairing after it. The cash arm's
// selection has no age bound at all: the remittance is the evidence that the money is the
// seller's and nothing else will ever write that row, so an old hole there is still a hole.
//
// Paging, not a fixed page. An earlier version ordered by cashRemittedAt and took the
// oldest N, so the same N were examined forever and a missing row on the 201st-oldest
// remitted order was never found. Paging on the id with a cursor examines every order each
// arm's selection names, eventually, and never re-examines a fixed N; the cursor moves
// forward within the run rather than restarting at the same place. A sweep that quietly
// skips rows is not a repair pass.
//
// What the pass cannot derive it reports and does not invent. An earning row for a
// cash order whose remittance is not recorded is the mirror state - money credited
// for cash the platform has no record of receiving - and the route cannot produce
// it, because the claim is written first. It is logged, not repaired: taking a
// seller's money back because a row looks odd is a decision for a person.
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import {
  SELLER_ENTRY,
  earningKeyOf,
  legacyChargebackKeyOf,
  sellerEarningMinorOf,
  type OrderForLedger,
} from "@packages/utils/seller-ledger";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { ORDER_LEDGER_SELECT, syncSellerLedgerForOrder } from "../utils/seller-ledger-write";
import {
  CARD_EARNING_WINDOW_DAYS,
  sellerLedgerCardEarningWhere,
  sellerLedgerCashEarningWhere,
  sellerLedgerChargebackDebitWhere,
  sellerLedgerReversalWhere,
  sellerLedgerUnknownDirectionWhere,
} from "../utils/seller-ledger-repair-filters";

const logger = createLogger("order-service");
const PAGE_SIZE = 200;

export type RepairResult = {
  /** Orders the pass read, across all three arms. */
  examined: number;
  /** Earning rows this pass created on either earning arm, counted from the keys the writer
   * reports it created in this call rather than by reading a total back, which another writer
   * can move between the two reads. */
  earningRowsWritten: number;
  /** Reversal rows this pass created, counted the same way. */
  reversalRowsWritten: number;
  /** Chargeback credits this pass re-derived, counted from the keys this call created. */
  chargebackCreditsWritten: number;
  /** Chargeback debits keyed per order rather than per dispute: reported, never credited.
   * This is the size of the population the credit arm does not cover, because a key with no
   * dispute in it cannot tell an open chargeback from a won one. */
  legacyChargebackDebits: number;
  /** Earning rows on cash orders with no remittance recorded: reported, never rewritten. */
  unremittedEarnings: number;
  /** Ledger rows whose direction is neither value: reported, never rewritten. */
  unknownDirectionRows: number;
  /** Orders whose read or write threw. One bad order no longer stops the pass. */
  errors: number;
};

type LedgerTotals = { credited: number; reversed: number; hasEarning: boolean };

const totalsFor = async (orderId: string): Promise<LedgerTotals> => {
  const rows = await prisma.ledger_entries.findMany({
    where: { orderId },
    select: { entryType: true, direction: true, amountMinor: true },
  });
  let credited = 0;
  let reversed = 0;
  let hasEarning = false;
  for (const row of rows as any[]) {
    if (row.entryType === SELLER_ENTRY.earning) {
      hasEarning = true;
      if (row.direction === "credit") credited += Number(row.amountMinor ?? 0);
    }
    if (row.entryType === SELLER_ENTRY.reversal && row.direction === "debit") {
      reversed += Number(row.amountMinor ?? 0);
    }
  }
  return { credited, reversed, hasEarning };
};

/** Every order an arm's selection names, paged by id so nothing starves behind a fixed page. */
const eachOrder = async (
  where: Record<string, unknown>,
  visit: (order: { id: string }) => Promise<void>,
): Promise<number> => {
  let cursor: string | null = null;
  let seen = 0;
  for (;;) {
    const page = (await prisma.orders.findMany({
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      select: { id: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    })) as any[];
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    for (const order of page) {
      seen += 1;
      await visit(order);
    }
    if (page.length < PAGE_SIZE) break;
  }
  return seen;
};

const guarded = async (label: string, orderId: string, run: () => Promise<void>, counters: { errors: number }) => {
  try {
    await run();
  } catch (error: any) {
    counters.errors += 1;
    logger.error(`[seller-ledger] repair could not ${label} for order ${orderId}: ${error?.message}`);
  }
};

export const repairSellerLedger = async (): Promise<RepairResult> => {
  const result: RepairResult = {
    examined: 0,
    earningRowsWritten: 0,
    reversalRowsWritten: 0,
    chargebackCreditsWritten: 0,
    legacyChargebackDebits: 0,
    unremittedEarnings: 0,
    unknownDirectionRows: 0,
    errors: 0,
  };
  const counters = { errors: 0 };

  // 1. Remitted cash orders whose earning row is missing, of any age. The bounds this
  // arm does have - the settle skip - live in the filter module with the reason.
  result.examined += await eachOrder(
    sellerLedgerCashEarningWhere(),
    async (order) => {
      await guarded(
        "write the earning",
        order.id,
        async () => {
          const cash = (await prisma.orders.findUnique({
            where: { id: order.id },
            select: { paymentMethod: true },
          })) as any;
          // The repo's own helper, not a string: "COD", "Cash-on-Delivery" and
          // "cash_on_delivery" all earn through the writer, and an exact match left
          // them invisible to this pass.
          if (!cash || !isCashOnDelivery(cash.paymentMethod)) return;
          const before = await totalsFor(order.id);
          if (before.hasEarning) return;
          const sync = await syncSellerLedgerForOrder(order.id);
          // Counted from the keys this call created, not from the difference between two
          // reads. A concurrent writer's row moves that difference while this run wrote
          // nothing, so two sweeps racing each reported the other's repair; a writer that
          // answered and wrote nothing (an order that cannot earn yet) is not a repair
          // either, and the returned keys answer both.
          if (sync.written.includes(earningKeyOf(order.id))) result.earningRowsWritten += 1;
        },
        counters,
      );
    },
  );

  // 2. Delivered card orders whose earning row is missing. A card order earns on the
  // delivery transition, so a sync that threw there leaves nothing behind and no later
  // transition comes back for it - the same hole the cash arm repairs, with no remittance
  // to key on. `fundsHeldBy: "platform"` is the condition the writer itself uses: a
  // destination charge paid the seller directly and never had an earning to write. The
  // delivery window and the settle skip are in the filter module, which is where the two
  // bounds are stated and pinned.
  //
  // The selection excludes the refund reservation states the reversal arm excludes (see the
  // filter module): a reserved refund is neither a hold nor a debit, so the writer would
  // credit it, the seller could withdraw that share, and the reversal arm would then find
  // nothing owed. The writer is still called without `refundSettled` - that flag is for the
  // reversal arm, and this arm must never assert settlement.
  // The window is passed here rather than defaulted inside the filter: this is the one caller
  // that must stay narrow, so a later widening for a repair is a deliberate edit here.
  result.examined += await eachOrder(sellerLedgerCardEarningWhere(new Date(), CARD_EARNING_WINDOW_DAYS), async (order) => {
    await guarded(
      "write the card earning",
      order.id,
      async () => {
        const card = (await prisma.orders.findUnique({
          where: { id: order.id },
          select: { paymentMethod: true },
        })) as any;
        // The cash arm owns every cash order. This skip is redundant belt rather than a
        // live hazard: the writer refuses a cash order with no remittance (`earningEntryFor`),
        // so a COD order cannot be earned here even with the skip removed. It stays because
        // the arms should not overlap by construction, not because the writer needs it.
        if (!card || isCashOnDelivery(card.paymentMethod)) return;
        const before = await totalsFor(order.id);
        if (before.hasEarning) return;
        const sync = await syncSellerLedgerForOrder(order.id);
        if (sync.written.includes(earningKeyOf(order.id))) result.earningRowsWritten += 1;
      },
      counters,
    );
  });

  // 3. Orders that say refunded while the wallet still holds the earning. The test is
  // the movement, not the presence of any reversal: an order can have one reversal for
  // a first partial refund and still owe a second, and skipping on "a reversal exists"
  // hid exactly that.
  // The selection is per-refund, not per-status: a partial refund leaves the order's
  // status where it was, so selecting only refundStatus "refunded" never looked at
  // one. `refundedMinor` above the reversal total is the order record's own evidence
  // that money went back beyond what the wallet has debited.
  // The safety of this arm is the selection, not the writer. `refundedMinor` counts a
  // refund the moment the provider creates it, and it is ALSO the reservation a manual
  // refund writes before anybody is paid (recordRefundedMinor with moneyMoved: false).
  // Handing the writer `refundSettled: true` for one of those is the caller lying to a
  // correct gate: `settledViewOf` rewrites the status for any caller that passes the
  // flag, so the writer has nothing left to refuse with. A manual_pending order with a
  // 50000 reservation and a 45000 earning was debited 45000 that way, the buyer was
  // never paid, and nothing reverses it - the settle finds nothing left owed and a
  // reopen releases the reservation while the debit stays.
  //
  // So the selection excludes the reservation states, and it keeps an order whose
  // `refundStatus` was never written, which is the settled-partial-refund population
  // this arm exists for. It lives in seller-ledger-repair-filters.ts because the
  // absence has to go through unset() to match at all.
  result.examined += await eachOrder(sellerLedgerReversalWhere(), async (order) => {
    await guarded(
      "write the reversal",
      order.id,
      async () => {
        const full = (await prisma.orders.findUnique({
          where: { id: order.id },
          select: ORDER_LEDGER_SELECT,
        })) as any;
        if (!full) return;
        const totals = await totalsFor(order.id);
        if (!totals.hasEarning) return;
        const settledView = { ...full, refundStatus: "refunded" } as OrderForLedger;
        const stillOwed = sellerEarningMinorOf(settledView);
        if (stillOwed === null) return;
        // This comparison is the guard, and the unique index cannot be. The
        // refund-settled lane writes its row under `order:<id>:reversal:reconciled` and
        // this pass writes `order:<id>:reversal:<n>`, so the two writers never meet on
        // one key: the index stops one writer writing the same movement twice, not two
        // writers writing it once each. What stops the second debit is this line - the
        // ledger already holds the credit less the reversals, and the order says what
        // the seller may keep - together with the writer deriving the same difference
        // from the rows it reads. Deleting this line is how a double debit arrives.
        const owed = totals.credited - totals.reversed - stillOwed;
        if (owed <= 0) return;
        // The order record proves the money went back, so the writer is handed the
        // view its refund has earned: a partial refund never sets the order's status,
        // and without this the writer would refuse the row it exists to write.
        const sync = await syncSellerLedgerForOrder(order.id, { refundSettled: true });
        // Counted from the keys this call created. The reversal key carries a sequence
        // number, so the prefix is the movement rather than one exact key.
        if (sync.written.some((key) => key.startsWith(`order:${order.id}:reversal`))) {
          result.reversalRowsWritten += 1;
        }
      },
      counters,
    );
  });

  // 4. The mirror: an earning row on a cash order with no remittance recorded. Read
  // from the ledger side, because the set of cash orders that never earned is the
  // whole catalogue and the set of earning rows is not.
  let cursor: string | null = null;
  for (;;) {
    const page = (await prisma.ledger_entries.findMany({
      where: cursor ? { entryType: SELLER_ENTRY.earning, id: { gt: cursor } } : { entryType: SELLER_ENTRY.earning },
      select: { id: true, orderId: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    })) as any[];
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    for (const row of page) {
      await guarded(
        "read the remittance",
        row.orderId,
        async () => {
          const order = (await prisma.orders.findUnique({
            where: { id: row.orderId },
            select: { paymentMethod: true, cashRemittedAt: true },
          })) as any;
          if (!order || !isCashOnDelivery(order.paymentMethod)) return;
          if (order.cashRemittedAt) return;
          result.unremittedEarnings += 1;
          logger.error(
            `[seller-ledger] INCONSISTENT: order ${row.orderId} has an earning row but no cash remittance recorded. Not rewritten: this needs a person.`,
          );
        },
        counters,
      );
    }
    if (page.length < PAGE_SIZE) break;
  }

  // 5. Rows whose direction is neither "credit" nor "debit". The writer refuses to create
  // one now, so a row like this was written outside this service or before that check, and
  // it is a wrong number in whichever direction it misses: the balance reads anything that
  // is not "debit" as a credit the seller can withdraw, while the order totals read an exact
  // "debit" and count the row as no reversal at all. Reported, never rewritten - choosing
  // which of the two meanings a row has is a decision about money that a person makes.
  // The selection and its warning live in the filter module.
  cursor = null;
  for (;;) {
    const where = sellerLedgerUnknownDirectionWhere();
    const page = (await prisma.ledger_entries.findMany({
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      select: { id: true, orderId: true, direction: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    })) as any[];
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    for (const row of page) {
      result.unknownDirectionRows += 1;
      logger.error(
        `[seller-ledger] INCONSISTENT: row ${row.id} on order ${row.orderId} has direction ${JSON.stringify(row.direction)}, which is neither "credit" nor "debit". Not rewritten: this needs a person.`,
      );
    }
    if (page.length < PAGE_SIZE) break;
  }


  // 6. A chargeback credit that was never written, or was written and lost. The debit lands
  // when the bank opens the dispute and the credit when it is won - and nothing re-derives
  // that credit, which is what orders.ts says beside the write itself: the repair sweep's
  // arms are earnings and refund reversals, so a lost credit waits for the order's next
  // transition or for a person. This is the arm that stops waiting.
  //
  // The selection is the ledger, not the order table, for the reason arm 4 gives: the set of
  // orders a bank has charged back is not a population this pass can walk, and the set of
  // chargeback debits is small by nature. The debit row carries the dispute id in its
  // idempotency key, so the credit is derivable without reading the dispute collection.
  //
  // Only a key that names a dispute is repaired. A debit written before chargebacks carried
  // their dispute's identity is keyed per order (`order:<id>:chargeback`), and that key
  // cannot tell an open dispute from a won one: handing the writer one of those would cancel
  // a live chargeback on exactly the path the debit exists for. Those rows are counted and
  // reported instead, and the count is the size of the population this arm does not cover.
  cursor = null;
  for (;;) {
    const where = sellerLedgerChargebackDebitWhere();
    const page = (await prisma.ledger_entries.findMany({
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      select: { id: true, orderId: true, idempotencyKey: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    })) as any[];
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    for (const row of page) {
      await guarded(
        "write the chargeback credit",
        row.orderId,
        async () => {
          const key = String(row.idempotencyKey ?? "");
          const legacy = legacyChargebackKeyOf(row.orderId);
          if (key === legacy) {
            result.legacyChargebackDebits += 1;
            logger.warning(
              `[seller-ledger] order ${row.orderId} carries a chargeback debit keyed per order, which cannot say whether the dispute was won. Not credited: this needs a person or a dispute id.`,
            );
            return;
          }
          // A per-dispute debit: its credit key is the same key with the won suffix, and an
          // existing row under it means this arm has nothing to write. Read rather than
          // assumed, so a redelivery of the credit is not counted as a repair.
          const creditKey = `${key}:won`;
          const existing = await prisma.ledger_entries.findUnique({ where: { idempotencyKey: creditKey } });
          if (existing) return;
          const sync = await syncSellerLedgerForOrder(row.orderId);
          if (sync.written.includes(creditKey)) result.chargebackCreditsWritten += 1;
        },
        counters,
      );
    }
    if (page.length < PAGE_SIZE) break;
  }

  result.errors = counters.errors;
  if (
    result.earningRowsWritten ||
    result.reversalRowsWritten ||
    result.chargebackCreditsWritten ||
    result.legacyChargebackDebits ||
    result.unremittedEarnings ||
    result.unknownDirectionRows ||
    result.errors
  ) {
    logger.info(`[seller-ledger] repair pass: ${JSON.stringify(result)}`);
  }
  return result;
};
