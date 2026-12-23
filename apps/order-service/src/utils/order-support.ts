import prisma from "@packages/libs/prisma";
import { RETURN_WINDOW_MAX_DAYS, returnWindowDaysOf } from "@packages/utils/return-window";
import {
  isCancelledAfterPaymentReconciliation,
  isDisputeReconciliation,
  refundRecordedOnOrder,
  type ReconciliationStamp,
} from "@packages/utils/reconciliation-reason";
import { EMPTY_BUYER_SUPPORT, type BuyerCaseState, type BuyerOrderSupport } from "@packages/utils/order-support";
import type { DerivedOrderState } from "@packages/utils/order-state";
import { refundStatusOf } from "@packages/utils/refund-status";
import { isPartiallyRefunded, BUYER_REASON_SENTENCES, CASE_STATUSES, caseEligibility, caseWindowClosesAtForOrder, refundLimitAtForOrder, type CaseStatus } from "./case-rules";
import { orderIdEitherType, readOrderCases } from "./order-case-rows";
// Row 221. The delivered clock counts from the product's own return window, and the order
// does not carry it: it lives on the products the order's items point at, so the caller
// resolves it and the rule stays pure. On a multi-item order the widest window wins,
// because narrowing one line's right to dispute it because another line came with a
// shorter window is a refusal nobody asked for and the buyer cannot act on.
/**
 * The widest return window on the order, for the case deadline.
 *
 * An order can hold products with different windows, and the widest one wins. The case
 * deadline is the buyer's window to complain in, so narrowing it because a second line
 * came with a shorter window would take away a right nobody asked them to give up, and
 * they could not act on the refusal anyway. The narrow reading would also make the
 * deadline depend on which item happened to be in the cart. Settled as marketplace
 * practice for row 221, not left as a question.
 *
 * Every read that cannot answer returns the schema's ceiling, never the platform default.
 * An order whose lines did not come back, and an order whose product rows did not all come
 * back, are the same thing from here: a number the read failed to produce. Answering the
 * default for either would take days off a buyer whose window may be 30 - the narrowest
 * legal answer, picked by a fallback for a number it could not read, which is the wrong
 * direction for a right. An order with no lines at all is a data fault rather than a
 * buyer's state, so the ceiling costs nothing there and removes a silent path to a
 * shortened window.
 */
export const widestReturnWindowDays = (
  expected: number,
  products: ReadonlyArray<{ returnWindowDays: number | null }>,
): number =>
  expected === 0 || products.length < expected
    ? RETURN_WINDOW_MAX_DAYS
    : Math.max(...products.map((product) => returnWindowDaysOf(product)));

/** The same number, resolved from the order's own lines, for a caller that holds only an id. */
export const orderReturnWindowDays = async (orderId: string): Promise<number> => {
  const items = await prisma.order_items.findMany({
    where: { orderId },
    select: { productId: true },
  });
  const productIds = Array.from(new Set(items.map((item) => item.productId).filter(Boolean)));
  if (productIds.length === 0) return widestReturnWindowDays(0, []);
  const products = await prisma.products.findMany({
    where: { id: { in: productIds } },
    select: { returnWindowDays: true },
  });
  // Fewer rows than ids: at least one product did not come back, and the one that did not
  // may be the widest on the order.
  return widestReturnWindowDays(productIds.length, products);
};

