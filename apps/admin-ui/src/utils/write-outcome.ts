/**
 * What a failed write says when the client has no evidence about whether it landed.
 *
 * Every API response carries a message - the middleware sends its unreadable-record sentence or
 * its internal-error one - so a caller's `err.response.data.message || fallback` fallback only
 * runs when there is NO response at all: a network failure, a timeout, or a body from something
 * that is not this API. That is exactly the case where the client cannot know, and where the write
 * may have committed with the reply lost.
 *
 * "Nothing was changed" was therefore the one claim these paths could not support, and it
 * contradicted the error handler's own sentence, which says a failed request "stopped and may have
 * gone through". Two opposite claims about the same unknown, in one tree.
 *
 * The read sentences that say "Nothing has been changed" are a different case and stay: a read that
 * failed wrote nothing, so the absence claim has its evidence.
 */
export const CONFIRM_UNKNOWN_MESSAGE =
  "We could not confirm this was recorded. Reload and check before trying again.";

/** A refresh that failed after the write returned. The write is not in doubt; the list is. */
export const REFRESH_AFTER_WRITE_MESSAGE =
  "That was recorded, but the list could not be refreshed. Reload to see it.";
