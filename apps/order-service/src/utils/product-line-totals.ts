import prisma from "@packages/libs/prisma";
import { netRevenueOf } from "@packages/utils/order-status";

// Row 296. The seller's abandonment card used to load every order for the shop
// with `include: { items: true }` and add up the line items in JS. Row 271 took
// the thirty-day cap off that read - the `isDeleted: false` filter had been
// applying one by accident, because the cleanup job deletes abandoned orders
// after thirty days - which left it pulling a shop's whole history, documents
// and all, on every dashboard visit.
//
// This is the same sum computed by the database: match the shop's orders, join
// their line items, group by product. No order document and no line item is
// loaded into this process.
//
// Why a raw aggregate rather than Prisma's `groupBy`: a product's money is
// `price * quantity` per line, and `_sum` takes one column, so `groupBy` can give
// the units but not the revenue. The alternative - a stored line total on
// order_items - would mean writing it on every path that creates an order and
// backfilling the history, so this reads what is there now.
//
// Why the pipeline starts at `orders` and not `order_items`: the shop and status
// filter lives on the order, so starting there uses the orders indexes and does
// one $lookup per matched order. Starting from `order_items` would run the lookup
// for every line item in the collection before it could filter anything.
//
// Why `aggregateRaw` and not `$runCommandRaw`: the raw command answers with the
// first batch and a cursor id, and draining that cursor means handing the id back
// to `getMore`. Two things make that unsafe here and neither is worth proving:
// the id is an int64 that Prisma's raw JSON most likely renders as
// {"$numberLong": "..."}, and it has to come back through Prisma's encoder as an
// int64 again; and a cursor belongs to the connection that opened it, while
// Prisma's engine pools connections, so the `getMore` can land on another one and
// Mongo answers "cursor id not found". Either failure hits exactly the shops whose
// grouped result exceeds one batch - the big ones - and it would 500 them.
// `aggregateRaw` runs the pipeline through the engine, which drains its own
// cursor, so there is no id to round-trip and no connection to pin.
//
// The result is per product, and the endpoint's response already carries a row
// per product, so materialising it is not a new memory cost: it is the payload
// the dashboard was always going to receive.

// The figure this returns is a LINE SUM and not the order's money. `order.total`
// is what the buyer was charged, rounded once for the whole order; this adds up
// `price * quantity` per line and the dashboard rounds each product on its own
// afterwards (analytics.ts). For a whole-cent price the two agree. For a price
// with more than two decimals - the item row stores the raw price, which is what
// row 501 is about - the card and the charge can differ by up to half a piaster
// per product row, in EITHER direction: lines that round up separately make the
// card read high (10.005 and 0.005), lines that round down separately make it
// read low (10.004 and 0.004). It is not a per-order figure either: the card
// aggregates a shop's whole history per product, and each product row carries
// its own rounding, so four 0.005 lines in four products give a card of 0.04
// against a charge of 0.02.
//
// Making the two agree is not a rounding tweak in here. A per-product figure can
// only sum to the order's total if the order's rounding is allocated across its
// lines, and that needs a rule for which line absorbs the piaster - a product
// decision, filed separately. 501 removes the residue at source, by making the
// stored price a cash amount. The order email and the notification print
// `items.price` on purpose, because the buyer should see the price they agreed
// to: they are the correct model here and this card is the one that drifted.

export type ProductLineTotals = { quantity: number; revenue: number };

// The group key is an ObjectId (order_items.productId is @db.ObjectId), which the
// raw JSON comes back as, {"$oid": "<hex>"}. A plain string is accepted too.
// Anything else is a row this code cannot identify, and it throws: skipping it
// would answer 200 with a total that silently leaves a product out, and a zero on
// a revenue dashboard is indistinguishable from a real zero. The cost of that
// choice is that the first deploy is the test for this shape.
const objectIdOf = (value: unknown): string => {
  if (typeof value === "string" && value.length > 0) return value;
  const oid = (value as { $oid?: unknown } | null)?.$oid;
  if (typeof oid === "string" && oid.length > 0) return oid;
  throw new Error(
    `product line totals: cannot identify a group key of shape ${JSON.stringify(value)}`,
  );
};