export const helpRequestRefusal = (order: ReconciliationStamp & {
  status?: string | null;
  refundStatus?: string | null;
  needsReconciliationAt?: Date | null;
  /** Read with `refundStatus` by the shared partial predicate, so a part refund is not told
   * "already refunded" on this door either. */
  refundedMinor?: number | null;
  total?: number | null;
}): string | null => {
  if (order?.status === "Cancelled") {
    // A cancellation that took the buyer's money and has not given it back is the one cancelled
    // order a buyer may still message about: the stamp the paid-intent webhook arm writes is what
    // tells the two apart, and the case gate keeps the decision itself (case-rules.ts) because
    // the reconciliation queue already owns that money. Everything else keeps the old sentence,
    // which is true of it.
    // A refund whose money went back (or is on its way, or is the bank's) took the money back: the
    // message door is not this buyer's problem any more, and the cancellation sentence is true of
    // them again. A refund state where a person still has to send it is not that - the money is
    // here, and this door stays open.
    // The predicate is the shared one, so this gate and the case gate cannot drift apart.
    if (isCancelledAfterPaymentReconciliation(order) && !refundRecordedOnOrder(order)) return null;
    return "This order was cancelled, so there is nothing to claim for.";
  }
  // Both sentences come from case-rules, which is where the reason that produces
  // them lives: this handler used to carry its own copy of "already refunded", so a
  // disputed order was told the same thing here as on the case-open path and neither
  // place could be fixed on its own (row 1104).
  if (order?.refundStatus === "disputed") return BUYER_REASON_SENTENCES.order_disputed;
  // A chargeback on an order that kept its own refund state carries the stamp instead
  // (row 1104), and it is the same event for the buyer.
  if (order?.needsReconciliationAt && isDisputeReconciliation(order)) {
    return BUYER_REASON_SENTENCES.order_disputed;
  }
  // The hand payout that is owed has its own sentence here too, from the one place
  // the words live: this path asks the same question as the case-open gate, and a
  // buyer who reached the ask instead of the open was being told their money had
  // come back (row 1460).
  // The same two states the case-open gate names, from the same place: `manual` is the
  // other half of the class order-status.ts calls refunds "the provider would not send",
  // and `pending` is the one the job is retrying. Both used to answer "already refunded".
  if (order?.refundStatus === "manual_pending" || order?.refundStatus === "manual") {
    return BUYER_REASON_SENTENCES.order_refund_owed;
  }
  if (order?.refundStatus === "pending") return BUYER_REASON_SENTENCES.order_refund_in_flight;
  // The same question the case-open gate asks, from the same predicate: a part refund gets the
  // sentence that says part, not the whole-order one.
  if (order?.refundStatus) {
    if (isPartiallyRefunded(order)) return BUYER_REASON_SENTENCES.order_partially_refunded;
    return BUYER_REASON_SENTENCES.order_refunded;
  }
  return null;
};

type SupportOrder = Parameters<typeof helpRequestRefusal>[0] & {
  id: string;
  deliveryStatus?: string | null;
  estimatedDeliveryAt?: Date | null;
  deliveredAt?: Date | null;
  createdAt?: Date | null;
  deliveryDisputedAt?: Date | null;
  fundsFrozenAt?: Date | null;
  paymentMethod?: string | null;
};

// A case row stores the order's id in one of two forms, and the buyer's page must not be
// able to tell: `order_cases.orderId` is an ObjectId on every row Prisma writes, and a plain
// string on rows inserted outside it. A typed `findFirst({ where: { orderId } })` is coerced
// to the ObjectId form by the schema's `@db.ObjectId`, so a string row is invisible to it -
// and an invisible case is the page offering "Report a problem" on an order that already has
// one open. That is what six string rows did on five real buyer orders (ORD-1113, ORD-1115,
// ORD-1116, ORD-1117, ORD-1118): every one of them answered `action: "report"`.
//
// So the match names both forms in one `$in` rather than converting the column. The `$in`
// holds two values and Mongo answers it from the `orderId` index the schema declares, one
// index lookup per value - the same index the typed query used. A `$toObjectId`/`$toString`
// conversion is the version that cannot use it, and on a buyer's page that is a scan.
//
// Read through `aggregateRaw` and not `$runCommandRaw` for the reason product-line-totals
// records: the raw command answers with a cursor, and a cursor id has to come back through
// the engine's encoder on a pooled connection. `aggregateRaw` drains its own.
// What the buyer is offered for each status the case model can hold, and the catch-all for
// a row whose status the model does not name. The map is exhaustive on purpose: adding a
// status to CASE_STATUSES fails to compile until someone decides what the buyer sees for
// it, so this cannot drift behind the model the way a hand-kept list does.
const BUYER_ACTION_FOR_STATUS: Record<CaseStatus, "view_case" | "none"> = {
  open: "view_case",
  awaiting_seller: "view_case",
  // The screen can only resolve a case through the order's help request, so these two are
  // "none" here and the `ask?.caseOpenedAt` arm decides - unchanged by this cut.
  decided: "none",
  closed: "none",
};
const isCaseStatus = (status: string): status is CaseStatus =>
  (CASE_STATUSES as readonly string[]).includes(status);
