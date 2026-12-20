// What a seller is told when a lost chargeback closes their order without a refund.
//
// The sentence is the one case-decision already writes on its manual_settled arm, lifted
// so the two paths say one thing about one event rather than drifting into two
// descriptions of the same money. The reconciliation close told nobody at all: it wrote
// the loss, debited the seller's ledger and said nothing, so the shop found out by
// watching its balance fall.
//
// Best effort on purpose, the same as the decision's own notice: the close has already
// committed by the time this runs, and a shop that cannot be read or a notice that cannot
// be written must not turn a recorded loss into an error somebody retries - a retry would
// find the row closed and change nothing, so the seller would still never hear.
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { orderReferenceOf } from "@packages/utils/order-number";

const logger = createLogger("seller-chargeback-close-notice");

/**
 * The title the seller's dashboard shows. Not the decision's own title: that one says a
 * case decided the order, and this close happens on the reconciliation queue with no case
 * behind it. A title that named a case here would be the one false sentence in the notice.
 */
export const SELLER_CHARGEBACK_CLOSE_TITLE = "A chargeback closed your order";

/** The sentence, in one place, so the decision and this close cannot say it differently. */
export const sellerClosedWithoutRefundMessage = (
  orderId: string,
  orderNumber?: string | null,
): string =>
  `Order ${orderReferenceOf({ id: orderId, orderNumber })} was closed without a refund: the buyer's bank reversed the payment through a chargeback, so the money went back to the buyer and this sale is no longer counted as earnings.`;

/**
 * Tell the shop's seller that the chargeback closed the order. Returns whether a notice was
 * written; false is not an error, it is a shop with no seller or a notice that could not be
 * saved, both logged rather than thrown.
 */
export const tellSellerChargebackClosedOrder = async (order: {
  id: string;
  shopId?: string | null;
  orderNumber?: string | null;
}): Promise<boolean> => {
  if (!order.shopId) return false;
  try {
    const shop = await prisma.shops.findUnique({
      where: { id: String(order.shopId) },
      select: { sellerId: true },
    });
    if (!shop?.sellerId) {
      logger.warning(`Order ${order.id} was closed on a lost chargeback and its shop has no seller to tell.`);
      return false;
    }
    await prisma.notifications.create({
      data: {
        title: SELLER_CHARGEBACK_CLOSE_TITLE,
        message: sellerClosedWithoutRefundMessage(order.id, order.orderNumber),
        creatorId: String(shop.sellerId),
        receiverId: String(shop.sellerId),
        redirect_link: "/dashboard/orders",
      },
    });
    return true;
  } catch (error: any) {
    logger.warning(
      `Could not tell the seller of order ${order.id} that a chargeback closed it: ${error?.message || error}`,
    );
    return false;
  }
};
