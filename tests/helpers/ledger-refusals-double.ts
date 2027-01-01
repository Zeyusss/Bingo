/**
 * The `ledger_refusals` collection, as the ledger writer uses it: an append that refuses a duplicate
 * on the row's own identity, and an upsert that matches it instead of inserting.
 *
 * Seven spec files fake this collection, and every one of them faked `create` alone until the writer
 * began upserting. That was not seven typos: it was one collection learned once and copied, and the
 * copies went blind on the same day - 22 cases failed with `client.ledger_refusals.upsert is not a
 * function`, while the source-shape pin beside them stayed green, because a pin that reads text never
 * runs the write. The double lives here so the next shape this collection grows is one edit rather
 * than seven, three of which would be missed.
 *
 * The store is read when a call arrives, not when the double is built, and that is not tidiness: six
 * of the seven files reset between cases by REPLACING the array (`state.refusals = []`), so a double
 * that captured the array once writes into an orphan and the case reads an empty store. Pass an
 * accessor - `() => state.refusals` - and the double always writes where the case is looking.
 *
 * It reads its argument, because the collection's behaviour is what the code depends on. The triple
 * `(orderId, movementKey, reason)` is unique - `@@unique([orderId, movementKey, reason])` in
 * prisma/schema.prisma, and the index the service asserts at boot - so an upsert on that identity
 * matches the row already there and a create that would duplicate it raises P2002 exactly as Mongo
 * does. A double that answered a fixed row would let a writer that re-planned an already committed key
 * look healthy, which is the defect that cost the order its `disputed` stamp and left a buyer whose
 * payment a bank clawed back with the goods on the way.
 */
export type LedgerRefusalRow = Record<string, any>;

const sameIdentity = (a: any, b: any) =>
  a?.orderId === b?.orderId && a?.movementKey === b?.movementKey && a?.reason === b?.reason;

const duplicateKey = () => {
  const error: any = new Error("duplicate key");
  error.code = "P2002";
  return error;
};

export const ledgerRefusalsDouble = (
  store: LedgerRefusalRow[] | (() => LedgerRefusalRow[]) = [],
) => {
  const rows = (): LedgerRefusalRow[] => (typeof store === "function" ? store() : store);
  const matching = (where: any) =>
    rows().filter((row) => (where?.orderId ? row.orderId === where.orderId : true));

  return {
    create: async ({ data }: any) => {
      if (rows().some((row) => sameIdentity(row, data))) throw duplicateKey();
      rows().push({ ...data });
      return data;
    },

    /**
     * The writer's own identity: `where: { orderId_movementKey_reason: { orderId, movementKey,
     * reason } }`. A call whose where names no identity throws rather than matching the first row -
     * a double that guesses here answers a question the writer never asked, and the next move of the
     * key would pass through it unseen.
     */
    upsert: async ({ where, create, update }: any) => {
      const identity = where?.orderId_movementKey_reason;
      if (!identity || typeof identity !== "object") {
        throw new Error(
          "ledger_refusals.upsert was called without a where on the (orderId, movementKey, reason) identity",
        );
      }
      const existing = rows().find((row) => sameIdentity(row, identity));
      if (existing) {
        Object.assign(existing, update ?? {});
        return existing;
      }
      rows().push({ ...create });
      return create;
    },

    findFirst: async ({ where }: any = {}) => matching(where)[0] ?? null,
    findMany: async ({ where }: any = {}) => matching(where).map((row) => ({ ...row })),
    count: async ({ where }: any = {}) => matching(where).length,
  };
};
