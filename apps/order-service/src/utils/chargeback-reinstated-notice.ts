// What a chargeback reinstatement notice may say about the seller's wallet.
//
// The dispute handler syncs the seller's ledger through the quiet writer, which logs a
// failed write and returns: by the time the notice is built, the credit that reverses the
// chargeback debit may or may not be in the ledger. The sentence claimed the debit was
// reversed either way (row 1455), so on a failed write a seller read a statement about the
// record that the record did not hold. Nothing puts that right on its own: the repair sweep
// derives earnings and refund reversals from the order, and no arm of it derives a
// chargeback credit, so the missing row waits for the order's next transition or for a
// person.
//
// So the notice is built from the ledger, read back after the sync - the way the cash
// remittance route reads its earning row back before it answers
// (controllers/order/wallet.ts:296). Each order is in one of three states, and the sentence
// says which one:
//
//   reversed  a chargeback debit is recorded and the credit that reverses it covers it.
//   standing  the debit is recorded and no credit covers it. The sentence says that and not
//             why: a credit that covers part of the debit is also standing, which two
//             disputes on one order produce when one is won and the other is lost, so the
//             copy may not assert that a write failed - it can only see what covers what.
//   no-debit  no chargeback debit is recorded, so nothing was reversed - an order that
//             never earned has no money for the bank to take back.
//
// A read that fails is not a state: the caller passes null for it and the copy claims no
// reversal, because a notice that does not know must not say.
//
// What this file does not do: it writes no row and retries nothing. A standing wallet is
// named in the admin's copy so a person can write the missing entry; the seller is told what
// their wallet shows, and that nothing is needed from them, which is true - a seller cannot
// write a ledger row.
import prisma from "@packages/libs/prisma";
import { SELLER_ENTRY, SELLER_LEDGER_ACCOUNT } from "@packages/utils/seller-ledger";
import { orderReferenceOf } from "@packages/utils/order-number";

/** One order's chargeback money, as its own ledger rows say it stands. */
export type ReinstatedWallet = "reversed" | "standing" | "no-debit";

/**
 * What the rows say about one order.
 *
 * The direction is read off the row rather than assumed from its type, which is the rule the
 * balance reads by: a reader that took every chargeback row as a debit would count a row the
 * wallet counts the other way, and this figure is what a sentence tells a seller.
 */
export const reinstatedWalletOf = (
  rows: Array<{ entryType: string; direction: string; amountMinor: number }>,
): ReinstatedWallet => {
  let debited = 0;
  let credited = 0;
  for (const row of rows) {
    const amount = Math.round(Number(row.amountMinor) || 0);
    if (row.entryType === SELLER_ENTRY.chargeback && row.direction === "debit") debited += amount;
    if (row.entryType === SELLER_ENTRY.chargebackReversal && row.direction === "credit") {
      credited += amount;
    }
  }
  if (debited <= 0) return "no-debit";
  return credited >= debited ? "reversed" : "standing";
};

/**
 * Read the wallet back for the orders a reinstatement synced.
 *
 * Throws when the read fails: the only thing this feeds is a claim about the record, so a
 * caller must not be handed a state that was never read. An order with no chargeback row at
 * all is `no-debit`, which is what its ledger says.
 */
export const readReinstatedWallets = async (
  orderIds: string[],
  client: any = prisma,
): Promise<Map<string, ReinstatedWallet>> => {
  const states = new Map<string, ReinstatedWallet>();
  for (const orderId of orderIds) states.set(orderId, "no-debit");
  if (orderIds.length === 0) return states;

  const rows = (await client.ledger_entries.findMany({
    where: {
      account: SELLER_LEDGER_ACCOUNT,
      orderId: { in: orderIds },
      entryType: { in: [SELLER_ENTRY.chargeback, SELLER_ENTRY.chargebackReversal] },
    },
    select: { orderId: true, entryType: true, direction: true, amountMinor: true },
  })) as Array<{
    orderId?: string | null;
    entryType: string;
    direction: string;
    amountMinor: number;
  }>;

  const byOrder = new Map<string, Array<{ entryType: string; direction: string; amountMinor: number }>>();
  for (const row of rows) {
    const orderId = String(row.orderId ?? "");
    if (!states.has(orderId)) continue;
    const held = byOrder.get(orderId) ?? [];
    held.push(row);
    byOrder.set(orderId, held);
  }
  for (const [orderId, orderRows] of byOrder) states.set(orderId, reinstatedWalletOf(orderRows));
  return states;
};

