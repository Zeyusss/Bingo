/**
 * The unread count a notifications response answers with, or null when it does not answer.
 *
 * Four surfaces print this number as a claim about someone's inbox: the buyer's bell, the
 * buyer's profile, the seller's sidebar and the seller's dashboard. Three of them read
 * `meta?.unreadCount || 0`, which makes two different things look the same - a read that
 * answered "nothing is unread" and a read that did not answer at all. The second is not a
 * fact about the inbox, and a badge that quietly disappears, or a card that prints 0, says
 * it is.
 *
 * A number is an answer, including 0, and it is returned as one: zero is a fact and must
 * clear the badge. Anything else - a 200 with no meta, a count that is not a number, a
 * failed read that left no data - is null, and a caller that gets null renders no claim.
 */
export const unreadCountOf = (data: unknown): number | null => {
  const count = (data as { meta?: { unreadCount?: unknown } } | null | undefined)?.meta
    ?.unreadCount;
  return typeof count === "number" && Number.isFinite(count) ? count : null;
};
