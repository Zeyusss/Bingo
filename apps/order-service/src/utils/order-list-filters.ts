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

// The id arm of an admin order search.
//
// The admin tables print the last six characters of the order id, and an
// operator searches the id they can see, so a full-id-only match left the one
// identifier on the screen unsearchable. A hex prefix of at least six characters
// is the start of the id's bytes, and Mongo compares ObjectIds in byte order, so
// the ids that start with a prefix are exactly one contiguous range: the prefix
// padded with zeros to 24 characters is the low end, and the prefix with its
// last digit bumped and then padded is the high end. The _id index answers that
// range; a prefix regex over ids would be a scan instead.
//
// A term that is not hex, or is shorter than six characters, gets no id arm at
// all rather than an arm that matches nothing: the other arms (user name, email,
// shop name) still run, and "no id arm" is a search that found nothing by id
// rather than a filter that silently narrowed everything.
export const ORDER_ID_SEARCH_MIN_PREFIX = 6;

const bumpHex = (hex: string): string | null => {
  const chars = hex.split("");
  for (let i = chars.length - 1; i >= 0; i--) {
    const digit = parseInt(chars[i], 16);
    if (digit < 15) {
      chars[i] = (digit + 1).toString(16);
      return chars.join("");
    }
    chars[i] = "0";
  }
  // Every digit was f: the range runs to the end of the id space.
  return null;
};

export const orderIdSearchClause = (term: string): Record<string, any>[] => {
  const hex = term.trim();
  if (!/^[0-9a-fA-F]+$/.test(hex)) return [];
  if (hex.length === 24) return [{ id: hex.toLowerCase() }];
  if (hex.length < ORDER_ID_SEARCH_MIN_PREFIX || hex.length > 24) return [];
  const low = hex.toLowerCase();
  const next = bumpHex(low);
  return [
    next
      ? { id: { gte: low.padEnd(24, "0"), lt: next.padEnd(24, "0") } }
      : { id: { gte: low.padEnd(24, "0") } },
  ];
};
