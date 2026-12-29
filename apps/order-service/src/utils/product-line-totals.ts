import prisma from "@packages/libs/prisma";
import { unclearedDriftWhere } from "@packages/utils/payment-drift";
import { netRevenueOf } from "@packages/utils/order-status";
import { readOrderCasesForOrders } from "@packages/utils/order-case-rows";
// The recorded allocations a decision writes (row 804), and the reader that
// refuses a row it cannot read rather than taking too little off a product.
import { linePaidMinor, storedAllocations, type DecisionLineAllocation } from "./case-rules";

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

// Row 416, then row 804. fetchProductLineTotals(shopId, "Paid") is gross: a
// refunded order keeps the status Paid, so its lines counted at full value on the
// card that tells a seller what they earned. A seller's earnings are what they
// keep, so this returns how much to take off each product.
//
// Row 804 changed what a refund is measured against. A case decision records the
// lines it gave back (order_cases.decisionLines, and the same allocation on its
// decision event), so the deduction comes off the products those lines belong to,
// capped at what the buyer paid for them. Before that the only thing a reader had
// was the order's refunded amount, and the only place to put it was every line of
// the order in proportion to value - which is how a product whose line was fully
// refunded kept showing revenue.
//
// The fallback is explicit, and it is the arithmetic this read used before row 804:
// an order whose refund the recorded decisions do not explain - a provider refund
// made outside a case, a decision from before the lines were recorded, a refund the
// decisions only partly account for - is spread over the order's lines by value
// exactly as it was. An order is never half-allocated: a partial allocation cannot
// say which of the remaining money belongs to which line, so the whole order falls
// back rather than guessing at the rest.
//
// Row 924 changed the base a deduction is measured against. `order.total` is the
// line subtotal minus the coupon, and the coupon comes out of the seller's share -
// Zeyad's decision - so a line is worth what the buyer paid for it, not its list
// price. A coupon order is therefore read whether or not anything was refunded:
// the gap between a line's price and its paid share is a deduction in its own
// right. Orders with neither a coupon nor a refund are not read, so the bulk of the
// history stays in the aggregate and out of this process (row 296).
export const fetchRefundedLineDeductions = async (
  shopId: string,
): Promise<Map<string, number>> => {
  // A drift is a fact about the payment, so this asks which payments carry one rather than which
  // order rows are stamped: "this order's payment has a drift" is a different question from "this
  // row carries the mark", and it is the one that stays true once the writer stops stamping orders.
  // The order-column arm stays while the writer still fans out - one decision writes both, so the
  // two arms cannot disagree - and the payment arm is the one that survives the migration.
  const driftedPayments = await prisma.payment_drifts.findMany({
    where: unclearedDriftWhere(),
    select: { paymentIntentId: true },
  });
  const driftedIntentIds = driftedPayments.map((row: any) => row.paymentIntentId);
  const touched = await prisma.orders.findMany({
    where: {
      shopId,
      status: "Paid",
      isDeleted: false,
      OR: [
        { refundedMinor: { gt: 0 } },
        // `not: null`, not `isSet: true` - the same correction as the admin queue's arm, for the same
        // reason: the clear writes an explicit null, and isSet matches it, so a cleared order counted
        // as touched and a shop's line totals reported money that no longer has a drift. The
        // measurement is written in `seller-ledger-write.ts:1164-1169`.
        { refundUnattributedAt: { not: null } },
        // The arm is always in the query, even with an empty set: an `in: []` matches nothing, which
        // is the same answer as leaving it out, and keeping it unconditional means the shape cannot
        // silently change - a case can assert the arm is there, and there is no branch for a wrong
        // drift set to take. An empty set is still indistinguishable from a correct empty result,
        // which is the honest limit: the arm is always computed, so what a reader can rely on is
        // that it was asked, not that the answer was right.
        { paymentIntentId: { in: driftedIntentIds } },
        { refundStatus: "refunded" },
        // Row 924: a coupon order is measured at what the buyer paid, so it has a
        // deduction to report even when every line of it stayed.
        { discountAmount: { gt: 0 } },
      ],
    },
    select: {
      id: true,
      total: true,
      refundedMinor: true,
      refundSettledMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
    },
  });
  const deductions = new Map<string, number>();
  if (touched.length === 0) return deductions;

  const orderIds = touched.map((order) => order.id);
  const items = await prisma.order_items.findMany({
    where: { orderId: { in: orderIds } },
    // The line id is here because the paid split is keyed on it, exactly as a
    // decision keys its allocation.
    select: { id: true, orderId: true, productId: true, quantity: true, price: true },
  });

  // What each order's decisions gave back, and to which lines.
  // Both types, through the shared accessor. `order_cases.orderId` holds an ObjectId on some rows
  // and a plain string on others - six such rows on five buyer orders, measured - and a typed
  // `{ orderId: { in: orderIds } }` filter drops the string-keyed ones. Their decision events then
  // drop out of the read below with them and this figure under-deducts: the seller's per-product
  // refunded revenue reads high on those orders, today rather than in principle.
  //
  // `readOrderCasesForOrders` matches `orderIdsEitherType`, which emits the `$oid` arm only for a
  // 24-character hex id. That is the safe direction on a page-sized drain: a non-hex string cannot
  // be an ObjectId, so the arm left out could never have matched a row, and dropping it removes a
  // throw that would otherwise take the whole read with it.
  const cases = (await readOrderCasesForOrders(prisma, orderIds, { _id: 1, orderId: 1 })) as Array<{
    id: string;
    orderId: string;
  }>;
  const orderOfCase = new Map(cases.map((row) => [row.id, row.orderId]));
  const decisionEvents = cases.length
    ? await prisma.case_events.findMany({
        where: {
          caseId: { in: cases.map((row) => row.id) },
          kind: { in: ["decision", "auto_decision"] },
        },
        select: { caseId: true, amountMinor: true, metadata: true },
      })
    : [];
  const recordedByOrder = new Map<string, Array<{ amountMinor: number; allocations: DecisionLineAllocation[] }>>();
  for (const event of decisionEvents) {
    const orderId = orderOfCase.get(event.caseId);
    if (!orderId) continue;
    const amountMinor = Math.round(Number(event.amountMinor ?? 0));
    // A decision that moved no money gave no line anything back, so it is not
    // part of the order's refund and cannot make the record look partial.
    if (!(amountMinor > 0)) continue;
    const allocations = storedAllocations(
      (event.metadata as { lines?: unknown } | null)?.lines,
      `the refund allocation on case ${event.caseId}`,
    );
    const forOrder = recordedByOrder.get(orderId) ?? [];
    forOrder.push({ amountMinor, allocations });
    recordedByOrder.set(orderId, forOrder);
  }

  // What each order's buyer paid for each of its lines, in minor units.
  //
  // `order.total` is the line subtotal minus the coupon, rounded once for the
  // order, and it is the money the buyer handed over. A line is worth its share of
  // that - linePaidMinor, the same split a decision uses to cap a refund - and not
  // its list price, because the coupon comes out of the seller's share (row 924).
  // The gap between the two is a deduction of its own.
  const linesByOrder = new Map<
    string,
    Array<{ id: string; productId: string; quantity: number; price: number }>
  >();
  for (const item of items) {
    const lines = linesByOrder.get(item.orderId) ?? [];
    lines.push(item);
    linesByOrder.set(item.orderId, lines);
  }

  const allocatedByOrder = new Map<string, Map<string, number>>();
  for (const order of touched) {
    const total = Number(order.total ?? 0);
    if (!(total > 0)) continue;
    const moneyBackMinor = Math.round((total - netRevenueOf(order)) * 100);
    if (!(moneyBackMinor > 0)) continue;
    const recorded = recordedByOrder.get(order.id) ?? [];
    if (recorded.length === 0) continue;
    // Every refunding decision has to have recorded its lines, and their amounts
    // have to be the money that actually went back. Anything else leaves part of
    // the refund unattributed, which is the fallback's business.
    if (recorded.some((decision) => decision.allocations.length === 0)) continue;
    const recordedMinor = recorded.reduce((sum, decision) => sum + decision.amountMinor, 0);
    // An order whose refund went PAST its total lands here and is skipped, and that is deliberate
    // rather than a mismatch to repair. `netRevenueOf` prices `orders.refundedMinor`, which the
    // writers cap at the order's total, while the decisions recorded the money that actually moved -
    // so the two disagree by exactly the excess, and the excess belongs to no line: there is no line
    // on this order worth money the order never charged. Attributing it anyway would spread money
    // past a line's own paid share across the lines, which is a worse figure than a refund this
    // screen does not attribute. A person reading product-line totals sees this order's refund in the
    // order's own figures and not in any line's, which is what the excess is: real money with no line
    // behind it. If attribution is ever wanted here it needs a line to carry the excess first.
    if (recordedMinor !== moneyBackMinor) continue;

    const perProduct = new Map<string, number>();
    for (const decision of recorded) {
      for (const allocation of decision.allocations) {
        perProduct.set(
          allocation.productId,
          (perProduct.get(allocation.productId) ?? 0) + allocation.amountMinor,
        );
      }
    }
    allocatedByOrder.set(order.id, perProduct);
  }

  for (const order of touched) {
    const total = Number(order.total ?? 0);
    const lines = linesByOrder.get(order.id) ?? [];
    if (!(total > 0) || lines.length === 0) continue;
    const paidMinor = linePaidMinor(lines, Math.round(total * 100));

    const grossByProduct = new Map<string, number>();
    const paidByProduct = new Map<string, number>();
    for (const line of lines) {
      const gross = line.price * line.quantity;
      grossByProduct.set(line.productId, (grossByProduct.get(line.productId) ?? 0) + gross);
      paidByProduct.set(
        line.productId,
        (paidByProduct.get(line.productId) ?? 0) + (paidMinor.get(line.id) ?? 0) / 100,
      );
    }

    const allocated = allocatedByOrder.get(order.id);
    if (allocated) {
      for (const [productId, gross] of grossByProduct) {
        const paid = paidByProduct.get(productId) ?? 0;
        // What the seller did not keep on this product: the coupon's share of its
        // lines, plus what the decisions gave back on them. The cap is the
        // product's own gross on this order, so a row that says something the order
        // no longer agrees with cannot take more off a card than the card put on it.
        //
        // Units, because this expression mixes two and it only means anything when
        // they agree: `gross` and `paid` are EGP (`paidByProduct` is linePaidMinor
        // divided by 100), while `allocated` holds what the decision stored - minor
        // units, summed per product in `allocatedByOrder`. The allocation is
        // divided here, once, and every other term stays major.
        const givenBack = (allocated.get(productId) ?? 0) / 100;
        const deduction = Math.min(gross, Math.max(0, gross - paid + givenBack));
        deductions.set(productId, (deductions.get(productId) ?? 0) + deduction);
      }
      continue;
    }

    // The fallback, on the same paid base: the order keeps `kept` of what it paid,
    // so each product keeps `kept` of what the buyer paid for its lines. With no
    // coupon this is exactly the old `gross * (1 - kept)` spread, and a coupon's
    // share stays a deduction even when nothing was refunded.
    const kept = Math.min(1, Math.max(0, netRevenueOf(order) / total));
    for (const [productId, gross] of grossByProduct) {
      const paid = paidByProduct.get(productId) ?? 0;
      const deduction = Math.max(0, gross - paid * kept);
      deductions.set(productId, (deductions.get(productId) ?? 0) + deduction);
    }
  }

  return deductions;
};