// The two figures are guarded as loudly as the key: `Number(undefined)` is NaN,
// and NaN serialises to null in the response, which a dashboard draws as a zero.
// Prisma's serialisation of an Int32 `$sum` has not been observed here, so an
// unexpected shape throws rather than reporting a number nobody can trust.
const figureOf = (value: unknown, field: string, shopId: string, status: string): number => {
  const figure = typeof value === "number" ? value : Number(value);
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    !Number.isFinite(figure)
  ) {
    throw new Error(
      `product line totals for shop ${shopId} (${status}): ${field} came back as ${JSON.stringify(value)}`,
    );
  }
  return figure;
};

export const fetchProductLineTotals = async (
  shopId: string,
  status: string,
  options: { includeDeleted: boolean },
): Promise<Map<string, ProductLineTotals>> => {
  const match: Record<string, unknown> = { shopId: { $oid: shopId }, status };
  if (!options.includeDeleted) match.isDeleted = false;

  const client = prisma as unknown as {
    orders: { aggregateRaw: (args: { pipeline: unknown[] }) => Promise<unknown> };
  };

  const answer = await client.orders.aggregateRaw({
    pipeline: [
      { $match: match },
      { $lookup: { from: "order_items", localField: "_id", foreignField: "orderId", as: "items" } },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          quantity: { $sum: "$items.quantity" },
          revenue: { $sum: { $multiply: ["$items.price", "$items.quantity"] } },
        },
      },
    ],
  });

  // A shop with no matching orders is a real, common answer - every new seller
  // starts here - and the engine may render an empty result as null rather than
  // []. That is empty, not broken: it is the one non-list value that is a fact
  // about the shop rather than about the reply.
  if (answer === null || answer === undefined) return new Map();

  // Any other non-list reply is a malformed answer or an error the engine did not
  // raise. Reading it as "no rows" would turn a failure into a 200 with zeros.
  if (!Array.isArray(answer)) {
    throw new Error(
      `product line totals for shop ${shopId} (${status}): the database reply was not a list of rows`,
    );
  }

  const totals = new Map<string, ProductLineTotals>();
  for (const row of answer as Array<Record<string, unknown>>) {
    const productId = objectIdOf(row?._id);
    const quantity = figureOf(row?.quantity, "quantity", shopId, status);
    const revenue = figureOf(row?.revenue, "revenue", shopId, status);
    const seen = totals.get(productId);
    // Add rather than replace, so a product arriving in more than one row is the
    // sum of them rather than the last one.
    if (seen) {
      seen.quantity += quantity;
      seen.revenue += revenue;
    } else {
      totals.set(productId, { quantity, revenue });
    }
  }

  return totals;
};

// Row 416. fetchProductLineTotals(shopId, "Paid") is gross: a refunded order keeps
// the status Paid, so its lines counted at full value on the card that tells a
// seller what they earned. A seller's earnings are what they keep, so this returns
// how much to take off each product.
//
// The rule, since a refund belongs to the order and not to a line: an order's
// refund is spread across its lines in proportion to each line's value. The
// order's kept share is netRevenueOf(order) / order.total (the one definition of
// "net" the money cards use), and each line keeps that share of price x quantity.
// An order with no refund has share 1 and takes nothing off, so unrefunded shops
// read exactly what they read before.
//
// Only orders that could have been refunded are read (refundedMinor above zero, an
// unattributed refund, or status "refunded"), so the bulk of the history stays in
// the aggregate and out of this process (row 296).
export const fetchRefundedLineDeductions = async (
  shopId: string,
): Promise<Map<string, number>> => {
  const refunded = await prisma.orders.findMany({
    where: {
      shopId,
      status: "Paid",
      isDeleted: false,
      OR: [
        { refundedMinor: { gt: 0 } },
        { refundUnattributedAt: { isSet: true } },
        { refundStatus: "refunded" },
      ],
    },
    select: {
      id: true,
      total: true,
      refundedMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
    },
  });
  const deductions = new Map<string, number>();
  if (refunded.length === 0) return deductions;

  const items = await prisma.order_items.findMany({
    where: { orderId: { in: refunded.map((order) => order.id) } },
    select: { orderId: true, productId: true, quantity: true, price: true },
  });
  const byOrder = new Map(refunded.map((order) => [order.id, order]));

  for (const item of items) {
    const order = byOrder.get(item.orderId);
    if (!order) continue;
    const total = Number(order.total ?? 0);
    if (!(total > 0)) continue;
    const kept = Math.min(1, Math.max(0, netRevenueOf(order) / total));
    const gross = item.price * item.quantity;
    deductions.set(item.productId, (deductions.get(item.productId) ?? 0) + gross * (1 - kept));
  }
  return deductions;
};
