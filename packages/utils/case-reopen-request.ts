/**
 * The buyer's one request to look at a decided case again.
 *
 * A decided case was the end of the road for the buyer: the decision stood, nothing in the app
 * offered a way back, and a parcel that turned up broken after the decision had nowhere to go but
 * a contact form. The shape the product owner approved on 1 January is deliberately narrow, and
 * each part of it is a rule here rather than a sentence on a screen:
 *
 * - **One request per case.** Not one per window, not one per decision - one. A refused request is
 *   spent: the admin has already read the buyer's new evidence and said no, and a door that reopens
 *   on the same evidence is a door the admin has to keep closing. Zeyad's words allow one, so this
 *   is one, and `ALREADY_REQUESTED` says so rather than quietly letting a second one through.
 * - **Seven days.** `REOPEN_REQUEST_WINDOW_DAYS`. Long enough for a buyer who travelled, short
 *   enough that the order's own records and the seller's ledger are still the same shape.
 * - **Evidence required.** A request with no words of its own is a second look with nothing new in
 *   it; `NOTE_REQUIRED` refuses it.
 * - **The admin decides.** This module answers whether the buyer may ask, never whether the case
 *   reopens: the reopen itself is the existing admin route with its own money refusals, and nothing
 *   here writes a decision.
 *
 * The window's start is the one place the rule is not simply "seven days from the decision". A case
 * can be decided while the parcel is still on its way - `not_received` is decided against a delivery
 * that has not arrived yet - and the evidence such a buyer has is the parcel itself, which cannot
 * arrive before `orders.estimatedDeliveryAt`. Starting the clock at the decision there would spend
 * the buyer's whole window on a delivery that was never due inside it, so the clock starts at
 * whichever is later: the decision, or the delivery date the case was decided against. That can only
 * ever extend a window, never shorten one, and it extends it for exactly the buyers who could not
 * have had the evidence yet.
 */

/** How long the buyer has, from the later of the decision and the delivery date it was decided against. */
export const REOPEN_REQUEST_WINDOW_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The two dates a window is measured from, and nothing else: the rule reads no case status. */
export type ReopenWindowInput = {
  decidedAt: Date | string | null | undefined;
  /** `orders.estimatedDeliveryAt` - the date the buyer was told to expect the parcel. */
  deliveryDueAt?: Date | string | null;
};

const asDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};

/**
 * When the buyer's window opens and closes, or null when there is no decision to measure from.
 *
 * The start is the later of the decision and the delivery date, and the end is that start plus the
 * window. A case decided after the parcel was due starts at the decision, which is the ordinary
 * case; a case decided while the parcel was still on its way starts at the delivery date, so the
 * buyer is not asked to produce evidence of a parcel nobody has seen.
 */
export const reopenWindowOf = (input: ReopenWindowInput): { startsAt: Date; endsAt: Date } | null => {
  const decidedAt = asDate(input.decidedAt);
  if (!decidedAt) return null;
  const due = asDate(input.deliveryDueAt);
  const startsAt = due && due.getTime() > decidedAt.getTime() ? due : decidedAt;
  return { startsAt, endsAt: new Date(startsAt.getTime() + REOPEN_REQUEST_WINDOW_DAYS * DAY_MS) };
};

/** Every reason a buyer cannot ask, in the fixed vocabulary the route answers with. */
export type ReopenRequestRefusal =
  | "CASE_NOT_DECIDED"
  | "WINDOW_NOT_OPEN"
  | "WINDOW_CLOSED"
  | "ALREADY_REQUESTED"
  | "NOTE_REQUIRED";

/**
 * Whether the door is open at all, or null when it is.
 *
 * `existing` is the case's one request row, whatever its status: a request already answered - and a
 * request still waiting - both mean the one ask is spent. This is the question a screen asks before
 * it offers the form, and the question the route asks before it reads what the buyer wrote, which is
 * why the note is not part of it: a buyer is not told to write something on a door that is shut.
 */
export const reopenRequestRefusalOf = (input: {
  decidedAt: Date | string | null | undefined;
  deliveryDueAt?: Date | string | null;
  existing?: { status: string } | null;
  now?: Date;
}): Exclude<ReopenRequestRefusal, "NOTE_REQUIRED"> | null => {
  const window = reopenWindowOf({ decidedAt: input.decidedAt, deliveryDueAt: input.deliveryDueAt });
  if (!window) return "CASE_NOT_DECIDED";
  const now = input.now ?? new Date();
  if (now.getTime() < window.startsAt.getTime()) return "WINDOW_NOT_OPEN";
  if (now.getTime() > window.endsAt.getTime()) return "WINDOW_CLOSED";
  if (input.existing) return "ALREADY_REQUESTED";
  return null;
};

/**
 * Whether what the buyer wrote is enough to ask with, or null when it is.
 *
 * The evidence is the point of the request: a request that says nothing new asks an admin to look
 * again at the same facts and reach a different answer, which is not a thing a queue can carry.
 */
export const reopenRequestNoteRefusalOf = (note: string | null | undefined): "NOTE_REQUIRED" | null =>
  String(note ?? "").trim() ? null : "NOTE_REQUIRED";

