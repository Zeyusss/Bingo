// The password-changed email prints the marketplace's time under a note naming the
// marketplace's zone, and until now nothing read that sentence: the suites that touch
// `sendPasswordChangedEmail` mock the helper itself, so the rendered `changedAt` was
// asserted nowhere. The note used to be the literal "Cairo time" beside a zone read from
// the constant - a second name for the zone, in the one production file this cut edits by
// hand. Move the constant and the sentence prints the new zone's time under the old zone's
// name, which is the drift the cut exists to stop, mirrored.
//
// So the note is derived from the constant, and these are the cases that read the sentence
// rather than the source. The first pins the bytes for the zone the tree declares today;
// the second derives both halves from the constant, so a note spelled rather than derived
// reds it the day the zone moves, which is the only day it matters.
const mockSent: any[][] = [];

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { user: {}, seller: {} } }));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn(async (...args: any[]) => {
    mockSent.push(args);
    return true;
  }),
}));

import { sendPasswordChangedEmail } from "../../apps/auth-service/src/utils/auth.helper";
import { MARKETPLACE_TIME_ZONE } from "../../packages/utils/day-window";

const INSTANT = new Date("2026-12-01T09:05:00.000Z");

/** The note the sentence carries for a zone: its last path segment, underscores as spaces. */
const noteOf = (zone: string): string => ` (${zone.split("/").pop()!.replace(/_/g, " ")} time)`;

const send = async (): Promise<any> => {
  mockSent.length = 0;
  await sendPasswordChangedEmail("seller@example.com", "Sam", "seller");
  expect(mockSent).toHaveLength(1);
  const [to, subject, template, payload] = mockSent[0];
  expect(to).toBe("seller@example.com");
  expect(subject).toBe("Your Bingo password was changed");
  expect(template).toBe("password-changed");
  return payload;
};

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(INSTANT);
});

afterEach(() => {
  jest.useRealTimers();
});

it("prints the marketplace's time under the marketplace's own name", async () => {
  const payload = await send();
  const time = INSTANT.toLocaleString("en-GB", { timeZone: "Africa/Cairo" });
  // The bytes the sentence printed before the note was derived: the time in Cairo, under a
  // note naming Cairo.
  expect(payload.changedAt).toBe(`${time} (Cairo time)`);
  expect(payload.changedAt).toBe(
    INSTANT.toLocaleString("en-GB", { timeZone: MARKETPLACE_TIME_ZONE }) + " (Cairo time)",
  );
});

it("takes the note from the constant rather than from a literal beside it", async () => {
  const payload = await send();
  const time = INSTANT.toLocaleString("en-GB", { timeZone: MARKETPLACE_TIME_ZONE });
  // Both halves derived. A hardcoded "(Cairo time)" agrees with this today and disagrees the
  // day the zone moves, which is exactly the failure a literal note hides.
  expect(payload.changedAt).toBe(`${time}${noteOf(MARKETPLACE_TIME_ZONE)}`);
});
