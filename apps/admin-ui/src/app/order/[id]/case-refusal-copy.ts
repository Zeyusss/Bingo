// What a refusal says on the case screen, given the code the server sent and the action it refused.
//
// The refusal that matters here is `WALLET_FIGURES_UNREADABLE`. The balance guard's sentence is written
// for the withdrawals page - it says the balance could not be read, that a retry will not clear it,
// that a record has to be repaired, and to contact support - and every one of those facts is still
// true on this screen. What it cannot know is what this screen was doing with the balance, and what
// the refusal means for the action the operator just took. So the added words say only that, and
// nothing else: restating the retry, the repair or the support route would put the one new fact in the
// middle of three the operator has already read.
//
// The code is in the sentence because the repair is found by it, and it is drawn as a token rather than
// as prose - `splitRefusalText` is where the text is divided so a render can do that, and it lives here
// rather than inside the component so the dividing itself can be cased.
//
// One action, because one action can raise it: the only calls that raise WALLET_FIGURES_UNREADABLE are
// in the reopen handler. A close sentence existed for a day and was removed - a guard that cannot fire
// and would explain the wrong thing if it did reads in a diff as coverage. It comes back with the case
// that proves close can reach it.
export type CaseAction = "reopen";

/** The codes this screen has words for. */
export const CASE_REFUSAL_CODES = ["WALLET_FIGURES_UNREADABLE"] as const;

type RefusalWords = Readonly<{
  /** What this screen was doing, and what the refusal means for the action. */
  body: string;
  /** The instruction to quote the code. Only added when the server's own sentence does not already
   * name it - a code twice in one paragraph is a paragraph an operator reads twice. */
  quote: string;
}>;

const CASE_SENTENCE: Record<string, Partial<Record<CaseAction, RefusalWords>>> = {
  WALLET_FIGURES_UNREADABLE: {
    reopen: {
      body:
        "This screen reads the shop's balance to work out what re-holding the order would take back, so the case was not reopened and nothing was changed.",
      quote: "Quote WALLET_FIGURES_UNREADABLE when you report it.",
    },
  },
};

/**
 * The refusal as this screen should say it.
 *
 * A code with no case words for this action comes back exactly as the server sent it: the screen does
 * not invent words for a refusal it does not understand, and the caller's own fallback stays the
 * caller's. The quote is suppressed on the code rather than on the sentence, because the server's
 * message may name the code in a sentence of its own and the repeat is what reads badly.
 */
export const caseRefusalCopy = (
  message: string,
  code: string | null | undefined,
  action: CaseAction
): string => {
  const words = code ? CASE_SENTENCE[code]?.[action] : undefined;
  if (!words) return message;
  const added = [words.body, code && message.includes(code) ? null : words.quote]
    .filter((piece): piece is string => Boolean(piece))
    .filter((piece) => !message.includes(piece));
  if (added.length === 0) return message;
  return `${message} ${added.join(" ")}`;
};

/**
 * A character that could be part of a longer identifier, so a match beside it is not a whole token.
 *
 * This is the code's own alphabet, not a general word boundary, and the difference is deliberate: a
 * lowercase character touching the code counts as a boundary, so `WALLET_FIGURES_UNREADABLEv2` still
 * tokenizes the code and leaves "v2" in the prose. Widening the class to lowercase would refuse the
 * token whenever a code is followed immediately by a lowercase word with no separator, and a missing
 * space is likelier than a lowercase suffix on an uppercase code. Read it as the alphabet, not as a
 * boundary, and it will not need "fixing".
 */
const IDENTIFIER_CHARACTER = /[A-Z0-9_]/;

const isBoundary = (character: string): boolean =>
  character === "" || !IDENTIFIER_CHARACTER.test(character);

/**
 * Where a code sits in the message as a whole token, or -1 when it does not.
 *
 * Both sides are checked, not just the trailing one. A server that sends
 * `WALLET_FIGURES_UNREADABLE_V2` must not get the `_V2` left as prose glued to a token, and one that
 * sends `NOT_WALLET_FIGURES_UNREADABLE` must not have the prefix left in the prose with the rest
 * tokenized - either way the token names a code that does not exist and an operator quotes it.
 *
 * It searches forward past a rejected match rather than giving up: a message that mentions a longer
 * identifier first and a clean code later has a code worth drawing, and a miss is worse than a wrong
 * token here - a wrong token invites a copy, a miss silently drops the code the operator needs.
 */
const codeAt = (message: string, code: string): number => {
  for (let from = 0; ; ) {
    const at = message.indexOf(code, from);
    if (at === -1) return -1;
    const before = at === 0 ? "" : message.charAt(at - 1);
    const after = message.charAt(at + code.length);
    if (isBoundary(before) && isBoundary(after)) return at;
    // `at + 1`, not `at`. Advancing is what makes this loop terminate, and a regression to `at` here
    // does not fail a case - it hangs, because the spin is synchronous and a test runner's timeout
    // cannot interrupt it. Measured: a run with `from = at` sat until it was killed. So no case can
    // catch that, and this comment is the only guard the property has.
    from = at + 1;
  }
};

/** The code this message names as a whole token, if it names one this screen knows. */
export const refusalCodeOf = (message: string): string | null =>
  CASE_REFUSAL_CODES.find((code) => codeAt(message, code) !== -1) ?? null;

export type RefusalParts = Readonly<{ before: string; code: string; after: string }>;

/**
 * The message in three parts, so a render can draw the middle one as a token.
 *
 * Null when there is no code to draw. `before + code + after` is the message byte for byte, which is
 * the property the render depends on and the property a case holds.
 */
export const splitRefusalText = (message: string): RefusalParts | null => {
  for (const code of CASE_REFUSAL_CODES) {
    const at = codeAt(message, code);
    if (at === -1) continue;
    return { before: message.slice(0, at), code, after: message.slice(at + code.length) };
  }
  return null;
};
