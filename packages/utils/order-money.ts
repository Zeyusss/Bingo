// What one order is worth to the shop and to the platform, in EGP.
//
// Two screens used to answer this separately and disagree: the seller's
// Payments page summed `total` and recomputed the fee from the shared rate,
// while the seller dashboard's "Total Revenue" card summed `netRevenueOf`. With
// no refunds the two agreed, which is why a fresh shop never noticed - the
// definition was only wrong once money went back, and then it was wrong in the
// direction that reads as more earnings (row 407).
//
// The money question has one answer, so it is asked here once:
//
//   net revenue  what the order kept, refunds subtracted - `netRevenueOf`, the
//                function the dashboards already use, including its rule that a
//                refund committed but not settled is a reservation and not money
//                returned.
//   fee          the platform's cut of what was kept. A cash order carries no
//                fee because nothing was taken online for it. On a refunded card
//                order this follows the money: `processRefund` sends
//                `refund_application_fee`, so the fee goes back proportionally
//                with the refund, and a fully refunded order leaves no fee.
//   earning      what is left for the shop.
//
// The fee is still the shared rate applied to the amount kept, not the recorded
// `orders.platformFeeMinor`. The two agree only while PLATFORM_FEE_RATE is 0.1
// and a card checkout carries one order; moving every screen onto the recorded
// column is its own change, and doing it here would mix it into a row about
// refunds.
import { netRevenueOf } from "./order-status";
import { platformFee } from "./platform-fee";
import { isCashOnDelivery } from "./payment-method";

export type OrderMoney = {
  /** What the order kept, in EGP. */
  netRevenue: number;
  /** The platform's cut of what was kept, in EGP. */
  platformFee: number;
  /** The shop's share of what was kept, in EGP. */
  sellerEarning: number;
};

export const orderMoneyOf = (order: {
  total?: number | null;
  paymentMethod?: string | null;
  refundedMinor?: number | null;
  refundStatus?: string | null;
  refundUnattributedAt?: Date | string | null;
}): OrderMoney => {
  const netRevenue = netRevenueOf(order);
  const fee = isCashOnDelivery(order.paymentMethod) ? 0 : platformFee(netRevenue);
  return {
    netRevenue,
    platformFee: fee,
    sellerEarning: netRevenue - fee,
  };
};
