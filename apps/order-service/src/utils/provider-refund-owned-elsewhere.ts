// A provider refund that meets a row whose refund someone else already owns.
//
// Four provider-side closes claim an order before writing a refund record on it, and the
// claim is what makes the write safe: it is the only thing standing between a row a case or a
// person is holding and a close that would write the provider's whole-payment figure over it.
//
// The replaced-session claim and its reclaim were given the refusal in #2313. The two closes
// that end a session the buyer never received - the seller-unavailable close and the
// completion-refused close - kept a claim that matched on id and status alone, so a row that
// already carried a record was claimed and a fresh record written over it: the owed figure and
// the note a case held were cleared, and the row then said the whole order went back. Both
// carry the refusal now.
//
// A refusal on its own would be silent, and silence is the defect wearing the fix's clothes:
// the provider has moved the money, the row carries someone else's record, the claim is lost,
// and the close walks away. So every arm that yields leaves the provider's refund on the
// order's log, naming the arm that yielded.
//
// The two closes that end a session the buyer never received do NOT write a note, and the reason
// is narrower than it looks: each refuses a row a case or a person owns earlier, before the provider
// is asked - the seller-unavailable door through `refuseRefundOverMoneyOnRecord` ahead of its own
// processRefund, the completion-refused path through the `hasRefundOnRecord` read over the session's
// orders - so a case's record never reaches their claim, and a branch that noted one there could
// never fire. Measured: with the assertion in place, the note was called on none of the nine rows
// that carry a record across the two specs. Their refusal is made audible by the gate that returns:
// the order ids are logged and an admin is notified. See the row on the replaced-session arms for
// whether the same is true of these two.
//
// What does reach those claims is the record this same handler wrote. `recordRefundObligation` runs
// before the send and marks every row it claims pending, and the close runs in the same handler, so
// a claim that refused every record refused its own obligation and the session then refunded without
// closing. That is why the claim takes an identity, and why the arm below exists: without it the two
// paragraphs above would read as though no record ever reaches these claims, which stopped being
// true the moment the obligation was written first.
import type { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { unset } from "@packages/libs/mongo/unset";
import { orderTotalMinor, type RefundWriterIdentity } from "./order-refund-record";
import { recordOrderEventOnly, type OrderEventInput } from "./order-events";

// The provider-side close claims a row that carries no refund record at all.
//
// Not a list of states it refuses: `refundStatus` is a free String on this collection, so a
// `notIn` over it is an allowlist for the thing it is meant to refuse, and every value nobody
// thought of - `manual`, `manual_settled`, or a status added next month - becomes a permission.
// Measured against a replica set with the old shape, `manual`, `manual_settled`, `pending`,
// unset and an invented value all came back claimed, so the close overwrote rows in the very
// states it exists to protect. The inverted test cannot fail open: any recorded status, known
// or not, means a writer owns this row's refund, and this close records its fact on the log
// instead of writing over it.
//
// `unset` is the shared filter for an optional column on this collection, because Prisma does
// not match `{ refundStatus: null }` against a field that was never written.
//
// The one exception is the record this run wrote itself. `recordRefundObligation` marks every row
// it claims pending before the send, and the close that follows the send runs in the same handler:
// a claim that refuses every record refuses its own obligation, and the session then refunds
// without closing. So the claim takes the identity that obligation minted, and accepts a pending
// record only when that identity is the one on the row. An earlier attempt's pending record
// carries an earlier identity and is refused, and a case's record is refused in every shape - the
// identity is what separates "I wrote this" from "someone wrote this", which `refundStatus` alone
// cannot do. `writtenBy` is a `RefundWriterIdentity`, which only `recordRefundObligation` can mint:
// the brand has no exported symbol, so a string read from a row, an event or another function's
// argument does not compile here. Until row 3813 that rule was this paragraph and nothing else.
export const providerCloseNeedsNoRefundRecord = (
  writtenBy?: RefundWriterIdentity | null,
): Record<string, any> => {
  const noRecord = unset("refundStatus");
  if (!writtenBy) return noRecord;
  return { OR: [...(noRecord as any).OR, { refundStatus: "pending", refundWriterId: writtenBy }] };
};

/** Does this order carry a refund record this close must not write over? */
export const orderCarriesARefundRecord = (order: any): boolean => {
  const status = order?.refundStatus ?? null;
  return status !== null && status !== undefined && String(status).trim() !== "";
};

/** The provider-side closes that can yield a row to a refund record someone else owns. */
export type ProviderCloseArm = "replaced-session" | "replaced-session-reclaim";

// What each arm's note says it was: the cause the close itself records, and the phrase that
// names the session the money went back for. Kept per arm rather than composed from the arm's
// spelling, because the two replaced-session arms share a cause and a phrase, and the two
// closes do not.
const ARM_COPY: Record<ProviderCloseArm, { cause: string; session: string }> = {
  "replaced-session": { cause: "session_replaced", session: "for this replaced session" },
  "replaced-session-reclaim": { cause: "session_replaced", session: "for this replaced session" },
};

/**
 * The note a provider-side close leaves when the row's refund belongs to someone else.
 *
 * The provider has already sent the money back - that is what brought the handler here - so the
 * close does not refuse the fact. It declines to write it over a figure a case or a person is
 * holding, and records the fact on the order's log instead. Three things travel with it because
 * reconciliation pairs them: the amount, the provider's refund id, and which arm yielded.
 */
export const providerRefundOwnedElsewhereNote = (input: {
  orderId: string;
  refunded: boolean;
  amountMinor: number;
  refundId: string | null;
  eventId: string;
  arm: ProviderCloseArm;
  from: string;
  refundStatusAsRead: string | null;
}): OrderEventInput => {
  const copy = ARM_COPY[input.arm];
  return {
    orderId: input.orderId,
    kind: input.refunded ? "refund_settled" : "refund_committed",
    actorType: "provider",
    discriminator: `stripe:${input.eventId}:${input.arm}-owned-elsewhere`,
    data: {
      amountMinor: input.amountMinor,
      refundId: input.refundId,
      from: input.from,
      cause: copy.cause,
      refundStatusAsRead: input.refundStatusAsRead,
      note:
        `Stripe refunded ${(input.amountMinor / 100).toFixed(2)} EGP ${copy.session} ` +
        `(refund ${input.refundId ?? "unknown"}), but this order's refund is ` +
        `${input.refundStatusAsRead ?? "unset"}, which a case or another writer owns. ` +
        `The row was left as it is and the provider's refund was recorded here instead.`,
    },
  };
};

/**
 * Record the provider's refund on the order's log, leaving the row's own refund fields alone.
 *
 * Deliberately not swallowed: the row was not written, so the retry that a failed append asks
 * for writes nothing twice - the discriminator names the provider event and the arm. A note
 * that is silently dropped is the same drift, one layer down.
 */
export const noteProviderRefundOwnedElsewhere = async (input: {
  order: any;
  refunded: boolean;
  refundId: string | null;
  eventId: string;
  arm: ProviderCloseArm;
}): Promise<void> => {
  const event = providerRefundOwnedElsewhereNote({
    orderId: input.order.id,
    refunded: input.refunded,
    amountMinor: orderTotalMinor(input.order.total),
    refundId: input.refundId,
    eventId: input.eventId,
    arm: input.arm,
    from: String(input.order.status ?? "unknown"),
    refundStatusAsRead: input.order.refundStatus ?? null,
  });
  await prisma.$transaction((tx: Prisma.TransactionClient) => recordOrderEventOnly(tx, event), {
    maxWait: 5000,
    timeout: 15000,
  });
};
