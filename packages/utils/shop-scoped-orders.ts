/**
 * The two arms of "this shop's orders" and of "this buyer's orders", for rows keyed both ways.
 *
 * `orders.shopId` and `orders.userId` are declared `String @db.ObjectId`, so a typed filter coerces
 * the value to an ObjectId and cannot match a row written with the same id as a plain string. The
 * seller ledger matches both, so any read built on the typed filter alone disagrees with the wallet
 * beside it; and a buyer whose own order carries their id as a string is shown a list that does not
 * contain it, and passes a purchase check that never sees it. These functions are the whole of that
 * correction: one finds the anomalous ids for a column, the other puts both arms into a where
 * clause.
 *
 * They live here rather than in the order service because four apps now ask the same question - the
 * payments page, the seller dashboard, the buyer's order list and the buyer's purchase checks - and
 * a second copy is two chances for the answers to drift apart. The client is a parameter rather
 * than an import: a package cannot reach an app's Prisma instance, and the surface these need is
 * one method, `orders.aggregateRaw`.
 *
 * Nothing about the query changed when they moved, and adding the second column did not change the
 * shopId path: `stringKeyedOrderIds` and `withShopScope` are the shopId shapes of the two functions
 * below and call them.
 */

/**
 * The columns of `orders` this module knows hold both types.
 *
 * A closed union rather than a string, because these two are the columns a both-types read has been
 * measured on and a caller with a third one should have to say so here. A name passed through
 * unchecked would be a filter built for a column nobody checked, and on a column that is not
 * `@db.ObjectId` at all the raw arm matches the same rows the typed one does - the read looks
 * right and proves nothing.
 */
export type BothTypedOrderColumn = "shopId" | "userId";

/**
 * The slice of a Prisma client these need: one method, structurally typed.
 *
 * The argument is `any` rather than `{ pipeline: unknown[] }` because a real client's signature is
 * `ordersAggregateRawArgs` over `InputJsonValue[]`, and narrowing it here would make every caller
 * cast its own client to fit. What the body passes is a fixed two-stage pipeline; what the type
 * promises is only that the client has the method.
 */
export type StringKeyedOrderClient = {
  orders: {
    aggregateRaw: (args: any) => Promise<unknown>;
  };
};

/**
 * What a both-types read is asked about: one id, or the `in` form the batch readers already use.
 *
 * The same value goes to the raw match and to the typed filter, so the two can never be asked about
 * different sets - which is the failure a hand-built second copy of this produces.
 */
export type BothTypedOrderValue = string | { in: string[] };

/**
 * The value in the database's own language.
 *
 * The typed filter spells a batch `{ in: [...] }` and a raw pipeline spells it `{ $in: [...] }`.
 * Handing the Prisma form to a `$match` matches a field literally named `in`, which answers no rows
 * and reads exactly like an anomaly set that happens to be empty.
 */
const rawMatchValue = (value: BothTypedOrderValue) =>
  typeof value === "string" ? value : { $in: value.in };

/**
 * The ids of orders whose `column` is stored as a plain string, not an ObjectId.
 *
 * A raw `$match` on the string matches only the rows stored as strings: an ObjectId never equals a
 * string, so this is the anomalous set and nothing else. Callers scope their own typed read to it.
 *
 * The ids it answers are the rows' own `_id`s, which the caller's typed read then matches with
 * `id: { in: ... }`. That arm reads by `_id`, so an order whose `_id` is a string is still not
 * found - the same limit `findOrderCasesWithStatus` records. On this database that is one row, the
 * hand-seeded ORD-1119, which `scripts/objectid-unaddressable.baseline.json` accepts by name
 * because nothing in this tree can produce it and no update can address it.
 */
export const stringKeyedOrderIdsFor = async (
  client: StringKeyedOrderClient,
  column: BothTypedOrderColumn,
  value: BothTypedOrderValue,
): Promise<string[]> => {
  const answer = await client.orders.aggregateRaw({
    pipeline: [{ $match: { [column]: rawMatchValue(value) } }, { $project: { _id: 1 } }],
  });
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    const described = typeof value === "string" ? value : `${value.in.length} ids`;
    throw new Error(
      `orders with a string ${column} (${described}): the database reply was not a list of rows`,
    );
  }
  return answer
    .map((row: any) => {
      const raw = row?._id && typeof row._id === "object" ? (row._id as any).$oid : row?._id;
      return raw === undefined || raw === null ? "" : String(raw);
    })
    .filter((id) => id.length > 0);
};

/**
 * The ids of a shop's orders whose `shopId` is stored as a plain string, not an ObjectId.
 *
 * On the measured shop that is 59 orders, 31 of them paid, invisible to every typed read - while the
 * seller ledger, which matches both types, holds entries for them. The payments page's revenue figure
 * and its list were reading the ObjectId side alone and telling the seller the figure "counts every
 * paid order the filter matches".
 */
export const stringKeyedOrderIds = (
  client: StringKeyedOrderClient,
  shopId: string,
): Promise<string[]> => stringKeyedOrderIdsFor(client, "shopId", shopId);

/**
 * One column's orders keyed both ways, applied to a where that already scopes by that column.
 *
 * `stringKeyedOrderIdsFor` answers the ids of the string-keyed rows; this puts both arms into the
 * where. It goes into `AND` rather than at the top level because the search filter builds a
 * top-level `OR`, and a second top-level `OR` would replace it - and because a where that already
 * carries one (the stale-checkout sweep does) has to keep it.
 *
 * One definition, because the payments figure, the order list, the dashboard's earnings, the
 * buyer's list and the purchase checks answer the same question over the same rows: two copies of
 * this shape are two chances for them to drift apart.
 *
 * The empty branch is an optimisation, not a correctness requirement: `OR: [{ shopId }, { id: { in: [] } }]`
 * was driven against a real replica set and returned exactly what `{ shopId }` alone returned, because a
 * bare `in: []` matches nothing and Prisma does not throw on it. It is kept because the clause then reads
 * as what it is - a shop with no anomaly, scoped by its own id - not because dropping it changes an answer.
 */
export const withBothTypeScope = <T extends Record<string, any>>(
  where: T,
  column: BothTypedOrderColumn,
  value: BothTypedOrderValue,
  stringKeyedIds: string[],
): T => {
  delete (where as any)[column];
  (where as any).AND = [
    ...((where as any).AND ?? []),
    stringKeyedIds.length === 0
      ? { [column]: value }
      : { OR: [{ [column]: value }, { id: { in: stringKeyedIds } }] },
  ];
  return where;
};

/**
 * A shop's orders keyed both ways, applied to a where that already scopes by `shopId`.
 *
 * The shopId shape of the function above, kept because the seller surfaces read it by that name.
 */
export const withShopScope = <T extends Record<string, any>>(
  where: T,
  shopId: string,
  stringKeyedIds: string[],
): T => withBothTypeScope(where, "shopId", shopId, stringKeyedIds);
