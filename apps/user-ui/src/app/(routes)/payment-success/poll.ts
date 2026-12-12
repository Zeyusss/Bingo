import type { View } from './view';

// How the page looks again for an unsettled payment, and what a refused look means.
//
// The page used to look every five seconds, twelve times. Every look is a buyer
// read against /order/api/get-user-orders, which carries a per-account limiter of
// sixty a minute keyed on the buyer's own id - the same bucket every other read on
// this page draws from. A slow settle that ran all twelve left the buyer one page
// load away from rate-limiting themselves out of their own order list, at the
// moment the payment was in doubt and the page was the only thing telling them
// anything.
//
// What the settle needs is a window, not a count: the webhook can commit after the
// redirect, so one look is not enough and the page has to keep asking for about a
// minute. Spacing the looks out keeps that minute and asks about half as often.
//
// The window costs eight requests, not seven, and the extra one is not from here:
// the page mounts twice on first paint, because the root provider swaps its children
// from a bare fragment to the WebSocket wrapper once useUser resolves
// (providers.tsx, ProvidersWithWebSocket), and a different element type at that
// position remounts the subtree. So the immediate look is sent by both mounts and
// only the six spaced ones come from the second. Counting looks in this file will
// always be one short of what the network sees.

/** The waits between looks, in order. The first look is immediate and is not here. */
export const LOOK_DELAYS_MS = [2000, 3000, 5000, 8000, 12000, 20000] as const;

/** What a whole window is worth: the immediate look, then one per delay. */
export const MAX_LOOKS = LOOK_DELAYS_MS.length + 1;

/**
 * How many refusals in a row end the window early.
 *
 * A refusal is not the settle taking its time, it is the server saying it will not
 * answer now - and a refused request still counts against the buyer's allowance, so
 * asking again before the wait it named is the one thing the page must not do. Two
 * is enough to tell a busy page from a limit that will not lift inside this window:
 * the second refusal keeps the page saying it is checking, and hands the next move
 * to the buyer's Check again button.
 */
export const MAX_REFUSALS = 2;

/**
 * The wait before the next look, or null when the window is spent.
 *
 * `retryAfterSeconds` is the server's own answer when it refused a look: it never
 * shortens the schedule, and when it is longer than the planned wait it wins,
 * because asking before the server said it would answer spends another refusal.
 */
export const nextLookDelayMs = (
  looksSoFar: number,
  retryAfterSeconds?: number | null,
  refusals = 0,
): number | null => {
  if (refusals >= MAX_REFUSALS) return null;
  const index = Math.max(0, looksSoFar - 1);
  if (index >= LOOK_DELAYS_MS.length) return null;
  const planned = LOOK_DELAYS_MS[index];
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    return Math.max(planned, Math.round(retryAfterSeconds * 1000));
  }
  return planned;
};

/**
 * The view after a look that did not answer.
 *
 * A look that failed is evidence about the look, never about the payment: a
 * refusal, a 500 and a dropped connection all leave the page knowing nothing about
 * whether money moved, so none of them may say "we could not confirm this payment"
 * - the buyer reads that as a verdict on their money. While the window has looks
 * left the page keeps saying it is checking; when the window is spent and the
 * latest look has no usable answer, it says that instead, and says only that. It
 * says it about the latest look, not about the window: a page that read the order
 * successfully earlier and then lost an answer still had that earlier read.
 *
 * A settled screen is never walked backwards, whatever arrives late.
 */
export const viewAfterFailedLook = (
  previous: View,
  options: { windowSpent: boolean } = { windowSpent: false },
): View => {
  if (previous === 'success' || previous === 'unconfirmed' || previous === 'unknown') {
    return previous;
  }
  return options.windowSpent ? 'unknown' : 'processing';
};
