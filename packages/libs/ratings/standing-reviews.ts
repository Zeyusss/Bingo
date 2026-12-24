import { unset } from "../mongo/unset";
import { PUBLIC_REVIEW_WHERE } from "../reviews/moderation";
import type { PrismaClient } from "@prisma/client";
import { stringKeyedOrderIdsFor, withBothTypeScope } from "../../utils/shop-scoped-orders";

// A review only counts while the order behind it still stands.
//
// The policy: a buyer may review what they have actually taken delivery of, and
// a review written on an order that was later cancelled, refunded or disputed
// stops counting towards the rating. Before this, any "Paid" order was enough,
// so a buyer could rate a product the day they paid, and a refunded order kept
// its stars forever.

// The order states a review may be written on and keep counting under.
//
// deliveryDisputedAt and refundStatus are optional. Checkout now writes both as
// null, but orders created before that have them absent. On Mongo, Prisma does
// not match `null` or `notIn` against an absent field, so both forms have to be
// accepted: null (new orders) and absent (older ones). A plain
// `deliveryDisputedAt: null` or `refundStatus: { notIn }` alone would skip every
// older order and nobody could review it.
export const STANDING_ORDER_WHERE = {
  status: "Paid",
  deliveryStatus: "Delivered",
  isDeleted: false,
  AND: [
    unset("deliveryDisputedAt"),
    {
      OR: [
        { refundStatus: { isSet: false } },
        { refundStatus: null },
        { refundStatus: { notIn: ["refunded", "disputed", "pending"] } },
      ],
    },
  ],
};

// The same rule as a plain predicate, for rows already in hand.
export const orderStands = (order: {
  status?: string | null;
  deliveryStatus?: string | null;
  refundStatus?: string | null;
  deliveryDisputedAt?: Date | null;
  isDeleted?: boolean | null;
}): boolean =>
  order.status === "Paid" &&
  order.deliveryStatus === "Delivered" &&
  order.isDeleted !== true &&
  !order.deliveryDisputedAt &&
  !["refunded", "disputed", "pending"].includes(String(order.refundStatus ?? ""));

const average = (ratings: number[]): number =>
  ratings.length > 0
    ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length
    : 0;

// The reviews on a product whose buyer still has a standing delivered order for
// it. Two queries, no per-review lookups: the reviews, then the standing orders
// of exactly those buyers.
export const standingProductReviews = async (
  prisma: PrismaClient,
  productsId: string,
): Promise<Array<{ userId: string; rating: number }>> => {
  const reviews = await prisma.productReviews.findMany({
    // An admin-hidden review never counts, whatever its order says.
    where: { productsId, ...PUBLIC_REVIEW_WHERE },
    select: { userId: true, rating: true },
  });
  if (reviews.length === 0) return [];

  const userIds = [...new Set(reviews.map((review: any) => review.userId))];
  // Both types the owner column holds: a review by a buyer whose order carries their id as a plain
  // string was dropped here, so the buyer saw their own review disappear from a product they had
  // taken delivery of.
  const userIdFilter = { in: userIds };
  const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userIdFilter);
  const orders = await prisma.orders.findMany({
    where: withBothTypeScope(
      { ...STANDING_ORDER_WHERE, items: { some: { productId: productsId } } },
      "userId",
      userIdFilter,
      stringKeyedIds,
    ),
    select: { userId: true },
  });
  const standing = new Set(orders.map((order: any) => order.userId));

  return reviews.filter((review: any) => standing.has(review.userId));
};

export const standingShopReviews = async (
  prisma: PrismaClient,
  shopsId: string,
): Promise<Array<{ userId: string; rating: number }>> => {
  const reviews = await prisma.shopReviws.findMany({
    where: { shopsId, ...PUBLIC_REVIEW_WHERE },
    select: { userId: true, rating: true },
  });
  if (reviews.length === 0) return [];

  const userIds = [...new Set(reviews.map((review: any) => review.userId))];
  // The same both-types arm, and the same reason. `shopId` beside it is the shop-side class, left
  // to the shop-scoped read rather than widened here.
  const userIdFilter = { in: userIds };
  const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userIdFilter);
  const orders = await prisma.orders.findMany({
    where: withBothTypeScope(
      { shopId: shopsId, ...STANDING_ORDER_WHERE },
      "userId",
      userIdFilter,
      stringKeyedIds,
    ),
    select: { userId: true },
  });
  const standing = new Set(orders.map((order: any) => order.userId));

  return reviews.filter((review: any) => standing.has(review.userId));
};

export const recalculateProductRating = async (
  prisma: PrismaClient,
  productsId: string,
): Promise<number> => {
  const counted = await standingProductReviews(prisma, productsId);
  const ratings = average(counted.map((review) => review.rating));

  await prisma.products.updateMany({
    where: { id: productsId },
    data: { ratings },
  });

  return ratings;
};

export const recalculateShopRating = async (
  prisma: PrismaClient,
  shopsId: string,
): Promise<number> => {
  const counted = await standingShopReviews(prisma, shopsId);
  const ratings = average(counted.map((review) => review.rating));

  await prisma.shops.updateMany({
    where: { id: shopsId },
    data: { ratings },
  });

  return ratings;
};

// An order stopped standing (cancelled, refunded, disputed) or started standing
// again (a won dispute): recompute the ratings its reviews feed.
export const refreshRatingsForOrder = async (
  prisma: PrismaClient,
  orderId: string,
): Promise<void> => {
  const order = await prisma.orders.findUnique({
    where: { id: orderId },
    select: {
      shopId: true,
      items: { select: { productId: true } },
    },
  });
  if (!order) return;

  const productIds = [
    ...new Set(
      (order.items ?? [])
        .map((item: any) => item.productId)
        .filter(Boolean) as string[],
    ),
  ];

  for (const productId of productIds) {
    await recalculateProductRating(prisma, productId);
  }
  if (order.shopId) {
    await recalculateShopRating(prisma, order.shopId);
  }
};
