// The rules of the buyer's one request to look at a decided case again.
//
// The shape is the product owner's, approved on 1 January: one request, seven days, evidence
// required, and the admin decides. Two of those parts are decisions this cut had to settle rather
// than ask about, and both are pinned here rather than left to a sentence in the code:
//
// - the window runs from the later of the decision and the delivery the case was decided against, so
//   a case decided while the parcel was still on its way does not spend the buyer's window on a
//   delivery that was never due inside it;
// - a refused request is spent. One ask per case, whatever the admin answered.
import {
  REOPEN_REQUEST_WINDOW_DAYS,
  reopenRequestAnswerSentence,
  reopenRequestNoteRefusalOf,
  reopenRequestRefusalOf,
  reopenRequestRefusalSentence,
  reopenRequestView,
  reopenWindowOf,
} from "@packages/utils/case-reopen-request";

const DAY = 24 * 60 * 60 * 1000;
const decided = new Date("2027-01-01T10:00:00Z");

describe("the window a decided case is open to a request", () => {
  it("runs seven days from the decision when the parcel was already due", () => {
    const window = reopenWindowOf({ decidedAt: decided, deliveryDueAt: new Date("2026-12-28T10:00:00Z") });
    expect(window?.startsAt.toISOString()).toBe(decided.toISOString());
    expect(window?.endsAt.getTime()).toBe(decided.getTime() + REOPEN_REQUEST_WINDOW_DAYS * DAY);
  });

  it("runs from the delivery date when the case was decided while the parcel was still on its way", () => {
    // The decision this cut had to make. `not_received` can be decided against a parcel nobody has
    // seen, and the evidence such a buyer has is the parcel itself: starting the clock at the
    // decision would spend the whole window before the thing they are asking about arrived.
    const due = new Date("2027-01-05T10:00:00Z");
    const window = reopenWindowOf({ decidedAt: decided, deliveryDueAt: due });
    expect(window?.startsAt.toISOString()).toBe(due.toISOString());
    expect(window?.endsAt.getTime()).toBe(due.getTime() + REOPEN_REQUEST_WINDOW_DAYS * DAY);
  });

  it("has no window at all on a case with no decision", () => {
    expect(reopenWindowOf({ decidedAt: null })).toBeNull();
    expect(reopenWindowOf({ decidedAt: "not a date" })).toBeNull();
  });

  it("does not open the window before a delivery that is still ahead", () => {
    const due = new Date("2027-01-05T10:00:00Z");
    const refusal = reopenRequestRefusalOf({
      decidedAt: decided,
      deliveryDueAt: due,
      now: new Date("2027-01-03T10:00:00Z"),
    });
    expect(refusal).toBe("WINDOW_NOT_OPEN");
  });
});

describe("what stops a buyer asking", () => {
  it("refuses a case with no decision", () => {
    expect(reopenRequestRefusalOf({ decidedAt: null, now: decided })).toBe("CASE_NOT_DECIDED");
  });

  it("refuses after the window has closed", () => {
    const now = new Date(decided.getTime() + (REOPEN_REQUEST_WINDOW_DAYS + 1) * DAY);
    expect(reopenRequestRefusalOf({ decidedAt: decided, now })).toBe("WINDOW_CLOSED");
  });

  it("allows the ask inside the window", () => {
    const now = new Date(decided.getTime() + 2 * DAY);
    expect(reopenRequestRefusalOf({ decidedAt: decided, now })).toBeNull();
  });

  it("refuses a second ask, whatever the first one's answer was", () => {
    const now = new Date(decided.getTime() + 2 * DAY);
    for (const status of ["requested", "refused", "accepted"]) {
      expect(reopenRequestRefusalOf({ decidedAt: decided, existing: { status }, now })).toBe("ALREADY_REQUESTED");
    }
  });

  it("refuses a request with nothing in it", () => {
    expect(reopenRequestNoteRefusalOf("   ")).toBe("NOTE_REQUIRED");
    expect(reopenRequestNoteRefusalOf(null)).toBe("NOTE_REQUIRED");
    expect(reopenRequestNoteRefusalOf("The box arrived crushed on 3 January.")).toBeNull();
  });

  it("says the same thing to the buyer for the same code, and names the window when it closed", () => {
    const window = reopenWindowOf({ decidedAt: decided });
    const sentence = reopenRequestRefusalSentence("WINDOW_CLOSED", window?.endsAt ?? null);
    expect(sentence).toContain(`${REOPEN_REQUEST_WINDOW_DAYS} days`);
    expect(sentence).toContain("2027-01-08");
    expect(reopenRequestRefusalSentence("ALREADY_REQUESTED")).toContain("one request");
  });
});

