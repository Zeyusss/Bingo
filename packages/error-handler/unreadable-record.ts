// The sentence an unreadable row is answered with, in one place because two surfaces send it.
//
// Its own module rather than a line in generic-messages.ts: those four are the package's catch-all
// sentences for a failure it has nothing to say about, and this one says something specific. It is
// separate from error-middleware.ts for the other reason - that module imports express, and the
// seller's withdrawals panel renders this sentence too, so it has to be importable from a client
// component without dragging a server framework into the bundle.

/**
 * What a case read that could not convert a stored value answers.
 *
 * The generic sentence below is true everywhere and useful nowhere: it cannot name the field,
 * because the middleware does not know what the caller was reading. A case is the one place in
 * this tree where the reader can act, so the answer names the field, the value that is stored,
 * and what clears it.
 *
 * **The audience is not one.** `GET /cases/:orderId` is authenticated rather than admin-only - a
 * buyer and a seller read it too - and the unreadable-cases panel exists only on the admin's
 * dashboard. So the admin is told the two steps that clear it (repair the value in the database,
 * then record the repair in the panel) and a buyer or seller is told the half that is theirs:
 * this is ours to repair, and retrying will not clear it. A sentence that named the panel for
 * everyone would send a buyer to a screen they cannot open, which is the defect this row is
 * about, one audience over.
 *
 * **And the admin's sentence names the destination, not "this screen".** The route cannot know
 * which admin screen raised it: `GET /cases/:orderId` is called from the cases dashboard and from
 * the admin order page (`CaseRefundPanel`), and the panel is only on the first. "On this screen"
 * was true on the page it was written from and false on the other one - the same defect as the
 * buyer's, on the audience that can open the panel but is not standing in front of it. The
 * destination is true from both.
 *
 * **And the destination is named the way the sidebar names it.** The entry at `/dashboard/cases`
 * is labelled "Cases to decide" (`apps/admin-ui/src/app/shared/components/sidebar/index.tsx`), so
 * a sentence saying "the cases dashboard" names the place in our words rather than in the words on
 * the reader's screen - one step short of the fix, since the whole point is that the reader can
 * look up and see it. The label is the destination; our name for the module is not.
 *
 * **The panel does not repair the data**, and neither branch may say it does: `recordCaseRepair`
 * re-reads the document and refuses while it still does not convert. What it does is close the
 * incident once a person has fixed the value.
 *
 * No file path and no line number: those are Prisma's text for a developer, and the reader here
 * is deciding what to do about a case. The raw error keeps its place in the log, where the case id
 * pairs it with the row.
 */
export const caseUnreadableMessage = (input: {
  field: string;
  stored?: string | null;
  caseId?: string | null;
  audience?: "admin" | "reader";
}): string => {
  const subject = input.caseId ? `Case ${input.caseId}` : "A case on this page";
  const stored =
    input.stored === null || input.stored === undefined || input.stored === ""
      ? `its "${input.field}" is not a value this record can convert`
      : `its "${input.field}" holds "${input.stored}", which this record cannot convert`;
  // The default is the reader's sentence, not the admin's: an audience this function is not told
  // about must not be handed a control it may not have.
  if (input.audience === "admin") {
    return (
      `${subject} could not be read: ${stored}. It has to be repaired in the database, then recorded ` +
      "in the unreadable cases panel on the Cases to decide page in the dashboard. Retrying will " +
      "not clear it."
    );
  }
  return (
    `${subject} could not be read: ${stored}. This is ours to repair, not yours, and retrying ` +
    "will not clear it."
  );
};

/**
 * The sentence both unreadable-row branches send.
 *
 * One sentence, because the class is one class: a row on our side that the client cannot read or
 * convert, reached through a read or through a write, on any screen in any service. It has to be
 * true on both arms - a `findMany` that throws, and an `update` that throws with the change not
 * persisted - so it cannot promise the account is unchanged, which is what both arms used to say and
 * what was false on the write arm: a delete whose returning read fails has already happened.
 *
 * It is read by a buyer on a checkout, a seller on their withdrawals, and an operator in the admin
 * console, so it names nothing that belongs to one of them: no order, no balance, no case. What it
 * names is where their request stopped, because at that moment the reader wants to know what failed
 * and "this" tells them nothing.
 *
 * It says what can be said on both arms. The same sentence is sent for a read and for a write, and
 * on the write arm the write can have committed before its returning read threw: "what you asked
 * for did not go through" was a draft of this line and the reviewer refused it for that reason.
 * Staying silent about it was refused for the same reason in fewer words - on a write, silence reads
 * as "nothing happened", which is the claim that was false - so the first sentence says the request
 * stopped and may have gone through. "May" is the whole of what the middleware knows: it cannot see
 * which operation it is answering, so it cannot say whether anything was written. No case in the
 * tree separates the read arm from the write arm; that is the gap this wording is written around.
 *
 * It is short on purpose. An earlier rewrite of it ran to forty words and was measured on the three
 * surfaces it lands on: seven lines of red in a 294px checkout card at 390, eight lines on the admin
 * expiry screen, and one panel where it happened to read well. Length was the defect, and the
 * five-word beat that was added to manage it was machinery for a symptom, so both are gone.
 * Thirty words, two sentences and an action: that is the ceiling, and the five words that say a
 * write may have gone through are the last of the room the render showed on the buyer's card.
 *
 * What it keeps from every version before it: the dead end. "Retrying will not clear it" is the
 * most useful thing it says and the reason it exists - a seller who retries a broken row loses a
 * day - and the seller's withdrawals panel reads this text for that fact, so the wording of that
 * clause is load-bearing there. `wallet-dead-end-affordance.spec.tsx` is the case that notices when
 * it moves.
 *
 * The version this replaced said "so this could not be completed" and then "We cannot confirm what
 * changed on your account", which is a system reporting its own state in two voices.
 */
export const RECORD_UNREADABLE_MESSAGE =
  "Something on our side could not be read, so this request stopped and may have gone through. Retrying will not clear it. Contact support and say what you were doing.";
