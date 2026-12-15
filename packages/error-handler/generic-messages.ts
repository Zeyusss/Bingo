// The sentences this package writes for a failure it has nothing specific to say about.
//
// A client that shows the server's own message when a route wrote one for the person has
// to be able to tell that from one of these. "Internal Server Error" is true and it is
// log-speak: a seller who reads it has lost the retry advice the client's own line carries.
// The package owns these sentences, so it owns the question "is this one of mine". Nothing
// else spells them: the middleware and the class defaults in ./index import the constants,
// so a new generic sentence is added here and joins the predicate in the same edit.
//
// Scope: the 5xx generics only, which are the ones a client toasts on a >= 500. The
// package's 4xx generics (Bad request, Not found and the rest) are not listed, because no
// toast replaces a 4xx sentence. RateLimitError's default is not listed either: a 429
// establishes a rate limit and its own sentence says exactly that, so it is the honest
// thing to show, and replacing it with the client's busy-server lines would invent a cause.
export const INTERNAL_SERVER_ERROR_MESSAGE = "Internal Server Error";
export const INTERNAL_SERVER_ERROR_DEFAULT = "Internal server error";
export const DATABASE_ERROR_DEFAULT = "Database error";
export const SERVICE_UNAVAILABLE_DEFAULT = "Service unavailable";

const GENERIC_MESSAGES: ReadonlySet<string> = new Set([
  INTERNAL_SERVER_ERROR_MESSAGE,
  INTERNAL_SERVER_ERROR_DEFAULT,
  DATABASE_ERROR_DEFAULT,
  SERVICE_UNAVAILABLE_DEFAULT,
]);

// Exact match, on purpose: a case-insensitive or substring match on these words would
// one day swallow a real sentence that happens to contain one of them.
export const isGenericServerMessage = (message: unknown): boolean =>
  typeof message === "string" && GENERIC_MESSAGES.has(message.trim());

// The same failures named as a code rather than as a sentence, and they are here for the same
// reason the sentences are: a reader has to be able to tell the package's own non-answer from
// something a route decided. `INTERNAL_SERVER_ERROR` is written as a code today
// (apps/product-service/src/controllers/abandoned-cart.ts), and the three names cover the four
// sentences above - the two internal ones are the same failure spelled two ways.
//
// The prose rule already exempted the catch-alls and the code rule did not, which made the same
// non-answer a decision when it arrived in the other field: a GET answering this code would be
// final and invisible to the breaker, so the reader got a generic message with a dead end and the
// breaker never learned the service was failing.
const GENERIC_CODES: ReadonlySet<string> = new Set([
  "INTERNAL_SERVER_ERROR",
  "DATABASE_ERROR",
  "SERVICE_UNAVAILABLE",
]);

// Exact match for the same reason as the sentences, and case-sensitive: a code is written by the
// code that answers, not typed by a person.
export const isGenericServerCode = (code: unknown): boolean =>
  typeof code === "string" && GENERIC_CODES.has(code.trim());

// The sentence a failed answer carries for the person, or null when it carries none: a body
// message that is a non-blank string and is not one of the package's own catch-alls. A client
// that toasts a 5xx shows this when it is there and its own line when it is not. Only a string
// counts, so a body whose message is an object, a number or absent falls back rather than
// printing "[object Object]".
export const routeSentenceOf = (error: unknown): string | null => {
  const message = (error as { response?: { data?: { message?: unknown } } } | null | undefined)
    ?.response?.data?.message;
  if (typeof message !== "string") return null;
  const trimmed = message.trim();
  return trimmed && !isGenericServerMessage(trimmed) ? trimmed : null;
};
