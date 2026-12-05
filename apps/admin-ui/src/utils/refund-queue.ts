// The refund queue's one judgement: why this order is on it.
//
// The list of orders is the server's; this is only the sentence an operator
// reads next to each one, kept out of the page so it can be tested without a
// browser. The order's own refundNote is shown underneath as the detail - it is
// what a person needs to act, but it is not the explanation. There is no
// refundError on an order; that field belongs to a case.

export interface RefundQueueRow {
  id: string;
  status?: string | null;
  paymentMethod?: string | null;
  total?: number | null;
  refundStatus?: string | null;
  refundNote?: string | null;
  refundOwedMinor?: number | null;
  refundAttempts?: number | null;
  refundLastAttemptAt?: string | null;
  refundedMinor?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  user?: { id?: string | null; name?: string | null; email?: string | null } | null;
  shop?: { id?: string | null; name?: string | null } | null;
}

/** Why a refund needs a person, in words that say what has to happen. */
export function refundReason(order: RefundQueueRow): string {
  switch (order.refundStatus) {
    case "manual_pending":
      return "A hand refund was started and has not been finished. Finish it, or record where the money went.";
    case "manual":
      return "The payment provider could not send this refund, so it has to be sent by hand.";
    case "pending": {
      const attempts = Number(order.refundAttempts ?? 0);
      return `Automatic retries have not settled this refund after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}. It needs a person now.`;
    }
    default:
      return "This order has a refund that needs a person.";
  }
}

/**
 * What a person still has to send.
 *
 * refundOwedMinor is the answer: every path that commits a refund writes the
 * whole order total into refundedMinor as a reservation, so total minus
 * refundedMinor read zero on exactly the rows this queue holds. The subtraction
 * stays as the fallback for a row written before refundOwedMinor existed, and
 * it is only trusted when it is positive.
 */
export function refundOutstanding(order: RefundQueueRow): number {
  const owed = Number(order.refundOwedMinor);
  if (Number.isFinite(owed) && owed > 0) return owed / 100;
  const total = Number(order.total ?? 0);
  const refunded = Number(order.refundedMinor ?? 0) / 100;
  const outstanding = total - refunded;
  return outstanding > 0 ? outstanding : 0;
}

/** "3 days ago", "just now": how long the money has been waiting. */
export function waitedFor(since?: string | null): string {
  if (!since) return "not attempted yet";
  const at = new Date(since).getTime();
  if (!Number.isFinite(at)) return "not attempted yet";
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}