/**
 * The buyer's sentence for a refusal, and the same words the screen shows before they write.
 *
 * One sentence per code, because the buyer reads the reason the request was refused and not a code,
 * and because two copies of these words - the route's answer and the screen's note - is how a
 * refusal comes to mean two different things in the same product.
 */
export const reopenRequestRefusalSentence = (refusal: ReopenRequestRefusal, windowEndsAt?: Date | null): string => {
  const closes = windowEndsAt ? ` The window closed on ${windowEndsAt.toISOString().slice(0, 10)}.` : "";
  switch (refusal) {
    case "CASE_NOT_DECIDED":
      return "This case has no decision to look at again yet.";
    case "WINDOW_NOT_OPEN":
      return "The delivery this case was decided against is still on its way, so the request window has not opened yet.";
    case "WINDOW_CLOSED":
      return `A case can be asked about for ${REOPEN_REQUEST_WINDOW_DAYS} days after the decision.${closes}`;
    case "ALREADY_REQUESTED":
      return "You have already used the one request a case gets, so this case cannot be asked about again.";
    case "NOTE_REQUIRED":
      return "Tell us what is new - what changed, or what you found out - so the admin has something to look at.";
  }
};

/**
 * What the buyer reads once the admin has answered.
 *
 * The refused sentence names the admin's reason when there is one, because "your request was
 * refused" with no reason is the dead end this whole surface exists to remove - the buyer asked a
 * question and is owed the answer they were given.
 */
export const reopenRequestAnswerSentence = (request: { status: string; refusalReason?: string | null } | null | undefined): string | null => {
  if (!request) return null;
  if (request.status === "accepted") return "The admin reopened this case, so it is being looked at again.";
  if (request.status === "refused") {
    const reason = String(request.refusalReason ?? "").trim();
    // The ask is spent, and the buyer is told so in the same sentence that answers it. The sentence
    // that names the one-request rule only rendered while no request existed, so the buyer who had
    // just used their only ask was the one reader who never met it.
    const spent = " This was the one request this case allows.";
    return reason
      ? `The admin looked at your request and did not reopen the case: ${reason}${spent}`
      : `The admin looked at your request and did not reopen the case.${spent}`;
  }
  return "Your request is with an admin. They will decide whether the case reopens.";
};

/**
 * The request as the buyer's and the admin's case read carries it.
 *
 * One shape for both readers on purpose: the admin decides on the same facts the buyer wrote, and a
 * second projection is how an admin comes to answer a request the screen did not show in full.
 * `canRequest` and `refusal` are the buyer's half - the admin never asks - and they are computed
 * from the same rule the POST uses, so the screen cannot offer a form the route will refuse.
 */
export const reopenRequestView = (input: {
  request: {
    status: string;
    requestedAt: Date | string;
    note?: string | null;
    photos?: unknown;
    windowEndsAt?: Date | string | null;
    refusalReason?: string | null;
    decidedAt?: Date | string | null;
  } | null;
  decidedAt: Date | string | null | undefined;
  deliveryDueAt?: Date | string | null;
  now?: Date;
  /**
   * The request's photos as links, minted by the caller for this read.
   *
   * The view stays free of the storage client: it is a projection of a row, and a row carries a
   * `{ fileId, path }` handle rather than something a browser can open. The controller signs the
   * paths the same way it signs the case's own photos and passes the links in, so the admin who
   * decides reads the buyer's evidence instead of a count of it.
   */
  photoUrls?: string[];
}): {
  request: {
    status: string;
    requestedAt: string;
    note: string;
    photoCount: number;
    /** The same photos, openable. Empty when the caller minted no links. */
    photos: string[];
    windowEndsAt: string | null;
    refusalReason: string | null;
    answer: string | null;
  } | null;
  window: { startsAt: string; endsAt: string } | null;
  canRequest: boolean;
  refusal: ReopenRequestRefusal | null;
  refusalSentence: string | null;
} => {
  const window = reopenWindowOf({ decidedAt: input.decidedAt, deliveryDueAt: input.deliveryDueAt });
  const existing = input.request ?? null;
  const refusal = reopenRequestRefusalOf({
    decidedAt: input.decidedAt,
    deliveryDueAt: input.deliveryDueAt,
    existing,
    now: input.now,
  });
  return {
    request: existing
      ? {
          status: existing.status,
          requestedAt: new Date(existing.requestedAt).toISOString(),
          note: String(existing.note ?? ""),
          photoCount: Array.isArray(existing.photos) ? existing.photos.length : 0,
          photos: Array.isArray(input.photoUrls)
            ? input.photoUrls.filter((url) => typeof url === "string" && url.length > 0)
            : [],
          windowEndsAt: existing.windowEndsAt ? new Date(existing.windowEndsAt).toISOString() : null,
          refusalReason: existing.refusalReason ? String(existing.refusalReason) : null,
          answer: reopenRequestAnswerSentence(existing),
        }
      : null,
    window: window ? { startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString() } : null,
    canRequest: refusal === null,
    refusal,
    refusalSentence: refusal ? reopenRequestRefusalSentence(refusal, window?.endsAt ?? null) : null,
  };
};
