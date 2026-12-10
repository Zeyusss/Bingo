process.env.EMAIL_UNSUBSCRIBE_SECRET = "unsubscribe-test-secret";

// The store the page's own code reads and writes. It lives inside the mock factory
// because a jest.mock factory is hoisted above the module body, so a store declared
// beside the imports would still be in its temporal dead zone when the factory runs.
jest.mock("@packages/libs/prisma", () => {
  const rows: Record<string, any> = {};
  // Every call that could change a row counts, because a write to a row whose values
  // already match leaves the values identical: comparing the record's fields alone
  // cannot tell "nothing was written" from "the same thing was written again".
  let writes = 0;
  let reads = 0;
  const copy = (value: any) => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
  const api: any = {
    rows,
    writes: () => writes,
    reads: () => reads,
    failReads: false,
    failWrites: false,
    abandoned_carts: {
      findUnique: async ({ where }: any) => {
        reads += 1;
        if (api.failReads) throw new Error("database is unreachable");
        return copy(rows[where.userId] ?? null);
      },
      upsert: async ({ where, update, create }: any) => {
        if (api.failWrites) throw new Error("write failed");
        writes += 1;
        rows[where.userId] = rows[where.userId]
          ? { ...rows[where.userId], ...update }
          : { ...create };
        return copy(rows[where.userId]);
      },
      updateMany: async () => {
        writes += 1;
        return { count: 0 };
      },
      deleteMany: async () => {
        writes += 1;
        return { count: 0 };
      },
    },
    cart_items: { findMany: async () => [] },
    users: { findUnique: async () => null },
  };
  return { __esModule: true, default: api };
});

// The invalid page, made able to throw on demand. The controller's catch answers anything
// the try raises, so the page's own render is a way into it that has nothing to do with a
// write; this mock is how that path gets exercised without breaking the page for the cases
// that need it to work.
let mockThrowFromInvalidPage = false;
jest.mock("../../apps/product-service/src/views/unsubscribe-page", () => {
  const actual = jest.requireActual("../../apps/product-service/src/views/unsubscribe-page");
  return {
    ...actual,
    sendInvalidLinkPage: (res: any, state: any) => {
      if (mockThrowFromInvalidPage) throw new Error("the invalid page could not be rendered");
      return actual.sendInvalidLinkPage(res, state);
    },
  };
});

import prisma from "@packages/libs/prisma";
import {
  confirmUnsubscribeByLinkController,
  unsubscribeByLinkController,
} from "../../apps/product-service/src/controllers/abandoned-cart";
import { unsubscribeTokenFor } from "@packages/utils/unsubscribe-token";

// Row 1691, second half. The GET used to ask everyone, including a buyer whose reminders
// had already stopped: the page read no state, so it described an action as pending when
// nothing was pending and put a write behind the only control on it. These cases drive
// the page and read the words a person reads, and the write case compares the record
// itself rather than trusting that a handler was not called - the class of defect where a
// unit test passes and the click does nothing is the class this page already had once.
const USER = "5f1d7c9a2b3e4f5a6b7c8d9e";
const rows = (prisma as any).rows as Record<string, any>;
const writes = (prisma as any).writes as () => number;
const reads = (prisma as any).reads as () => number;

const makeRes = () => {
  const res: any = { statusCode: 200, headers: {} as Record<string, string>, body: "" };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.type = () => res;
  res.set = (key: string, value: string) => {
    res.headers[key] = value;
    return res;
  };
  res.send = (body: string) => {
    res.body = body;
    return res;
  };
  return res;
};

// A link that was signed for this user and has aged past the 180-day window: authentic,
// expired. The id in it is vouched for, so the page may describe the account.
const expiredToken = (userId: string) =>
  unsubscribeTokenFor(userId, Date.now() - 200 * 24 * 60 * 60 * 1000);
// A token nobody signed. The id beside it is a claim, not a fact.
const tamperedToken = () => "v1.1700000000.deadbeef";

const readPage = async () => {
  const res = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: unsubscribeTokenFor(USER) }, body: {} } as any,
    res,
  );
  return res;
};

beforeEach(() => {
  for (const key of Object.keys(rows)) delete rows[key];
});

