import { unset } from "@packages/libs/mongo/unset";
import { orderNumberFromTerm } from "@packages/utils/order-number";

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

// The reconciliation queue's filter.
//
// needsReconciliationAt is written by five paths, named rather than counted, because a count
// here has been wrong before: flagPaidOrdersWithoutStock (a payment landing on released stock or
// on an order that lost its claim), the chargeback-loss stamp, the case-decision stamp,
// escalateUnsettledOrder when the expiry sweep cannot settle an order, and - row 1139 - the expiry
// decision, which clears it when a person's decision lands (utils/order-expiry-decision). That last
// one is a clear rather than a stamp and it is listed for the same reason as the other four: a
// reader counting the writers from this comment has to see the one that moves a row out of the queue. It used to be read in
// exactly one place, the single-order clear, so a stamped order was findable only through the
// one notification that announced it, and missing that notice left an order with the money taken
// and the stock back where nobody looked.
//
// `{ not: null }` is deliberate, and the opposite of the unset() convention the
// rest of this file uses: $ne: null excludes a document that never carried the
// field, which is exactly what this queue wants - a stamp is a decision waiting,
// an absent field is an ordinary order. Do not "fix" it into an isSet arm: that
// lists every order in the database. It is asserted in
// tests/unit/optional-column-filters.spec.ts, which is where the shape has to be
// visible; a clause written inside a handler is invisible to that check.
export const stampedOrderWhere = (): Record<string, any> => ({
  // A plain false, for the reason the refund queue gives: isDeleted is required
  // in the schema, so no Prisma predicate here can express "absent", and
  // scripts/backfill-legacy-defaults.mjs is what brings a legacy row into this
  // read.
  isDeleted: false,
  needsReconciliationAt: { not: null },
});

// A recorded chargeback loss that no person has closed.
//
// The reconciliation clear records the loss and clears its stamp, and that is the designed end of a
// cancelled order under a dispute. The stamp that would say a person closed the row ON its loss
// (`chargebackLossClosedAt`) is written by one route, the lost-chargeback close, and that route
// refuses anything that is not Paid - so on a cancelled order it is absent for ever. The row then
// sits in neither queue a person checks: the refund queue excludes a row carrying a loss on purpose
// (a payout there would send money the bank already returned) and the reconciliation queue asks only
// for the stamp. The loss still does work - `chargebackLossRecorded` refuses a hand payout on it - so
// a person has to be able to see it. This clause is that listing, and it is a display, not a payout.
//
// The figure and the close stamp, not the kind: a row whose loss a person closed has left this
// population, and a row the clear recorded never entered it. The kind is not asked because it
// survives the clear, so a clause keyed on it would answer for rows no queue holds.
export const unclosedChargebackLossWhere = (): Record<string, any> => ({
  chargebackLostMinor: { gt: 0 },
  AND: [
    // `unset`, not `chargebackLossClosedAt: null`: a bare null filter matches nothing on Mongo for a
    // row that never carried the column, which is every row this arm is for.
    unset("chargebackLossClosedAt"),
    // And nothing left to send. A row that still carries a refund status is a payout row and the
    // arms above own it: listing it here would put a loss in front of a person with the control that
    // sends money, which is the defect row 1292 fixed. This arm is for the row with no refund state
    // at all - the cancelled order whose refund the clear ended.
    unset("refundStatus"),
  ],
});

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
//
// Since orders carry a short number, a search also takes that: "ORD-1042" or "1042" is
// what a buyer reads out and what the seller and admin tables print, so it is the term
// support is most often handed. It is matched whole and exactly - a number is not a
// prefix - and only in these staff-authenticated searches, never on a public route: the
// number is a label, and the id is what authorises.
export const ORDER_ID_SEARCH_MIN_PREFIX = 6;

// A term shaped like the label a table prints: the prefix, then either digits (the sequence
// this tree allocates) or a separator and the rest of the reference. Anything else - a name, an
// address, a bare hex term - is not a reference and takes no arm of its own.
const PRINTED_REFERENCE = /^ord(?:[-\s][a-z0-9][a-z0-9._-]*|\d+)$/i;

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
  const clauses: Record<string, any>[] = [];

  // The number a person reads out. Support is handed "ORD-1042" (or "1042") far more
  // often than a hex prefix, because it is the identifier the buyer can see and say, and
  // the seller and admin tables print it now. Matched whole, and case-insensitively: a
  // number is looked up as itself, unlike the id where a prefix is the only thing that
  // can be searched.
  //
  // This arm and the id arm can both fire for one term, and that is intended: "100042" is
  // a plausible number AND a plausible hex prefix, and the caller spreads these into an
  // OR, so the search answers with both candidates rather than guessing which one the
  // person meant. Each arm is narrow, so the union is still small.
  const number = orderNumberFromTerm(term);
  if (number) clauses.push({ orderNumber: number });

  // The reference the seller's table prints, in whatever shape the row carries it (row 3783).
  //
  // The number arm above parses a numeric sequence and rebuilds the label, so "ORD-1042" and
  // "1042" both find their row. A row whose label is another shape - a shop-scoped reference,
  // or one a backfill wrote - got no clause at all from that arm, and the hex arm below cannot
  // match it either: the seller's search then had only the buyer-name arm left and answered
  // "no orders found" for the one identifier the table prints. Matched whole, and
  // case-insensitively, because it is the same label the number arm matches.
  const printed = term.trim();
  if (!number && PRINTED_REFERENCE.test(printed)) {
    clauses.push({ orderNumber: { equals: printed, mode: "insensitive" } });
  }

  const hex = term.trim();
  if (!/^[0-9a-fA-F]+$/.test(hex)) return clauses;
  if (hex.length === 24) return [...clauses, { id: hex.toLowerCase() }];
  if (hex.length < ORDER_ID_SEARCH_MIN_PREFIX || hex.length > 24) return clauses;
  const low = hex.toLowerCase();
  const next = bumpHex(low);
  return [
    ...clauses,
    next
      ? { id: { gte: low.padEnd(24, "0"), lt: next.padEnd(24, "0") } }
      : { id: { gte: low.padEnd(24, "0") } },
  ];
};
