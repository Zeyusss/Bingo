// One refusal, two sentences - and the one beside the message was the one that could not say what
// to do. The 429 carries "Too many messages withdrawn. Please wait a minute and try again." with
// retryAfter 60; both inboxes caught it and printed "Could not delete the message. Try again.",
// while the toast above already carried the wait.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deleteRefusalSentence } from "@packages/utils/chat-delete-refusal";

const refusal = (data: any, headers: any = {}) => ({ response: { status: 429, data, headers } });

it("prints the server's own sentence when it sent one", () => {
  expect(
    deleteRefusalSentence(
      refusal({ success: false, message: "Too many messages withdrawn. Please wait a minute and try again.", retryAfter: 60 }),
    ),
  ).toBe("Too many messages withdrawn. Please wait a minute and try again.");
});

it("composes the wait from retryAfter when the body carries no sentence", () => {
  expect(deleteRefusalSentence(refusal({ retryAfter: 60 }))).toBe(
    "Too many messages withdrawn. Try again in 1 minute.",
  );
  expect(deleteRefusalSentence(refusal({}, { "retry-after": "120" }))).toBe(
    "Too many messages withdrawn. Try again in 2 minutes.",
  );
});

it("keeps the plain sentence for a failure that is not a refusal", () => {
  // A network error says nothing about a window, and inventing one would be the same defect the
  // other way round.
  expect(deleteRefusalSentence(new Error("Network Error"))).toBe("Could not delete the message. Try again.");
  expect(deleteRefusalSentence(undefined)).toBe("Could not delete the message. Try again.");
});

// The helper is only worth anything if the two inboxes call it: a case that exercised it alone
// would stay green with both pages still printing their own sentence.
it("is what both inboxes print, and neither keeps its own sentence", () => {
  for (const path of [
    "apps/user-ui/src/app/(routes)/inbox/page.tsx",
    "apps/seller-ui/src/app/(routes)/dashboard/inbox/page.tsx",
  ]) {
    const source = readFileSync(join(__dirname, "../..", path), "utf8");
    expect(source).toContain("setDeleteError(deleteRefusalSentence(error))");
    expect(source).not.toContain('setDeleteError("Could not delete the message. Try again.")');
  }
});
