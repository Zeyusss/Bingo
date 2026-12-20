// The number a person says out loud: ORD-1042.
//
// The buyer's order page printed the last six characters of the order's ObjectId
// ("#ef2e3a") with the whole 24-character id under it, and neither is something anyone
// can keep in their head, write on a slip of paper or read down a phone. What large
// companies do is one short number for the person and one long id for the machines:
// Shopify's order name starts at #1001 and increments per order while its internal id
// stays for reconciliation, and Amazon shows the buyer a single number and nothing else.
// This is the short one.
//
// Two rules this file exists to hold:
//
// - The number is a LABEL, never a key. Nothing authorises on it. The buyer's page still
//   loads by the 24-character id and still checks that id against the caller, so a
//   stranger who walks the sequence reads nothing. A number a person can remember is a
//   number a stranger can guess, and that trade is only safe while the label decides
//   nothing.
// - It is the sequence and nothing else. No random suffix, no hash, no timestamp: those
//   are the things that make a number unsayable, which is the complaint this answers.

export const ORDER_NUMBER_PREFIX = "ORD";

// Where the sequence starts. Shopify starts at 1001 for the same reason: ORD-3 tells
// every customer that the platform has had three orders, and ORD-1042 tells them
// nothing they can use. It is a constant so the choice is one line to change.
export const ORDER_NUMBER_START = 1001;

/** The `_id` of the one counter row (prisma/schema.prisma, order_number_counter). */
export const ORDER_NUMBER_COUNTER_ID = "order_number";

/** The label for one step of the sequence. */
export const formatOrderNumber = (sequence: number): string =>
  `${ORDER_NUMBER_PREFIX}-${sequence}`;

const ORDER_NUMBER_TERM = /^(?:ord[\s-]*)?(\d{1,9})$/i;

/**
 * The number a search term names, or null.
 *
 * Accepts what a person types or reads out: "ORD-1042", "ord1042", "1042". The digits are
 * the whole number - "104" is not a prefix of "1042" here, because a number is looked up
 * whole, unlike the hex id where a prefix is the only thing that can be searched.
 */
export const orderNumberFromTerm = (term: unknown): string | null => {
  const text = String(term ?? "").trim();
  if (!text) return null;
  const match = ORDER_NUMBER_TERM.exec(text);
  if (!match) return null;
  const sequence = Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  return formatOrderNumber(sequence);
};

/**
 * The number on an order row, or null.
 *
 * Null is a real answer: every row written before the column existed answers it until
 * `scripts/backfill-order-numbers.mjs` has run, and a row a fixture inserted straight
 * through prisma answers it too. Callers show the hex fragment in that case rather than a
 * blank, and the app's own create path is what makes it not happen.
 */
export const orderNumberOf = (order: any): string | null => {
  const value = order?.orderNumber;
  // Trimmed on the way out, not only on the way in. This function asked a trimmed question -
  // is there a number here at all - and then answered with the untrimmed value, so a row whose
  // number arrived padded printed padded in every sentence that quoted it. One caller trimmed
  // the answer itself (`orderRef`, deleted with this change), which is how the rule came to be
  // private to one wrapper: the buyer's refund line calls `orderReferenceOf` directly and a
  // padded number reached a buyer as " ORD-1042 ". Normalised here, every reader gets the same
  // answer, and there is nothing left to trim at a call site.
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

/**
 * What a screen prints for an order: the short number when the row carries one, and the
 * old six-character fragment when it does not.
 *
 * The fallback is not decoration. A row without a number is reachable - a fixture, or a
 * database before the backfill - and a heading that renders "Order " with nothing after
 * it is a screen that looks broken to the one person who has to use it. It is a fallback,
 * not an alternative: nothing chooses it for a row that has a number.
 */
export const orderReferenceOf = (order: any): string => {
  const number = orderNumberOf(order);
  if (number) return number;
  const id = String(order?.id ?? "");
  return id ? `#${id.slice(-6).toUpperCase()}` : "";
};