type RawCaseRow = { status?: unknown; openedAt?: { $date?: unknown } | unknown; refundStatus?: unknown };

// The newest case row for an order, matched against BOTH types the column can hold.
//
// `order_cases.orderId` is declared `@db.ObjectId`, so Prisma casts a filter value to an
// ObjectId and a row that holds a plain string can never match it - and the schema has
// declared it that way since the model landed, so those rows were written outside the app
// (scripts/check-objectid-columns.mjs exists to find them, and it is a pre-deploy step a
// deploy can skip). There are six on the live database, and they are six of the buyer's own
// live orders. `$in: [{ $oid }, string]` is what reads them: a typed filter here is a filter
// that answers "no case" about a case that exists.
const caseRowsFor = async (orderId: string, project: Record<string, unknown>): Promise<unknown> => {
  const client = prisma as unknown as {
    order_cases: { aggregateRaw: (args: { pipeline: unknown[] }) => Promise<unknown> };
  };
  return client.order_cases.aggregateRaw({
    pipeline: [
      // Any row, whatever its status. "Does a case exist" is not a question about status:
      // a row in a state this build cannot name is still a case the buyer must not be
      // invited to open again, and filtering here is what made two live `awaiting_admin`
      // rows invisible and put "Report a problem" back on both orders. The status decides
      // only what the buyer is shown, further down.
      { $match: { orderId: orderIdEitherType(orderId) } },
      { $sort: { _id: -1 } },
      { $limit: 1 },
      { $project: project },
    ],
  });
};

/** The newest case's id for an order, whichever type the column holds, or null. */
export const findOrderCaseId = async (orderId: string): Promise<string | null> => {
  const answer = await caseRowsFor(orderId, { _id: 1 });
  if (answer === null || answer === undefined) return null;
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for order ${orderId}: the database reply was not a list of rows`);
  }
  const row = answer[0] as { _id?: { $oid?: unknown } | unknown } | undefined;
  if (!row) return null;
  const raw = row._id && typeof row._id === "object" ? (row._id as { $oid?: unknown }).$oid : row._id;
  return raw === undefined || raw === null ? null : String(raw);
};

// Every case id on an order, matched against both types the column holds, newest first.
//
// The gates that decide whether a buyer may open a case read `order_cases` by a typed
// `orderId`, so a row holding a plain string is invisible to them and a buyer with a live
// case can open a second one - the partial unique index treats a string key and an ObjectId
// key as different entries, so the index does not stop it either. This answers the ids; the
// caller reads the rows it needs by `id`, which is an ObjectId in every row.
export const findOrderCaseIds = async (orderId: string): Promise<string[]> => {
  const client = prisma as unknown as {
    order_cases: { aggregateRaw: (args: { pipeline: unknown[] }) => Promise<unknown> };
  };
  const answer = await client.order_cases.aggregateRaw({
    pipeline: [
      { $match: { orderId: orderIdEitherType(orderId) } },
      { $sort: { _id: -1 } },
      { $project: { _id: 1 } },
    ],
  });
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for order ${orderId}: the database reply was not a list of rows`);
  }
  return answer
    .map((row: any) => {
      const raw = row?._id && typeof row._id === "object" ? row._id.$oid : row?._id;
      return raw === undefined || raw === null ? null : String(raw);
    })
    .filter((id): id is string => id !== null);
};

