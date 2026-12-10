/**
 * How much a buyer has to say before a message to the seller, or a case opened on it,
 * counts as a description of the problem.
 *
 * It was five characters, which "باظ" and "bad" both clear: the seller reads a request
 * that says nothing and has no way to answer it, and an admin opening a case on it has no
 * more to go on than the buyer's order. Twenty is roughly three words in Arabic and four
 * in English - enough to name what is wrong and where it is ("الشاشة مكسورة من فوق"),
 * and short enough that an honest one-line answer is not refused for being brief. A
 * longer bar starts refusing people whose answer is complete but terse, which is a
 * different failure and a worse one: they cannot get help at all.
 *
 * One number for both ends. The ask form counts against it, the ask route refuses under
 * it, and the case-open route refuses to open a case on a request that does not meet it,
 * so the screen and the two routes cannot disagree about what a usable note is.
 */
export const CASE_NOTE_MIN_CHARS = 20;

/** The buyer's sentence for a note that is too short, used by the form and the routes. */
export const CASE_NOTE_TOO_SHORT =
  `Say what happened in at least ${CASE_NOTE_MIN_CHARS} characters, so the seller can answer without asking you first.`;

/** The same fact, for the case-open route: the request already on file is too thin. */
export const CASE_NOTE_TOO_SHORT_TO_OPEN =
  `The message on this request is shorter than ${CASE_NOTE_MIN_CHARS} characters, so it does not say what went wrong, and a case cannot open from it. Message the seller again and say what happened.`;
