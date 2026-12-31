// One reading of a refused answer, and the one sentence a dead end gets.
//
// The row was filed because five seller surfaces each read `err?.response?.data?.message` and fell
// back to a line containing "Try again in a moment" - the one action a dead end cannot clear. The
// table below is the whole decision, so a surface that imports it cannot answer differently from the
// surface beside it.
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import {
  DEAD_END_CODES,
  waitSecondsOf,
  MAX_RETRY_WAIT_SECONDS,
  deadEndReasonOf,
  isDeadEnd,
  readRefusal,
  refusalSentenceOf,
  retryDeadlineOf,
} from "../../apps/seller-ui/src/utils/refusal";

const AT = 1_700_000_000_000;
const withBody = (body: unknown, headers: Record<string, unknown> = {}) => ({
  response: { data: body, headers },
});

it("prefers the refusal's own sentence over the package's dead-end sentence", () => {
  const own = "This destination is the only one on that rail.";
  expect(refusalSentenceOf(withBody({ code: "RECORD_UNREADABLE", message: own }), "fallback")).toBe(own);
});

it("prints the package's sentence for a dead end that wrote no sentence of its own", () => {
  // The branch every raw reader missed: a retry prompt is the one instruction that cannot work here.
  for (const code of DEAD_END_CODES) {
    expect(refusalSentenceOf(withBody({ code }), "Try again in a moment.")).toBe(RECORD_UNREADABLE_MESSAGE);
  }
});

it("prints the caller's fallback for a code a retry can clear, and for no code at all", () => {
  expect(refusalSentenceOf(withBody({ code: "RATE_LIMITED" }), "Try again in a moment.")).toBe(
    "Try again in a moment.",
  );
  expect(refusalSentenceOf(withBody({}), "Try again in a moment.")).toBe("Try again in a moment.");
  expect(refusalSentenceOf(new Error("network"), "Try again in a moment.")).toBe("Try again in a moment.");
});

it("reads a dead-end code as one, and trims what the server sent", () => {
  expect(isDeadEnd(" RECORD_UNREADABLE ")).toBe(false);
  expect(isDeadEnd("RECORD_UNREADABLE")).toBe(true);
  expect(isDeadEnd(null)).toBe(false);
  expect(readRefusal(withBody({ code: " RECORD_UNREADABLE " }), AT)?.deadEnd).toBe(true);
});

it("keeps hasOwnMessage false for a dead end that arrived without words", () => {
  // The card decides who wrote the sentence from this flag, so a defaulted message would be the
  // panel's own fallback read as the server's.
  const refusal = readRefusal(withBody({ code: "RECORD_UNREADABLE" }), AT);
  expect(refusal?.message).toBe("");
  expect(refusal?.hasOwnMessage).toBe(false);
  expect(refusal?.deadEnd).toBe(true);
});

it("works the retry deadline out from the failure's own instant", () => {
  expect(retryDeadlineOf("30", AT)).toBe(AT + 30_000);
  // A date inside the window is used as it is; one beyond it is clamped rather than trusted.
  expect(retryDeadlineOf(new Date(AT + 30_000).toISOString(), AT)).toBe(AT + 30_000);
  expect(retryDeadlineOf(new Date(AT + 86_400_000).toISOString(), AT)).toBe(AT + MAX_RETRY_WAIT_SECONDS * 1000);
  expect(retryDeadlineOf("86400", AT)).toBe(AT + MAX_RETRY_WAIT_SECONDS * 1000);
  for (const nothing of ["0", "", null, undefined]) {
    expect(retryDeadlineOf(nothing, AT)).toBeNull();
  }
  // "2, 3" is NOT null, and this is the behaviour the move preserves rather than a case the row
  // expected: it is not delta-seconds (the whole string has to be the number), so it falls to
  // `Date.parse`, which reads it as 3 February 2001 - a date in the past, clamped by the cap to the
  // a past instant. Left as it is because the cut moves this function verbatim and
  // a malformed header can only ever shorten a wait; the assertion is here so the quirk is written
  // down rather than discovered by whoever changes the parse next.
  // It parses as 3 February 2001, which is in the past, and the cap is an upper bound rather than a
  // floor - so the deadline is that instant and the retry is offered at once.
  expect(retryDeadlineOf("2, 3", AT)).toBe(Date.parse("2, 3"));
  expect(retryDeadlineOf("2, 3", AT) as number).toBeLessThan(AT);
});

it("leaves the seller un-held for a past deadline and for no deadline, which are different facts", () => {
  // The equivalence the malformed-header note rests on: neither shows a countdown and neither holds
  // the control, so a header the parser reads as a past instant can only ever shorten a wait. What
  // separates them is the answer, not the effect - 0 seconds is a wait that was served, null is a
  // refusal that never had a window.
  const past = retryDeadlineOf("2, 3", AT) as number;
  expect(waitSecondsOf(past, AT)).toBe(0);
  expect(waitSecondsOf(null, AT)).toBeNull();
  expect(waitSecondsOf(past, AT) !== null && (waitSecondsOf(past, AT) as number) > 0).toBe(false);
  expect(waitSecondsOf(null, AT) !== null).toBe(false);
  // And the honest case either side: a real window counts down.
  expect(waitSecondsOf(AT + 30_000, AT)).toBe(30);
});

it("names the fault the code describes, not the balance", () => {
  expect(deadEndReasonOf("WALLET_FIGURES_UNREADABLE")).toBe("your balance could not be priced");
  expect(deadEndReasonOf("RECORD_UNREADABLE")).toBe("something on our side could not be read");
  expect(deadEndReasonOf("SOMETHING_ELSE")).toBe("something on our side could not be read");
  expect(deadEndReasonOf(null)).toBe("something on our side could not be read");
});