// The cases on an order whose status is one of these, whichever type the row's own `_id` holds.
//
// The gates that decide whether a buyer may open a case filter `order_cases` by a typed
// `orderId`, so a row holding a plain string is invisible to them and a buyer with a live case
// can open a second one - the partial unique index treats a string key and an ObjectId key as
// different entries, so it does not stop that either. This is the fallback those gates take
// when the typed read answers nothing.
//
// It used to answer the ids with one both-types read and then read the rows back by
// `id: { in: ids }`, on the strength of a comment saying `id` is an ObjectId in every row. That
// stopped being true when `order_cases._id` came under `check-objectid-columns`: a row whose own
// `_id` is a string is found by the id read and then dropped by the typed one, so a case that
// exists reads as absent - found by the scan, lost by the read. One read now, through the
// shared both-types accessor, and the status is a filter over the rows it returns.
//
// A row whose `_id` is a string is a row, not a refusal: the callers cannot tell which read
// answered, `getHelpRequest` sends the case straight to the client and the case page draws that
// object as the card. Refusing it would hide a live case behind a 500 instead of showing it.
//
// It reads through the module's client, not a transaction client, so it must not be called
// from inside a transaction: a caller that decided on a snapshot and then read outside it is
// a mistake no test here would catch. Every call site today is outside one.
export type OrderCaseRow = NonNullable<Awaited<ReturnType<typeof prisma.order_cases.findFirst>>>;

export const findOrderCasesWithStatus = async (
  orderId: string,
  statuses: readonly string[],
): Promise<OrderCaseRow[]> => {
  // No `$project`: the rows come back whole, exactly as the typed `findFirst` above them
  // answers, because a caller cannot tell which read answered and must not have to. A narrowed
  // row would draw a card with no reason, no log and no refund state.
  const rows = await readOrderCases(prisma, orderId);
  const wanted = new Set(statuses);
  return rows.filter((row) => wanted.has(String(row.status))) as OrderCaseRow[];
};

const readAnyOrderCase = async (
  orderId: string,
): Promise<{ status: string; openedAt: Date | null; refundStatus: string | null } | null> => {
  // The refund state is projected here rather than read by a second request. This pipeline already
  // runs on every buyer order detail, and the money block needs the case's state on the rows where
  // the order's own column and the case disagree; asking the case route for the same row would put a
  // whole case document behind a rate limiter on every refunded card order, for one field of it.
  const answer = await caseRowsFor(orderId, { status: 1, openedAt: 1, refundStatus: 1 });
  // No case at all is the ordinary answer for most orders, and the engine may render an
  // empty result as null rather than []. Any other non-list reply is a failed read, and
  // reading that as "no case" would put the report button back on a live case.
  if (answer === null || answer === undefined) return null;
  if (!Array.isArray(answer)) {
    throw new Error(`order cases for order ${orderId}: the database reply was not a list of rows`);
  }
  const row = answer[0] as RawCaseRow | undefined;
  if (!row) return null;
  const raw = row.openedAt && typeof row.openedAt === "object" ? (row.openedAt as { $date?: unknown }).$date : row.openedAt;
  const refundRaw = row.refundStatus;
  return {
    status: String(row.status ?? "open"),
    openedAt: raw ? new Date(String(raw)) : null,
    refundStatus: refundRaw === null || refundRaw === undefined || refundRaw === "" ? null : String(refundRaw),
  };
};

