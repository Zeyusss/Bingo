/**
 * Whether the interceptor has already shown the seller a toast for this answer, and what a page
 * should say when it has not.
 *
 * The 429 branch in `axiosInstance.tsx` is the one place that toasts an answer the caller cannot
 * see, and the pages that catch their own failures toast `response.data.message` themselves. So
 * one refused request put the same sentence on screen twice: once from the interceptor, once from
 * the page that caught it, which had no way to tell it had already been said. Row 1850 fixed the
 * earlier half of this - a generic "Server is busy" beside the route's precise sentence - so what
 * was left was the same sentence twice rather than two different ones.
 *
 * The marker lives in its own module rather than beside the interceptor because a page spec mocks
 * `axiosInstance` wholesale; a page that imports a helper from there gets `undefined` in every
 * such spec, which is a failure in the tests rather than in the product.
 */

import { toast } from "react-hot-toast";
import { isGenericServerMessage } from "@packages/error-handler/generic-messages";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import { DEAD_END_CODES } from "apps/seller-ui/src/utils/refusal";

/** The property the interceptor sets on an answer it has toasted. */
const TOASTED = "__sellerToastShown";

/** Called by the interceptor when it shows a toast for a failed answer. */
export const markToastShown = (error: unknown): void => {
  if (error && typeof error === "object") (error as any)[TOASTED] = true;
};

/** Whether the interceptor has already toasted this answer. */
export const toastAlreadyShown = (error: unknown): boolean =>
  Boolean(error && typeof error === "object" && (error as any)[TOASTED]);

/**
 * The sentence a page should toast for a failed request, or null when one is already on screen.
 *
 * The route's own sentence when it wrote one, the caller's fallback when it did not, and null
 * when the interceptor already toasted this answer.
 *
 * A sentence here is the same one the interceptor would show: a non-blank string that is not one
 * of the error-handler package's own catch-alls. That second half matters because the interceptor
 * does not always get first refusal - its 5xx window shows one toast per eight seconds and marks
 * only the answer it toasted, so a second 5xx inside the window reaches a page with the log line
 * ("Internal Server Error") still on it. Without this predicate that page toasted the log line
 * itself, which is the page-level half of the defect #1587 fixed in the interceptor.
 */
export const errorToastText = (error: any, fallback: string): string | null => {
  if (toastAlreadyShown(error)) return null;
  const message = error?.response?.data?.message;
  if (typeof message === "string") {
    const sentence = message.trim();
    if (sentence && !isGenericServerMessage(sentence)) return sentence;
  }
  // A DEAD END MUST NOT FALL BACK TO A RETRY PROMPT. Every money surface's fallback says "Try again
  // in a moment", and a retry is the one action a dead end cannot clear - the code says the data
  // behind the request is what is broken. So a refusal that named a dead end but carried no usable
  // sentence answers with the package's sentence instead of the caller's fallback. The server's own
  // sentence still wins above this: this branch only decides what happens when there is none.
  //
  // The branch sits below the message check rather than inside it because a body with no message at
  // all is exactly the shape it exists for, and an early return on `typeof message !== "string"`
  // would answer that shape with the fallback before reaching here.
  const code = error?.response?.data?.code;
  if (typeof code === "string" && DEAD_END_CODES.has(code.trim())) return RECORD_UNREADABLE_MESSAGE;
  return fallback;
};

/**
 * Toast a failed answer once, whoever owns it.
 *
 * A page that catches its own failure wants the route's sentence when the route wrote one, its
 * own line when it did not, and silence when the interceptor has already shown that same
 * answer. That is errorToastText plus a toast, and it is the same three lines in every page -
 * so it is written once here rather than copied into each of them, where one copy would
 * eventually drift back to `toast.error(error.response.data.message)` and stack a second
 * message under the interceptor's.
 */
export const toastErrorOnce = (error: unknown, fallback: string): void => {
  const sentence = errorToastText(error, fallback);
  if (sentence) toast.error(sentence);
};