it("says the emails are already off, and offers nothing that would write again", async () => {
  rows[USER] = {
    userId: USER,
    emailOptOut: true,
    emailSentAt: new Date("2026-12-01T10:00:00Z"),
    emailCount: 2,
  };

  const res = await readPage();

  expect(res.statusCode).toBe(200);
  expect(res.body).toContain("You are already unsubscribed");
  expect(res.body).toContain("there is nothing to confirm");
  // Not a disabled button with the same words: any control at all still reads as an
  // action waiting to be taken.
  expect(res.body).not.toContain("<form");
  expect(res.body).not.toContain("<button");
  expect(res.body).not.toContain("Yes, stop the reminders");
  expect(res.body).not.toContain("Stop cart reminder emails?");
});

it("still asks a buyer whose emails are on, with the button that stops them", async () => {
  rows[USER] = { userId: USER, emailOptOut: false };

  const res = await readPage();

  expect(res.body).toContain("Stop cart reminder emails?");
  expect(res.body).toContain('method="post"');
  expect(res.body).toContain("Yes, stop the reminders");
  expect(res.body).not.toContain("You are already unsubscribed");
});

it("leaves the record exactly as it was, across two visits", async () => {
  rows[USER] = {
    userId: USER,
    emailOptOut: true,
    emailSentAt: new Date("2026-12-01T10:00:00Z"),
    emailCount: 2,
  };
  const before = JSON.stringify(rows[USER]);
  const writesBefore = writes();

  await readPage();
  await readPage();

  // The record's values, and the number of writes that reached it. Both, because a
  // write that sets a field to the value it already had leaves the values identical -
  // an idempotent write to an opted-out row is invisible to the comparison alone.
  expect(JSON.stringify(rows[USER])).toBe(before);
  expect(writes()).toBe(writesBefore);
  expect(rows[USER].emailOptOut).toBe(true);
  expect(rows[USER].emailCount).toBe(2);
});

it("asks a buyer with no cart record at all, because nothing says they opted out", async () => {
  const res = await readPage();

  expect(res.body).toContain("Stop cart reminder emails?");
  expect(res.body).not.toContain("You are already unsubscribed");
});

// Both pages used to end with "you can turn the reminders back on from your account at
// any time". There is no such control: the only writer of emailOptOut is
// optOutOfCartEmails, which sets it true, nothing calls it with false, and no screen in
// any app renders a switch for it. A page that names a door the product does not have
// sends the person looking for a setting that was never built, so this pins the absence
// in both places rather than trusting the sentence not to come back.
it("does not promise a way back that the product does not have", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };

  const already = await readPage();
  expect(already.body).not.toMatch(/turn the reminders back on/i);

  const posted = makeRes();
  await confirmUnsubscribeByLinkController(
    { query: {}, body: { userId: USER, token: unsubscribeTokenFor(USER) } } as any,
    posted,
  );
  expect(posted.body).toContain("You are unsubscribed from cart reminder emails");
  expect(posted.body).not.toMatch(/turn the reminders back on/i);

  // The page a person reaches when the link is expired or tampered with, and the page
  // where they are most likely to go looking for the control. It names one route that
  // works - the newest reminder email's link - and must name no other.
  const invalid = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: expiredToken(USER) }, body: {} } as any,
    invalid,
  );
  expect(invalid.body).toContain("This unsubscribe link is invalid or has expired");
  expect(invalid.body).not.toMatch(/from your account/i);
  expect(invalid.body).not.toMatch(/turn them off/i);
  // The person in this fixture is opted out, so the page must not tell them they are
  // still getting emails. This is the clause the case used to skip while the page
  // asserted the opposite of the row the case had just built.
  expect(invalid.body).toContain("already turned off for your account");
  expect(invalid.body).not.toContain("you are still getting cart reminder emails");
});

// The invalid page used to say "Nothing has changed, and you are still getting cart
// reminder emails" to everyone, because the state was read after the token check and the
// page was built before it. The two cases below are the two answers it now gives, and the
// third is the one it gives when the answer did not arrive.
it("tells a buyer who is not opted out that the emails are still arriving", async () => {
  rows[USER] = { userId: USER, emailOptOut: false };

  const res = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: expiredToken(USER) }, body: {} } as any,
    res,
  );

  expect(res.body).toContain("This unsubscribe link is invalid or has expired");
  expect(res.body).toContain("you are still getting cart reminder emails");
  expect(res.body).toContain("use the link in it");
  expect(res.body).not.toContain("already turned off for your account");
});

it("says nothing about whether emails are arriving when the read fails", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  (prisma as any).failReads = true;

  const res = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: expiredToken(USER) }, body: {} } as any,
    res,
  );
  (prisma as any).failReads = false;

  expect(res.body).toContain("This unsubscribe link is invalid or has expired");
  expect(res.body).toContain("Nothing has changed");
  expect(res.body).not.toContain("you are still getting cart reminder emails");
  expect(res.body).not.toContain("already turned off for your account");
  expect(res.body).toContain("use the link in it");
});