export async function readBuyerOrderSupport(
  order: SupportOrder,
  state: DerivedOrderState | null,
  returnWindowDays: number,
  refundRefusedByCase: boolean,
): Promise<BuyerOrderSupport> {
  const [ask, caseRow] = await Promise.all([
    prisma.help_requests.findFirst({
      where: { orderId: order.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { createdAt: true, type: true, caseOpenedAt: true, sellerNotifiedAt: true, caseUnlockedAt: true },
    }),
    // Any case, in any state: the window is spent from the moment one exists, and the
    // buyer's case screen is the surface that speaks from there. The status is read
    // because the link is only offered when that screen can actually resolve the case:
    // it reads the order's request for the caseOpenedAt marker or its openCase, so a
    // case row with neither is a link to a page with nothing on it.
    readAnyOrderCase(order.id),
  ]);
  // A named status is offered what the map says. A status the model does not name is
  // treated as live, because the one thing the payload must never do is invite a second
  // case over a row that exists.
  const caseStatus = caseRow?.status ?? null;
  const named = caseStatus !== null && isCaseStatus(caseStatus);
  const caseRunning =
    caseStatus === null
      ? false
      : named
        ? BUYER_ACTION_FOR_STATUS[caseStatus as CaseStatus] === "view_case"
        : true;
  const buyerCaseState: BuyerCaseState | null =
    caseStatus === null ? null : named ? (caseStatus as CaseStatus) : "in_review";
  const caseShown = Boolean(caseRunning || ask?.caseOpenedAt);
  const windowSpent = Boolean(caseRow || ask?.caseOpenedAt);
  const step = state?.deliveryStatus ?? order.deliveryStatus;
  // The same questions the page asked before this cut, answered once on the server so a
  // failed read cannot answer them differently: the parcel is with the carrier or in the
  // buyer's hands, nothing is already open or reported, and the write's own refusal -
  // cancelled, refunded, owed, disputed - is the same sentence the POST would return.
  // The window, asked of the same two functions the case-open route refuses on. Without this the
  // page drew a live "There's a problem" beside "The last day to open one was 12 Nov 2026", and the
  // POST it offered could only be refused: the control and the route disagreed about whether the
  // buyer could still ask. A window the rule cannot count is not a closed one - the 180-day limit
  // is what refuses there, and it is checked here too.
  const reportWindowClosesAt = caseWindowClosesAtForOrder(order, returnWindowDays);
  const reportLimitAt = refundLimitAtForOrder(order);
  const reportWindowOpen =
    (reportWindowClosesAt === null || reportWindowClosesAt.getTime() >= Date.now()) &&
    (reportLimitAt === null || reportLimitAt.getTime() >= Date.now());
  const mayReport =
    reportWindowOpen &&
    (step === "Shipped" || step === "Out for Delivery" || step === "Delivered") &&
    !state?.problemOpen &&
    !order.deliveryDisputedAt &&
    !helpRequestRefusal(order) &&
    !refundStatusOf({ ...order, state, caseDecision: refundRefusedByCase ? { outcome: "no_refund" } : null });
  const action = caseShown ? "view_case" : ask ? "view_request" : caseRow ? "none" : mayReport ? "report" : "none";
  // The case screen speaks from a case, so this payload carries no window dates beside it:
  // one surface answers what happens next. What it does carry is the state the case is in
  // and the day the buyer reported it, because the link alone told them nothing.
  if (action === "view_case") {
    return {
      action,
      ...EMPTY_BUYER_SUPPORT,
      caseState: buyerCaseState ?? "open",
      // The case's own refund state, from the same row `caseState` comes from - one pipeline, one
      // `_id: -1` limit 1, so the two fields can never describe two different cases. It is the same
      // fact the case screen the link opens shows the buyer, and the order page needs it because the
      // order's own column is closed out as `refunded` when a case takes the money over.
      caseRefundStatus: caseRow?.refundStatus ?? null,
      reportedAt: (ask?.createdAt ?? caseRow?.openedAt ?? null)?.toISOString() ?? null,
    };
  }
  // Read from the rule the case route refuses on, not summed here, so the two screens
  // cannot name different days. The unlock date is the stored one the request carries,
  // which the schema keeps stored so the buyer is shown the same moment every time; the
  // rule's own answer wins only when it has one, exactly as the help route reads it.
  const eligibility = ask ? caseEligibility({ order, helpRequest: ask, returnWindowDays, now: new Date() }) : null;
  // The refusal the case-open route would answer, in its own words. Read here rather than
  // re-derived on the page: the page's arm used to name one cause for six, and the sentence it
  // printed was true of exactly one of them. `null` when there is no refusal - an order the
  // window itself closes is the page's arm, because the deadline is the page's to compute.
  const refusal = helpRequestRefusal(order);
  return {
    action,
    caseState: null,
    reportedAt: null,
    reasonSentence: refusal,
    closesAt: windowSpent ? null : caseWindowClosesAtForOrder(order, returnWindowDays)?.toISOString() ?? null,
    refundLimitAt: windowSpent ? null : refundLimitAtForOrder(order)?.toISOString() ?? null,
    sellerNotifiedAt: windowSpent ? null : ask?.sellerNotifiedAt?.toISOString() ?? null,
    caseUnlockedAt: windowSpent
      ? null
      : (eligibility?.reason && eligibility.reason !== "locked"
          ? null
          : eligibility?.unlockAt ?? ask?.caseUnlockedAt ?? null)?.toISOString() ?? null,
  };
}
