// What the gateway itself tells a person, when it refuses a request before a service sees it.
//
// The gateway is the edge: these three answers are written here rather than by the service
// behind it, and a buyer can reach all three on a money route - a checkout body that will not
// parse, one that is too large, and an error the gateway did not expect. They follow the same
// rule as the order service's money refusals: what happened, what did not change, what to do
// next, and none of our objects' names.
//
// One difference the sentences have to carry, because it is the failure mode a better-sounding
// sentence would hide. `express.json` is mounted above every route mount (`main.ts:196`), and the
// only mount above it is the Stripe webhook, which takes raw bytes. So a body-parser refusal
// means no handler ran and the request was not acted on, and the first two sentences say that.
// The catch-all at the bottom of the same file is reached only by an error thrown in gateway code,
// because every proxy mount answers its own upstream failures, so it can say nothing was done.
//
// Kept out of `main.ts` so the words can be read and checked without booting a server, which is
// what lets the money-refusal case cover them with the same ban it applies to the module.
export const EDGE_REFUSALS = {
  /**
   * The body could not be parsed. Nothing downstream ran.
   *
   * This is the one arm of the three that cannot name a control: the gateway refuses before it
   * knows which page asked, and the apps behind it share no control to point at. What it can
   * name is the action the reader just took, which is the control that exists on every one of
   * those pages. "Reload the page" was not that: a reload re-renders the page that built the
   * body and builds the same body again, so it changed nothing in the state that produced this.
   */
  bodyUnreadable:
    "We could not read this request, so nothing was done with it. Try that again.",
  /**
   * The body was over the parser's limit. Same arm as above with a different cause, and the one
   * next step that is true for the shapes that reach it is about the attachment.
   */
  bodyTooLarge:
    "This request was too large, so none of it was acted on. If you attached a file, send a smaller one and try again.",
  /**
   * An error the gateway did not expect, thrown in gateway code before any upstream call: every
   * proxy mount carries a `proxyErrorHandler` (makeProxyOptions sets one, and the webhook mount
   * has its own), so a failure that reached a service answers 502 or 504 from proxy-errors.ts
   * instead of arriving here. What is left is a limiter, cors, or a synchronous bug - none of
   * which has sent anything anywhere. So this arm can say nothing was done, and it does.
   *
   * That claim rests on every mount keeping its proxyErrorHandler, which
   * tests/unit/gateway-mount-error-handler.spec.ts holds.
   */
  unhandled:
    "Something went wrong on our side before this request went anywhere, so nothing was done with it. Try again in a moment.",
} as const;
