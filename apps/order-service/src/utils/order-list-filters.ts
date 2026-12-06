import { unset } from "@packages/libs/mongo/unset";

// The seller order list's delivery clause.
//
// It lives here rather than inline in the handler for two reasons. The clause on
// an optional column has to carry the absent arms - Mongo matches a plain null
// against nothing - and the only thing that keeps that true is a test that can
// walk the built where. tests/unit/optional-column-filters.spec.ts walks clauses
// exported from utils and never looks inside a handler, so an inline clause is
// invisible to the one check that exists for this bug.
//
// "Ordered" is also what an order whose deliveryStatus was never written means:
// checkout wrote those before the field existed, and every reader in the product
// treats absent as Ordered. It goes into AND, not OR, because the search above
// owns whereClause.OR and assigning it here would drop the search term whenever
// a seller searched and filtered together.
//
// AND may be absent, one clause, or a list: Prisma accepts all three, and
// spreading a single object throws. The three-way shape is the one
// withProductNotDeleted already uses.
export const sellerDeliveryWhere = (
  where: Record<string, any>,
  deliveryStatus: string,
): Record<string, any> => {
  const base = where ?? {};
  if (deliveryStatus !== "Ordered") {
    return { ...base, deliveryStatus };
  }
  const { AND, ...rest } = base;
  const existing = AND === undefined ? [] : Array.isArray(AND) ? AND : [AND];
  return {
    ...rest,
    AND: [{ OR: [{ deliveryStatus: "Ordered" }, ...unset("deliveryStatus").OR] }, ...existing],
  };
};