export type ReinstatedAudience = "seller" | "admin";

/** An order the notice is about, and what its wallet holds - null when the read failed. */
export type ReinstatedOrder = { id: string; state: ReinstatedWallet | null };

const ordersWord = (count: number) => (count === 1 ? "1 order" : `${count} orders`);

/**
 * The sentence the reinstatement notice carries.
 *
 * `orders` is what this receiver's notice is about: a seller's own orders, or every order
 * the payment touched when the notice goes to an admin. `unblocked` stays the payment's own
 * count for every receiver, which is what it said before this file existed.
 */
export const chargebackReinstatedDetail = (input: {
  intentId: string;
  unblocked: number;
  orders: ReinstatedOrder[];
  audience: ReinstatedAudience;
}): string => {
  const lead = `The bank returned the money from the dispute on payment ${input.intentId}, so the loss recorded on it is cleared`;
  const tail = ` Shipping is unblocked for ${input.unblocked} order(s).`;

  const unknown = input.orders.filter((order) => order.state === null).length;
  const standing = input.orders.filter((order) => order.state === "standing");
  const nothingRecorded = input.orders.filter((order) => order.state === "no-debit").length;

  // Every order this receiver is told about carries the credit, and there is at least one:
  // the sentence the row was about, and now a statement the ledger backs.
  if (unknown === 0 && standing.length === 0 && nothingRecorded === 0 && input.orders.length > 0) {
    return `${lead} and the seller's debit is reversed.${tail}`;
  }

  const clauses: string[] = [`${lead}.`];
  if (unknown > 0) {
    // The write may have landed; what failed is the confirmation. So this says the entry
    // could not be confirmed and asks the seller to look, rather than asserting either
    // state - and it does not borrow the standing case's "nothing is needed from you",
    // which is only true where the rows were read and show the debit still there.
    clauses.push(
      input.audience === "admin"
        ? "Whether the wallet entry that reverses the seller's debit is written could not be read here: check this payment's orders in the wallet ledger before telling the seller it is."
        : "The wallet entry that reverses the seller's debit could not be confirmed, so this notice does not say it is. Check the wallet for the credit.",
    );
  }
  if (standing.length > 0) {
    const named = standing.slice(0, 5).map((order) => orderReferenceOf({ id: order.id }));
    const more = standing.length > named.length ? ` and ${standing.length - named.length} more` : "";
    clauses.push(
      input.audience === "admin"
        ? `The wallet entry that reverses the seller's debit does not cover it for ${ordersWord(standing.length)} (${named.join(", ")}${more}), so the wallet still shows the debit and a person has to settle it: the repair sweep does not derive chargeback credits.`
        : "The wallet entry that reverses the seller's debit does not cover it, so the wallet still shows the debit. Nothing is needed from you.",
    );
  }
  if (nothingRecorded > 0) {
    clauses.push(
      input.audience === "admin"
        ? `No chargeback debit is recorded on the wallet for ${ordersWord(nothingRecorded)}, so there was nothing to reverse there.`
        : "No chargeback debit is recorded on the wallet, so there was nothing to reverse.",
    );
  }
  // An order list that is empty says only what the input supports: this notice covers no
  // order the handler reversed a debit for. It may not describe the wallet, because the
  // list is orders the handler skipped - a refunded or already-owed order was never synced,
  // and its rows were never read, so any sentence about what the wallet holds would be a
  // claim about a record nobody looked at.
  if (input.orders.length === 0) {
    clauses.push("No debit was reversed here for the orders this notice covers.");
  }
  return `${clauses.join(" ")}${tail}`;
};
