/**
 * What the page says when a delete was refused.
 *
 * The server answers the thirty-first withdrawal in a minute with a 429 and its own sentence:
 * "Too many messages withdrawn. Please wait a minute and try again.", plus `retryAfter` in seconds.
 * Both inboxes caught that failure and printed "Could not delete the message. Try again." - advice
 * to retry immediately, against a limiter that will refuse for the next minute - while the toast
 * above them already carried the wait. One refusal, two sentences, and the one nearest the message
 * was the one that could not tell the reader what to do.
 *
 * So the server's words win when it sent any: it is the only surface that knows the window, and its
 * sentence is the one the reader acts on. When the body carries no sentence but does carry
 * `retryAfter`, the wait is composed from that rather than dropped. The fallback stays for a
 * failure that is not a refusal - a network error says nothing about how long to wait, and a
 * sentence that invented a window would be the same defect in the other direction.
 */
const sentenceOf = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

export const deleteRefusalSentence = (error: unknown): string => {
  const response: any = (error as any)?.response;
  const named = sentenceOf(response?.data?.message);
  if (named) return named;

  const raw = Number(response?.data?.retryAfter ?? response?.headers?.["retry-after"]);
  if (Number.isFinite(raw) && raw > 0) {
    const minutes = Math.max(1, Math.ceil(raw / 60));
    return `Too many messages withdrawn. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  }

  return "Could not delete the message. Try again.";
};