describe("what the case read carries", () => {
  const now = new Date(decided.getTime() + DAY);

  it("offers the ask when the door is open and nothing has been asked", () => {
    const view = reopenRequestView({ request: null, decidedAt: decided, now });
    expect(view.canRequest).toBe(true);
    expect(view.refusal).toBeNull();
    expect(view.request).toBeNull();
    expect(view.window?.endsAt).toBe(new Date(decided.getTime() + REOPEN_REQUEST_WINDOW_DAYS * DAY).toISOString());
  });

  it("does not offer the ask once it has been used, and carries what the buyer wrote", () => {
    const view = reopenRequestView({
      request: {
        status: "requested",
        requestedAt: now,
        note: "The box arrived crushed on 3 January.",
        photos: [{ fileId: "f1", path: "/p1" }],
        windowEndsAt: new Date(decided.getTime() + REOPEN_REQUEST_WINDOW_DAYS * DAY),
      },
      decidedAt: decided,
      now,
    });
    expect(view.canRequest).toBe(false);
    expect(view.refusal).toBe("ALREADY_REQUESTED");
    expect(view.request?.note).toContain("crushed");
    expect(view.request?.photoCount).toBe(1);
    expect(view.request?.answer).toContain("with an admin");
  });

  it("reads the admin's answer back to the buyer, with the reason they were given", () => {
    const refused = reopenRequestView({
      request: { status: "refused", requestedAt: now, refusalReason: "The photos do not show damage." },
      decidedAt: decided,
      now,
    });
    expect(refused.request?.answer).toContain("did not reopen the case");
    expect(refused.request?.answer).toContain("The photos do not show damage.");

    // The ask is spent, and the sentence that answers it says so. The one-request rule used to be
    // printed only while no request existed, so the buyer who had just used their only ask was the
    // one reader who never met it - and the screen offered them nothing afterwards, which reads as
    // a missing control rather than as a used-up allowance.
    expect(refused.request?.answer).toMatch(/one request this case allows/i);

    // The photos the admin decides on, as links minted by the read. The view takes them rather than
    // making them - it holds a row, not a storage client - and passes them through in the order the
    // caller signed them.
    const withLinks = reopenRequestView({
      request: { status: "requested", requestedAt: now, photos: [{ fileId: "f1" }, { fileId: "f2" }] },
      decidedAt: now,
      photoUrls: ["https://signed.example/a?expires=600", "https://signed.example/b?expires=600"],
    });
    expect(withLinks.request?.photos).toEqual(["https://signed.example/a?expires=600", "https://signed.example/b?expires=600"]);
    // And no links is an empty list rather than a missing key: a screen reading it does not have to
    // ask whether the field exists.
    expect(reopenRequestView({ request: { status: "requested", requestedAt: now }, decidedAt: now }).request?.photos).toEqual([]);

    const accepted = reopenRequestView({
      request: { status: "accepted", requestedAt: now },
      decidedAt: decided,
      now,
    });
    expect(accepted.request?.answer).toContain("reopened this case");
  });

  it("says the door is shut with the rule's own sentence when the window has passed", () => {
    const late = new Date(decided.getTime() + (REOPEN_REQUEST_WINDOW_DAYS + 2) * DAY);
    const view = reopenRequestView({ request: null, decidedAt: decided, now: late });
    expect(view.canRequest).toBe(false);
    expect(view.refusal).toBe("WINDOW_CLOSED");
    expect(view.refusalSentence).toContain("window closed on");
  });

  it("answers no sentence for a request that does not exist", () => {
    expect(reopenRequestAnswerSentence(null)).toBeNull();
  });
});
