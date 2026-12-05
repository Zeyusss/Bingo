// The refund queue's one judgement: why this order is on it.
//
// The list of orders is the server's; this is only the sentence an operator
// reads next to each one, kept out of the page so it can be tested without a
// browser. The provider's error string is shown underneath as the detail - it is
// what a person needs to act, but it is not the explanation.

export interface RefundQueueRow {
  id: string;
  status?: string | null;
  paymentMethod?: string | null;
  totalAmount?: number | null;
  refundStatus?: string | null;
  refundError?: string | null;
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

/** What is still owed back: the order total less what has already gone back. */
export function refundOutstanding(order: RefundQueueRow): number {
  const total = Number(order.totalAmount ?? 0);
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
