/** @jest-environment jsdom */
// Row 308. The seller's session-recovery sentence - "This browser blocked the
// session refresh. Reload the page to continue." - was raised as a toast with a
// four-second duration, while the condition it describes lasts until the document
// reloads. So the sentence was gone and every request kept failing: the dashboard
// looked merely empty.
//
// The notice is now a state the page can subscribe to, and a banner that stays up
// until a refresh works or the seller reloads. These cases hold the two things the
// row is about: it does not expire on its own, and it goes away when the condition
// does.
import React from "react";
import fs from "fs";
import path from "path";
import { render, screen, act, cleanup } from "@testing-library/react";
import {
  clearSessionRecoveryNotice,
  setSessionRecoveryNotice,
  subscribeToSessionRecovery,
} from "../../apps/seller-ui/src/utils/session-recovery";
import { SessionRecoveryBanner } from "../../apps/seller-ui/src/shared/components/ui/SessionRecoveryBanner";
import { refreshRecoveryMessage } from "../../packages/utils/http/refresh-outcome";

const SENTENCE = "This browser blocked the session refresh. Reload the page to continue.";

afterEach(() => {
  cleanup();
  clearSessionRecoveryNotice();
  jest.useRealTimers();
});

it("stays set for as long as the condition lasts", () => {
  render(<SessionRecoveryBanner />);
  act(() => setSessionRecoveryNotice(SENTENCE));
  expect(screen.getByRole("status").textContent).toContain(SENTENCE);

  // A toast's duration was four seconds. Nothing here is on a clock, so a minute
  // later the sentence is still on the screen - which is the row.
  //
  // Read off the screen, not out of the module. `sessionRecoveryNotice()` returning what this case
  // had just put into it proves the store remembers, and says nothing about whether the seller is
  // shown anything: with the banner cut down to the first 20 characters of the message, this case
  // stayed green and the only red was the banner case below.
  jest.useFakeTimers();
  act(() => {
    jest.advanceTimersByTime(60_000);
  });

  expect(screen.getByRole("status").textContent).toContain(SENTENCE);
});

it("clears when a refresh works", () => {
  render(<SessionRecoveryBanner />);
  act(() => setSessionRecoveryNotice(SENTENCE));
  expect(screen.getByRole("status")).toBeTruthy();

  act(() => clearSessionRecoveryNotice());

  expect(screen.queryByRole("status")).toBeNull();
});

it("hands the current state to a subscriber that arrives late", () => {
  setSessionRecoveryNotice(SENTENCE);

  const seen: (string | null)[] = [];
  const unsubscribe = subscribeToSessionRecovery((message) => seen.push(message));

  // A banner that mounts after the failure shows it without waiting for another.
  expect(seen).toEqual([SENTENCE]);

  clearSessionRecoveryNotice();
  expect(seen).toEqual([SENTENCE, null]);
  unsubscribe();
});

it("does not re-announce the same sentence for every failing request", () => {
  const seen: (string | null)[] = [];
  subscribeToSessionRecovery((message) => seen.push(message));

  setSessionRecoveryNotice(SENTENCE);
  setSessionRecoveryNotice(SENTENCE);
  setSessionRecoveryNotice(SENTENCE);

  expect(seen).toEqual([null, SENTENCE]);
});

it("shows a banner that stays up, with the way out on it", () => {
  render(<SessionRecoveryBanner />);
  expect(screen.queryByRole("status")).toBeNull();

  act(() => setSessionRecoveryNotice(SENTENCE));

  expect(screen.getByRole("status").textContent).toContain(SENTENCE);
  expect(screen.getByText("Reload now")).toBeTruthy();

  // Still there after a minute, which is the difference from the toast.
  jest.useFakeTimers();
  act(() => {
    jest.advanceTimersByTime(60_000);
  });
  expect(screen.getByRole("status").textContent).toContain(SENTENCE);

  // And it goes when the condition does.
  jest.useRealTimers();
  act(() => clearSessionRecoveryNotice());
  expect(screen.queryByRole("status")).toBeNull();
});

// The sentence above is written out in this file, so it is pinned here: if the refresh-failure path
// changes its words, this reds and whoever changed them re-reads the cases that use the sentence.
//
// The pin sits in the file that uses the sentence rather than beside the function, because the spec
// that owns the function (refresh-failure-not-refusal.spec.ts) asserts only that the message is
// truthy and contains "Reload" - a substring, which is not a guard on the words.
it("uses the sentence the refresh-failure path actually raises", () => {
  expect(refreshRecoveryMessage({ response: { status: 403 } })).toBe(SENTENCE);
});

// The wiring, read from source. A banner nothing raises, or a sentence still
// raised as a toast, would pass the cases above and leave the row open.
describe("the interceptor and the layout", () => {
  const read = (relative: string) =>
    fs.readFileSync(path.join(__dirname, "../..", relative), "utf8");

  it("raises the notice from the refresh-failure path instead of a toast", () => {
    const text = read("apps/seller-ui/src/utils/axiosInstance.tsx");

    expect(text).toContain("setSessionRecoveryNotice(recovery)");
    // The toast is what the row is about: a four-second sentence for a condition
    // that lasts until the page reloads.
    expect(text).not.toMatch(/showToast\(recovery,\s*['"]error['"]\)/);
  });

  it("clears it on a refresh that worked", () => {
    expect(read("apps/seller-ui/src/utils/axiosInstance.tsx")).toContain(
      "clearSessionRecoveryNotice()",
    );
  });

  it("renders the banner in the dashboard, where the condition applies", () => {
    expect(read("apps/seller-ui/src/app/(routes)/dashboard/layout.tsx")).toContain(
      "<SessionRecoveryBanner />",
    );
  });
});
