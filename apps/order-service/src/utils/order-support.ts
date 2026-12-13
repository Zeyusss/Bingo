import prisma from "@packages/libs/prisma";
import { RETURN_WINDOW_MAX_DAYS, returnWindowDaysOf } from "@packages/utils/return-window";
import { isDisputeReconciliation, type ReconciliationStamp } from "@packages/utils/reconciliation-reason";
import { EMPTY_BUYER_SUPPORT, type BuyerCaseState, type BuyerOrderSupport } from "@packages/utils/order-support";
import type { DerivedOrderState } from "@packages/utils/order-state";
import { refundStatusOf } from "@packages/utils/refund-status";
import { BUYER_REASON_SENTENCES, caseEligibility, caseWindowClosesAtForOrder, refundLimitAtForOrder } from "./case-rules";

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
}): string | null => {
  if (order?.status === "Cancelled") return "This order was cancelled, so there is nothing to claim for.";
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
  if (order?.refundStatus === "manual_pending") return BUYER_REASON_SENTENCES.order_refund_owed;
  if (order?.refundStatus) return BUYER_REASON_SENTENCES.order_refunded;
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
    prisma.order_cases.findFirst({
      where: { orderId: order.id, status: { in: ["open", "awaiting_seller", "decided", "closed"] } },
      orderBy: { id: "desc" },
      select: { id: true, status: true, openedAt: true },
    }),
  ]);
  const caseRunning = caseRow?.status === "open" || caseRow?.status === "awaiting_seller";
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
      caseState: (caseRow?.status ?? "open") as BuyerCaseState,
      reportedAt: (ask?.createdAt ?? caseRow?.openedAt ?? null)?.toISOString() ?? null,
    };
  }
  // Read from the rule the case route refuses on, not summed here, so the two screens
  // cannot name different days. The unlock date is the stored one the request carries,
  // which the schema keeps stored so the buyer is shown the same moment every time; the
  // rule's own answer wins only when it has one, exactly as the help route reads it.
  const eligibility = ask ? caseEligibility({ order, helpRequest: ask, returnWindowDays, now: new Date() }) : null;
  return {
    action,
    caseState: null,
    reportedAt: null,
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
