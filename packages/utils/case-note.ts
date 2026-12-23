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
  `The message on this request is shorter than ${CASE_NOTE_MIN_CHARS} characters, so it does not say what went wrong, and a case cannot open from it. Use the contact page and say what happened.`;

/**
 * The one thing a buyer can still do once their case is closed.
 *
 * The case page says the case is closed and that only an admin can reopen it, and the note route
 * refuses a closed case with its own sentence naming the same move. Both are true, and neither is a
 * next step until it says where to go: a buyer reading "only an admin can reopen it" has no route to
 * an admin, and the note field is deliberately absent on a closed case so the route's refusal is the
 * sentence they would meet - which they never reach, because the page never offers the field.
 *
 * The contact page is the channel that exists at every width, from every state, with no prior
 * relationship with the shop. The sentence asks for the only thing the buyer can supply - what has
 * changed - and promises nothing past that: whether to reopen is an admin's decision, and the buyer's
 * part ends at saying what happened.
 */
export const CASE_CLOSED_NEXT_MOVE =
  "If something has changed, say so on the contact page and an admin will decide whether to reopen it.";

/**
 * How much the "no payout was recorded" declaration has to say.
 *
 * The route's refusal has always asked for "a sentence", and the check behind it asked for three
 * characters - the same three the client used to enable the button. So "ok." recorded a declaration
 * on a row whose own label asks what was checked and why, and the next person opening that case read
 * a declaration with nothing in it.
 *
 * Twenty, which is the same number the buyer's note uses above and not an alias of it. The reasoning
 * is the same one - roughly three words in Arabic and four in English, enough to name where a person
 * looked and what they found ("no payout on Stripe" is 19, "Stripe shows no payout" is 23), and
 * short enough that an honest one-line answer is not refused for being brief - but a declaration
 * that a payout never left the account and a buyer's description of a broken parcel are two rules,
 * and they only happen to agree today. They stay separate so either can move alone: coupling them
 * would make a change to what a buyer must say silently change what an admin may declare.
 *
 * One number for both ends of this rule: the panel counts against it and the route refuses under it,
 * so the sentence the product prints and the check it enforces are one claim.
 */
export const PAYOUT_NOTE_MIN_CHARS = 20;

/** The route's refusal, and the sentence the panel's help text carries. */
export const PAYOUT_NOTE_TOO_SHORT =
  `Say in a sentence why no payout was recorded, in at least ${PAYOUT_NOTE_MIN_CHARS} characters, so the next person can see what was checked. Nothing was declared.`;

export const payoutNoteIsASentence = (note: string | null | undefined): boolean =>
  typeof note === "string" && note.trim().length >= PAYOUT_NOTE_MIN_CHARS;
