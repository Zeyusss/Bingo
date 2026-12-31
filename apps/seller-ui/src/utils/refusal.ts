/**
 * One reading of a refused answer, for every seller surface that has to say what happened.
 *
 * The page that shows the seller their money had the only copy of this, and the pages beside it had
 * their own: a raw `err?.response?.data?.message || "…Try again in a moment."` in five files. The two
 * facts this module exists for are the ones a retry cannot clear - `WALLET_FIGURES_UNREADABLE` from
 * the balance's own guard and `RECORD_UNREADABLE` from the shared error middleware's Prisma branch -
 * and every raw reader answered a dead end with a retry prompt, because a fallback written for a
 * transient failure is the only sentence it has.
 *
 * It lives beside `error-toast.ts` and not in a page: `error-toast` has to import it, and a page must
 * not be in that dependency chain.
 */
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

/**
 * Ten minutes, and it is a cap rather than a preference.
 *
 * A `Retry-After` is a server's number, and the one that produced this read "Retry after
 * 253987990 seconds" with the button disabled for eight years. Ten minutes is longer than any
 * limiter window this gateway sets, and a click after it is answered with a fresh refusal rather
 * than with the thing the seller wanted.
 */
export const MAX_RETRY_WAIT_SECONDS = 600;

/** Codes whose failure a retry cannot clear, because the data behind them is what is broken. */
export const DEAD_END_CODES = new Set(["WALLET_FIGURES_UNREADABLE", "RECORD_UNREADABLE"]);

/** The one predicate both readers share: a code a retry cannot clear. */
export const isDeadEnd = (code: string | null): boolean => code !== null && DEAD_END_CODES.has(code);

/**
 * When a refusal's retry window ends, from its header and the moment the failure happened.
 *
 * The deadline is a property of the failure and not of the render: measured, a page that printed
 * "Try again in 30 seconds" printed 27 three seconds later and then 30 again after an unmount and
 * remount with the same cached error, because the deadline was re-derived from the clock on each
 * mount. Both time inputs are arguments for that reason.
 */
export const retryDeadlineOf = (header: unknown, at: number): number | null => {
  const raw = typeof header === "number" ? String(header) : typeof header === "string" ? header.trim() : "";
  if (!raw) return null;
  // Delta-seconds: the whole string has to be the number. "2" is two seconds; "2, 3" is not.
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (seconds <= 0) return null;
    return at + Math.min(seconds, MAX_RETRY_WAIT_SECONDS) * 1000;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(parsed, at + MAX_RETRY_WAIT_SECONDS * 1000);
};

/**
 * The seconds left on a deadline, or null when there is no deadline at all.
 *
 * The equivalence this exists for: a deadline in the past and no deadline both leave the seller
 * un-held, and they are not the same fact - a past deadline is a wait that has been served (0
 * seconds, no countdown, control live), and null is a refusal that never had a window. A malformed
 * header can therefore only ever shorten a wait: it can turn a window into a past instant, and the
 * worst it does is offer the retry at once.
 */
export const waitSecondsOf = (deadline: number | null, now: number): number | null =>
  deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000));

export type Refusal = {
  message: string;
  code: string | null;
  deadEnd: boolean;
  /** Whether the refusal carried a sentence of its own, which decides who wrote the words. */
  hasOwnMessage: boolean;
  retryDeadline: number | null;
};

/**
 * A refusal, read once.
 *
 * `message` is empty rather than a sentence of this module's own: the card is gated on whether the
 * words came from the server or from the package's dead-end constant, so a fallback here would be a
 * string nothing printed - and a comment claiming it printed for both states was how that stayed
 * invisible on the page this was lifted out of.
 */
export const readRefusal = (error: unknown, failedAt: number): Refusal | null => {
  if (!error) return null;
  const response = (error as any)?.response;
  const body = response?.data ?? {};
  const ownMessage =
    typeof body?.message === "string" && body.message.trim() ? body.message.trim() : null;
  const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : null;
  const headers = response?.headers;
  const header =
    headers?.["retry-after"] ??
    headers?.["Retry-After"] ??
    (typeof headers?.get === "function" ? headers.get("retry-after") : null);
  return {
    message: ownMessage ?? "",
    code,
    deadEnd: isDeadEnd(code),
    hasOwnMessage: ownMessage !== null,
    retryDeadline: retryDeadlineOf(header, failedAt),
  };
};

/**
 * What the seller should tell support, per dead-end code.
 *
 * The sentence used to be one fixed line naming the balance, and the refusal can come from any of
 * the reads a page makes. A corrupt destinations row therefore told the seller their balance could
 * not be priced, which was false and sent them to support with the wrong fault. The reason travels
 * with the code.
 */
export const deadEndReasonOf = (code: string | null): string => {
  switch (code) {
    case "WALLET_FIGURES_UNREADABLE":
      return "your balance could not be priced";
    case "RECORD_UNREADABLE":
      // The middleware's own wording, and true of every read: something on our side could not be
      // read. It deliberately does not name the balance, because the balance may be fine.
      return "something on our side could not be read";
    default:
      return "something on our side could not be read";
  }
};

/**
 * The sentence for a failure on a surface that shows no wait.
 *
 * Deliberately NOT built on `readRefusal` with a `Date.now()`: a surface that shows no countdown has
 * no failure timestamp, and inventing one puts a time input where nothing reads it. Both functions
 * read the same `DEAD_END_CODES` and the same `RECORD_UNREADABLE_MESSAGE`, so the decision is one
 * predicate with one sentence, and `readRefusal` is that predicate plus the time term.
 *
 * The server's own sentence wins when it sent one. When it did not - a body lost in transport, or a
 * refusal that wrote none - the code still decides: a dead end prints the package's sentence, which
 * says the request may have gone through and that retrying will not clear it, rather than the retry
 * prompt a raw reader prints for every failure.
 */
export const refusalSentenceOf = (error: unknown, fallback: string): string => {
  const body = (error as any)?.response?.data ?? {};
  const own = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : null;
  if (own) return own;
  const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : null;
  return isDeadEnd(code) ? RECORD_UNREADABLE_MESSAGE : fallback;
};