// The failure page, which is the one a person sees when their unsubscribe did not work.
// It said "so you are still getting cart reminder emails" to everyone, and the POST never
// read the state: the write it was reporting on had just failed, so it knew nothing.
const postUnsubscribe = async () => {
  const res = makeRes();
  await confirmUnsubscribeByLinkController(
    { query: {}, body: { userId: USER, token: unsubscribeTokenFor(USER) } } as any,
    res,
  );
  return res;
};

it("tells a buyer whose save failed that the emails are still arriving", async () => {
  rows[USER] = { userId: USER, emailOptOut: false };
  (prisma as any).failWrites = true;

  const res = await postUnsubscribe();
  (prisma as any).failWrites = false;

  expect(res.statusCode).toBe(500);
  expect(res.body).toContain("Something went wrong");
  expect(res.body).toContain("you are still getting cart reminder emails");
  expect(res.body).toContain("try the link again");
});

it("tells a buyer whose save failed that the emails were already off, and not to try again", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  (prisma as any).failWrites = true;

  const res = await postUnsubscribe();
  (prisma as any).failWrites = false;

  expect(res.body).toContain("already turned off for your account");
  expect(res.body).toContain("nothing to save");
  expect(res.body).not.toContain("you are still getting cart reminder emails");
  // There is nothing to try again: the state the click wanted is already the state.
  expect(res.body).not.toContain("try the link again");
});

it("says nothing about whether emails are arriving when the failure page cannot read either", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  (prisma as any).failWrites = true;
  (prisma as any).failReads = true;

  const res = await postUnsubscribe();
  (prisma as any).failWrites = false;
  (prisma as any).failReads = false;

  expect(res.body).toContain("Something went wrong");
  expect(res.body).toContain("could not check your email settings");
  expect(res.body).not.toContain("you are still getting cart reminder emails");
  expect(res.body).not.toContain("already turned off for your account");
});

// The ordering that keeps this from being an oracle: the state is read only once the
// token's signature vouches for the id. A tampered token is a claim about someone else's
// id, and the page must neither describe that account nor touch its record.
it("will not describe an account whose token was not signed, and never reads its record", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  const readsBefore = reads();

  const res = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: tamperedToken() }, body: {} } as any,
    res,
  );

  expect(res.body).toContain("This unsubscribe link is invalid or has expired");
  expect(res.body).toContain("Nothing has changed");
  // Neither state sentence: this request has not earned either of them.
  expect(res.body).not.toContain("already turned off for your account");
  expect(res.body).not.toContain("you are still getting cart reminder emails");
  expect(reads()).toBe(readsBefore);
});

// The other side of the same rule: an expired link that was signed for this user still
// carries a trustworthy id, so the page answers for the account rather than going neutral.
it("still answers for the account on an expired link that was signed for it", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  const readsBefore = reads();

  const res = makeRes();
  await unsubscribeByLinkController(
    { query: { userId: USER, token: expiredToken(USER) }, body: {} } as any,
    res,
  );

  expect(reads()).toBe(readsBefore + 1);
  expect(res.body).toContain("already turned off for your account");
});

// The catch is the second door into the same oracle. It reads the record to say whether
// emails are arriving, and it catches whatever the try raised - not only a failed write.
// Rendering the invalid page is inside the try, so a throw from the page with a token
// nobody signed used to land in a catch that read the record and described the account.
// The verdict is now taken before the try, and this case proves it from that side: the
// failed page must describe no account and must not touch the record.
it("describes no account when the invalid page itself throws on an unsigned token", async () => {
  rows[USER] = { userId: USER, emailOptOut: true };
  const readsBefore = reads();
  mockThrowFromInvalidPage = true;

  const res = makeRes();
  await confirmUnsubscribeByLinkController(
    { query: {}, body: { userId: USER, token: tamperedToken() } } as any,
    res,
  );
  mockThrowFromInvalidPage = false;

  expect(res.statusCode).toBe(500);
  expect(res.body).toContain("Something went wrong");
  expect(res.body).toContain("could not check your email settings");
  expect(res.body).not.toContain("already turned off for your account");
  expect(res.body).not.toContain("you are still getting cart reminder emails");
  expect(reads()).toBe(readsBefore);
});
