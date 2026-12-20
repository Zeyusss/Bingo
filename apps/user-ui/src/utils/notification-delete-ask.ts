/**
 * The question the buyer's "Delete All Read" asks, and the guard that decides whether it can be
 * asked at all.
 *
 * One function answers both, so the sentence and the disabled state cannot drift apart: the page
 * derives its guard as `readRowsAsk(readCount) !== null`, disables the button on that value and
 * returns from the handler on the same one, so there is one spelling of the guard and the sentence
 * the button asks is the sentence the click sends. The admin list's version keeps the same shape from the
 * other end - one number, read from the server, feeding the sentence and the button's guard -
 * because a sentence that promises a different set from the one the click removes is the defect
 * both screens had.
 *
 * The count is the server's, from the meta of the list read, counted with the delete's own
 * predicate. It is not the length of the filtered page: the button deletes every read row on the
 * account, and the page can be showing a filter that holds none of them.
 *
 * Whose rows: the route is scoped to `receiverId: req.user.id`, so the sentence says "from your
 * account" rather than naming a number of people. And the delete is a deleteMany, not a soft
 * delete, so the sentence says it cannot be undone.
 */
export const readRowsAsk = (readCount: number): string | null => {
  // Anything that is not a positive count means there is nothing the click could take, so there
  // is nothing to ask about. A missing or unreadable figure is one of those: asking "Delete 0 read
  // notifications?" would be a question with no act behind it.
  if (!Number.isFinite(readCount) || readCount <= 0) return null;
  const what = readCount === 1 ? "1 read notification" : `${readCount} read notifications`;
  return `Delete ${what} from your account? This cannot be undone.`;
};
