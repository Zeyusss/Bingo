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
// A refusal that leaves money withheld is a row a person works, not a line that scrolls: the
// same queue the reinstatement arm records on (orders.ts:2209-2225).
import { recordReconciliation } from "../utils/reconciliation-queue";
import {
  SELLER_ENTRY,
  chargebackWonKeyOf,
  earningKeyOf,
  legacyChargebackKeyOf,
  legacyChargebackWonKeyOf,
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
  sellerLedgerStrandedCashWhere,
  sellerLedgerUnknownDirectionWhere,
} from "../utils/seller-ledger-repair-filters";

const logger = createLogger("order-service");
const PAGE_SIZE = 200;
/** How many stranded orders the run-detail line lists before it counts the rest. */
const STRANDED_DETAIL_CAP = 200;

export type RepairResult = {
  /** Orders the pass read, across all three arms. */
  examined: number;
  /** Earning rows counted when a sync returns their newly written earning key,
   * regardless of which arm called the sync. */
  earningRowsWritten: number;
  /** Reversal rows this pass created, counted the same way. */
  reversalRowsWritten: number;
  /** Chargeback credits this pass re-derived, counted from the keys this call created. */
  chargebackCreditsWritten: number;
  /** Chargeback debits keyed per order rather than per dispute that no won dispute claims:
   * counted and reported, never credited in that pass. A key with no dispute in it cannot
   * say whether the chargeback was won, so these are the rows still waiting on a dispute
   * row or on the bank's decision. */
  legacyChargebackDebits: number;
  /** Rows of the two money types the ledger-side arms select that carry no order: an explicit
   * null or no field at all, counted once per pass in rows. Neither an error nor a repair - the
   * arms filter them out so they cannot throw - and this count is the only report the pass makes
   * about them. It does not cover every money type: a `chargeback_won` credit with no order is
   * not a row any arm selects, so it is not in this number. */
  moneyRowsWithNoOrder: number;
  /** Earning rows on cash orders with no remittance recorded: reported, never rewritten. */
  unremittedEarnings: number;
  /** Ledger rows whose direction is neither value: reported, never rewritten. */
  unknownDirectionRows: number;
  /** Delivered cash orders past the confirm window whose cash was never recorded, and which
   * the receipt sweep's auto-confirm therefore holds as unpaid. Counted and warned, never
   * written: recording the cash is a person's act. */
  strandedCashOrders: number;
  /** Remitted cash orders the cash arm selected whose sync answered `no-earning-to-write`:
   * the courier's cash is recorded and the order has not reached Paid and Delivered, so the
   * writer refuses and nothing is written. Counted and warned, never rewritten.
   *
   * Before this counter existed the population was invisible in a particular way: the arm
   * selected it every run, `examined` counted it, and `examined` also counts the healthy skips -
   * an order that already has its earning, one that is not cash at all - so the rows were
   * counted as examined and never as themselves (row 2262). */
  cannotEarnCashOrders: number;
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

/**
 * Count the ledger rows this sync actually wrote, not a concurrent writer's rows.
 * The chargeback arm runs the same whole-order sync: it can fill an earning gap
 * before the earning arms' settle window, or reverse a settled refund on an order
 * the order-side reversal scan skipped. A later sync does not count those rows again.
 */
const countWhatTheSyncWrote = (result: RepairResult, orderId: string, written: string[]) => {
  if (written.includes(earningKeyOf(orderId))) result.earningRowsWritten += 1;
  if (written.some((key) => key.startsWith(`order:${orderId}:reversal`))) result.reversalRowsWritten += 1;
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
    strandedCashOrders: 0,
    cannotEarnCashOrders: 0,
    moneyRowsWithNoOrder: 0,
    errors: 0,
  };
  const counters = { errors: 0 };

  // The orders this arm selected whose writer refused because the order cannot earn yet. Named
  // rather than merely counted: the ids are what a person needs to find the order whose cash was
  // recorded and which never moved to Paid.
  const cannotEarn: string[] = [];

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
          // The sync answers the reason it wrote nothing, and the cash arm is the one caller that
          // can use it: the where selects a remitted order, so `no-earning-to-write` here means
          // the remittance is recorded and the order is not Paid and Delivered. The reason was
          // already being returned and thrown away - `countWhatTheSyncWrote` reads `written` only.
          if (sync.earningWhy === "no-earning-to-write") cannotEarn.push(String(order.id));
          // Counted from the keys this call created, not from the difference between two
          // reads. A concurrent writer's row moves that difference while this run wrote
          // nothing, so two sweeps racing each reported the other's repair; a writer that
          // answered and wrote nothing (an order that cannot earn yet) is not a repair
          // either, and the returned keys answer both.
          countWhatTheSyncWrote(result, order.id, sync.written);
        },
        counters,
      );
    },
  );

  result.cannotEarnCashOrders = cannotEarn.length;
  if (result.cannotEarnCashOrders > 0) {
    const shown = cannotEarn.slice(0, 10);
    logger.warning(
      `[seller-ledger] ${result.cannotEarnCashOrders} remitted cash order(s) have no earning row and cannot earn yet: the courier's cash is recorded and the order has not reached Paid and Delivered, so the writer refuses. Not written here - the order has to move before it can earn: ${shown.join(", ")}${cannotEarn.length > shown.length ? `, and ${cannotEarn.length - shown.length} more` : ""}.`,
    );
  }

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
        countWhatTheSyncWrote(result, order.id, sync.written);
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
        // Counted from the keys this call created, through the one helper every arm uses. The
        // reversal key carries a sequence number, so the helper matches the movement's prefix
        // rather than one exact key.
        countWhatTheSyncWrote(result, order.id, sync.written);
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
      // `orderId: { not: null }` is a filter on the selection, not a check inside the loop: a
      // row this arm cannot read must not consume a page, and the count below is what keeps it
      // visible. See sellerLedgerChargebackDebitWhere for the other arm.
      where: cursor
        ? { entryType: SELLER_ENTRY.earning, orderId: { not: null }, id: { gt: cursor } }
        : { entryType: SELLER_ENTRY.earning, orderId: { not: null } },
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
  // A debit keyed per order (`order:<id>:chargeback`) cannot say whether its dispute was won.
  // Those rows are not only old ones: the writer mints this key whenever an order carries a
  // chargeback marker and has no dispute row yet, which is any order a person records a loss on
  // before the provider reports the dispute. The dispute collection can say: every dispute on
  // the order carries `state`, and only a won one owes the seller anything. So those rows are
  // judged by their order's disputes.
  //
  // Two things keep that judgment from moving money it should not. Every dispute on the order
  // must be won: the debit is one chargeback's worth, and while any dispute on the order is
  // still open or was lost, the bank kept part of that money, so the legacy key cannot say the
  // whole debit came back - those rows are counted for a person rather than guessed at. When
  // every dispute is won the whole debit did come back, and withholding it would strand the
  // seller's money. And the writer sizes the credit against what the wallet already holds
  // back, so a credit a person wrote under their own key is money already returned and this
  // arm cannot credit the seller twice for one debit.
  //
  // Every legacy debit that ends a pass without a credit stays in the counted population,
  // whatever stopped it - no won dispute, no earning row for the writer to plan against, or
  // a write that failed. A row that stops being counted and stops being credited is a row
  // that has silently left the only report this pass makes about it.
  //
  // The read of the credit key below is a saving, not the guarantee: it spares the writer a
  // call and a plan for a credit the ledger already holds, while what makes a redelivery
  // write nothing is the key itself, refused by the unique index on `idempotencyKey`.
  cursor = null;
  for (;;) {
    const where = sellerLedgerChargebackDebitWhere();
    const page = (await prisma.ledger_entries.findMany({
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      select: { id: true, orderId: true, idempotencyKey: true, amountMinor: true },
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
            const debitMinor = Math.round(Number(row.amountMinor ?? 0));
            const disputes = (await prisma.chargeback_disputes.findMany({
              where: { orderId: row.orderId },
              select: { disputeId: true, state: true },
            })) as Array<{ disputeId: string; state: string }>;
            // A debit with no dispute row at all is the one shape the writer cannot help with: there
            // is no dispute id to derive a credit from, so nothing can be planned and the row needs a
            // dispute-id backfill or a person.
            const everyDisputeWon = disputes.length > 0 && disputes.every((dispute) => dispute.state === "won");
            if (disputes.length === 0) {
              result.legacyChargebackDebits += 1;
              logger.warning(
                `[seller-ledger] order ${row.orderId} carries a chargeback debit keyed per order and no dispute row, so nothing says whether it was won. Not credited: this needs a person.`,
              );
              // A log line scrolls, and this is the one row the pass refuses to credit while it
              // keeps counting it - so it is exactly the row somebody has to look at. The ruling
              // behind the refusal is right: a lost or open dispute means the bank kept part of
              // the money, and crediting here would cancel a live chargeback. What was wrong was
              // the premise that a warning was enough visibility for it.
              //
              // Keyed on the ORDER rather than on the run: the pass visits the same row on every
              // pass until a person clears it, so a key carrying the run would pile up one record
              // per sweep until nobody reads the queue. The queue refreshes a record it already
              // holds, so a redelivery updates the clock and the reason in place.
              // The reason answers the question the row raises for the person holding the order:
              // the debit is keyed per order, the order carries no dispute, so there is no id to
              // derive a credit from and nothing here can say whether the chargeback was won.
              const withheldReason =
                "no dispute row on the order, so nothing says whether the chargeback was won and no credit can be derived from it";
              try {
                await recordReconciliation({
                  eventId: `seller-ledger-repair:legacy-chargeback:${row.orderId}`,
                  kind: "legacy-chargeback-debit-withheld",
                  reason: withheldReason,
                  amountMinor: debitMinor,
                  orderIds: [row.orderId],
                });
              } catch (recordError: any) {
                // Losing the record must not lose the pass: the warning above stays the only
                // trace of this row, so the failure to queue it is named rather than swallowed.
                logger.error(
                  `[seller-ledger] order ${row.orderId}: could not queue the withheld chargeback debit for a person (${recordError?.message}); the warning above is the only record of it.`,
                );
              }
              return;
            }
            // Not every dispute won: the debit legitimately stands, because a lost or open one
            // means the bank kept part of the money. The row is skipped before the sync rather than
            // handed to it. The sync is the whole order sync and not only the credit loop - on a row
            // like this it plans a sale_reversal it cannot write and records a reversal-unwritable
            // refusal, which is a person-facing alarm queued for a row whose whole premise is that
            // it needs nobody. Nothing is lost by skipping: this arm re-derives on every sweep, so
            // the row is picked up on the first pass after its dispute reads won.
            if (!everyDisputeWon) return;
            const legacyCreditKey = legacyChargebackWonKeyOf(row.orderId);
            const existingLegacyCredit = await prisma.ledger_entries.findUnique({
              where: { idempotencyKey: legacyCreditKey },
            });
            if (existingLegacyCredit) return;
            // The whole order sync rather than a chargeback-only write, and it has no settle
            // window here because that window belongs to the earning arms. That is deliberate: an
            // order that also needs its earning row would keep its legacy debit uncorrected if
            // this arm wrote only the credit. The money cannot double - a second earning under
            // the order's earning key is refused by the unique index, and the credit is sized
            // against what the wallet already holds back - and countWhatTheSyncWrote reports the
            // earning row when this sync is the one that wrote it, which is the count a pass used
            // to miss while it wrote the row.
            const legacySync = await syncSellerLedgerForOrder(row.orderId);
            countWhatTheSyncWrote(result, row.orderId, legacySync.written);
            if (legacySync.written.includes(legacyCreditKey)) {
              result.chargebackCreditsWritten += 1;
              return;
            }
            // This sync wrote no legacy chargeback credit. Either the wallet already holds this money back - a
            // credit under a key this branch cannot name, which the writer netted against -
            // or something stopped it. The first is a repair nobody needs; the second is a
            // row that must stay counted, because a legacy debit that ends a pass with
            // neither a credit nor a count has left the only report this pass makes about it.
            const credits = (await prisma.ledger_entries.findMany({
              where: {
                orderId: row.orderId,
                entryType: SELLER_ENTRY.chargebackReversal,
                direction: "credit",
              },
              select: { idempotencyKey: true, amountMinor: true },
            })) as Array<{ idempotencyKey: string; amountMinor: number }>;
            // A credit that belongs to a dispute's own debit is that dispute's, not money back
            // for this one: with several won disputes allowed, counting one of them here would
            // report the legacy debit as covered when nothing gave it back.
            const disputeCreditKeys = new Set(disputes.map((dispute) => chargebackWonKeyOf(row.orderId, dispute.disputeId)));
            const alreadyBack = credits
              .filter((credit) => !disputeCreditKeys.has(String(credit.idempotencyKey)))
              .reduce((sum, credit) => sum + Math.round(Number(credit.amountMinor) || 0), 0);
            if (alreadyBack >= debitMinor) return;
            // Only won-only rows reach here - the rest were skipped before the sync - so this is
            // the repair that was owed and did not happen, which is what the counter is for: the
            // only report this pass makes about it.
            result.legacyChargebackDebits += 1;
            logger.warning(
              `[seller-ledger] order ${row.orderId} carries a chargeback debit keyed per order and the credit is still not written after the sync: ${alreadyBack} of ${debitMinor} minor units are back. Not credited: this needs a person.`,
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
          countWhatTheSyncWrote(result, row.orderId, sync.written);
          if (sync.written.includes(creditKey)) result.chargebackCreditsWritten += 1;
        },
        counters,
      );
    }
    if (page.length < PAGE_SIZE) break;
  }

  // Rows with no order are neither an error nor a repair: the arms filter them out so they
  // cannot throw, and this one count keeps them visible. Counted per pass and in rows rather
  // than pages - a filter that dropped a whole page instead of the row would answer 0 here,
  // which is the failure the case beside this fix drives. It is its own field, not `errors`, so
  // a scheduled job's error count stays a statement about the job.
  //
  // Two shapes, and both have to be counted: an explicit null, and a row where the column is
  // absent. Measured on a replica set, `orderId: null` matches only the first and
  // `orderId: { isSet: false }` only the second, so the OR is the only clause that sees both.
  // The two ORs are ANDed rather than written as sibling keys: two OR keys in one object
  // silently lose one, which is the failure raiseRefundedMinorToTotal's comment in
  // order-refund-record.ts was written about.
  result.moneyRowsWithNoOrder = await prisma.ledger_entries.count({
    where: {
      AND: [
        { OR: [{ orderId: null }, { orderId: { isSet: false } }] },
        { OR: [{ entryType: SELLER_ENTRY.earning }, { entryType: SELLER_ENTRY.chargeback }] },
      ],
    },
  });
  if (result.moneyRowsWithNoOrder > 0) {
    logger.warning(
      `[seller-ledger] repair pass: ${result.moneyRowsWithNoOrder} rows of a money type carry no order: skipped, this needs a person.`,
    );
  }

  // 8. Orders the receipt sweep's auto-confirm now holds: delivered cash orders past the
  // confirm window whose cash was never recorded. No other arm here can see them - the cash
  // arm pages over earning rows and these orders have none, because the writer refuses to earn
  // without a remittance - so without this they would be invisible in exactly the way a hold
  // must not be. Counted and warned, never written: recording the cash is an admin act
  // (recordCashRemittance), and a pass that invented it would be claiming money arrived.
  // One line per run, not one per order. This pass runs every thirty minutes, so a line per
  // stranded order would be hundreds of lines an hour on a backlog and nobody would read any of
  // them - a warning nobody can read is the same as no warning. The count, the first ten ids with
  // their age, and the whole list on the run-detail line beside it.
  cursor = null;
  // Both ends of this are bounded. The warning shows ten; the detail line shows the first
  // STRANDED_DETAIL_CAP and counts the rest. The list is capped as it is collected rather than
  // sliced afterwards, so a backlog of a hundred thousand does not sit in memory to produce a
  // multi-megabyte log line nobody can read.
  const strandedShown: Array<{ id: string; days: number | null }> = [];
  for (;;) {
    const where = sellerLedgerStrandedCashWhere();
    const page = (await prisma.orders.findMany({
      where: cursor ? { ...where, id: { gt: cursor } } : where,
      select: { id: true, deliveredAt: true },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    })) as any[];
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    for (const order of page) {
      result.strandedCashOrders += 1;
      // The arm walks orders without going through eachOrder, so its rows have to be added to
      // the run record here: examined is the only figure the monitoring has for what this pass
      // costs, and an arm that walks a hundred thousand orders while reporting zero is invisible
      // in the one place a person looks.
      result.examined += 1;
      if (strandedShown.length < STRANDED_DETAIL_CAP) {
        const deliveredMs = new Date(order.deliveredAt).getTime();
        strandedShown.push({
          id: String(order.id),
          days: Number.isFinite(deliveredMs) ? Math.floor((Date.now() - deliveredMs) / (24 * 60 * 60 * 1000)) : null,
        });
      }
    }
    if (page.length < PAGE_SIZE) break;
  }
  if (result.strandedCashOrders > 0) {
    const shown = strandedShown.slice(0, 10);
    const listed = shown
      .map((order) => `${order.id} (${order.days === null ? "unknown age" : `${order.days}d`})`)
      .join(", ");
    logger.warning(
      `[seller-ledger] STRANDED: ${result.strandedCashOrders} delivered cash order(s) past the confirm window have no cash recorded, so the receipt auto-confirm is holding them as unpaid: ${listed}${result.strandedCashOrders > shown.length ? `, and ${result.strandedCashOrders - shown.length} more - the run-detail line lists up to ${STRANDED_DETAIL_CAP} ids and counts the rest` : ""}. Not written here: recording the cash is an admin act (/admin-cash-remitted), and the earning follows it.`,
    );
    if (result.strandedCashOrders > shown.length) {
      const rest = result.strandedCashOrders - strandedShown.length;
      logger.info(
        `[seller-ledger] repair pass stranded cash orders: ${strandedShown
          .map((order) => `${order.id}:${order.days === null ? "?" : order.days}d`)
          .join(",")}${rest > 0 ? `,... and ${rest} more not listed (detail capped at ${STRANDED_DETAIL_CAP})` : ""}`,
      );
    }
  }

  result.errors = counters.errors;
  if (
    result.earningRowsWritten ||
    result.reversalRowsWritten ||
    result.chargebackCreditsWritten ||
    result.legacyChargebackDebits ||
    result.unremittedEarnings ||
    result.unknownDirectionRows ||
    result.strandedCashOrders ||
    result.cannotEarnCashOrders ||
    result.errors
  ) {
    logger.info(`[seller-ledger] repair pass: ${JSON.stringify(result)}`);
  }
  return result;
};
