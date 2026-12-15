/**
 * The two arms of "this shop's orders", for a shop whose rows are keyed both ways.
 *
 * `orders.shopId` is declared `String @db.ObjectId`, so a typed filter coerces the value to an
 * ObjectId and cannot match a row written with the same id as a plain string. The seller ledger
 * matches both, so any read built on the typed filter alone disagrees with the wallet beside it. These
 * two functions are the whole of that correction: one finds the anomalous ids, the other puts both
 * arms into a where clause.
 *
 * They live here rather than in the order service because two apps now ask the same question - the
 * payments page and the seller dashboard - and a second copy is two chances for the two figures to
 * drift apart. The client is a parameter rather than an import: a package cannot reach an app's
 * Prisma instance, and the surface these need is one method, `orders.aggregateRaw`.
 *
 * Nothing about the query changed when they moved. The bodies are the ones the order service shipped.
 */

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
 * The ids of a shop's orders whose `shopId` is stored as a plain string, not an ObjectId.
 *
 * On the measured shop that is 59 orders, 31 of them paid, invisible to every typed read - while the
 * seller ledger, which matches both types, holds entries for them. The payments page's revenue figure
 * and its list were reading the ObjectId side alone and telling the seller the figure "counts every
 * paid order the filter matches".
 *
 * A raw `$match` on the string matches only the rows stored as strings: an ObjectId never equals a
 * string, so this is the anomalous set and nothing else. Callers scope their own typed read to it.
 */
export const stringKeyedOrderIds = async (
  client: StringKeyedOrderClient,
  shopId: string,
): Promise<string[]> => {
  const answer = await client.orders.aggregateRaw({
    pipeline: [{ $match: { shopId } }, { $project: { _id: 1 } }],
  });
  if (answer === null || answer === undefined) return [];
  if (!Array.isArray(answer)) {
    throw new Error(`orders for shop ${shopId}: the database reply was not a list of rows`);
  }
  return answer
    .map((row: any) => {
      const raw = row?._id && typeof row._id === "object" ? (row._id as any).$oid : row?._id;
      return raw === undefined || raw === null ? "" : String(raw);
    })
    .filter((id) => id.length > 0);
};

/**
 * A shop's orders keyed both ways, applied to a where that already scopes by `shopId`.
 *
 * `stringKeyedOrderIds` answers the ids of the string-keyed rows for the shop; this puts both arms
 * into the where. It goes into `AND` rather than at the top level because the search filter builds a
 * top-level `OR`, and a second top-level `OR` would replace it.
 *
 * One definition, because the payments figure, the order list and the dashboard's earnings answer the
 * same question over the same rows: two copies of this shape are two chances for them to drift apart.
 *
 * The empty branch is an optimisation, not a correctness requirement: `OR: [{ shopId }, { id: { in: [] } }]`
 * was driven against a real replica set and returned exactly what `{ shopId }` alone returned, because a
 * bare `in: []` matches nothing and Prisma does not throw on it. It is kept because the clause then reads
 * as what it is - a shop with no anomaly, scoped by its own id - not because dropping it changes an answer.
 */
export const withShopScope = <T extends Record<string, any>>(
  where: T,
  shopId: string,
  stringKeyedIds: string[],
): T => {
  delete (where as any).shopId;
  (where as any).AND = [
    ...((where as any).AND ?? []),
    stringKeyedIds.length === 0
      ? { shopId }
      : { OR: [{ shopId }, { id: { in: stringKeyedIds } }] },
  ];
  return where;
};
