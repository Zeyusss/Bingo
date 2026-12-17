/**
 * @jest-environment node
 */
// Prisma's P2023 means "inconsistent column data": a stored value the client cannot convert, so a
// row on our side is unreadable. The shared middleware answered it with `400 "Invalid id."`, which
// blames the request for a server-side data fault - the id was fine, the row was not. The seller's
// withdrawals panel printed those four words verbatim, under "Your withdrawals could not be
// loaded" and above "Try again in a moment.".
//
// The branch is shared, so these cases pin what every consumer now gets: a sentence that is true of
// any unreadable row (the same code arrives from a poisoned chat message, where `content` is not
// text), no blame on the request, and a code a client can branch on rather than a string to match.
import express from "express";
import { once } from "events";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import { isRetryableRequest } from "@packages/utils/http/retry-policy";

const app = express();
app.get("/corrupt-row", () => {
  throw Object.assign(new Error("Inconsistent column data: Failed to convert 'not-a-date'"), {
    code: "P2023",
  });
});
app.get("/other", () => {
  throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
});
app.use(errorMiddleware);

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => {
  server?.close();
});

const readCorrupt = async () => {
  const res = await fetch(`${base}/corrupt-row`);
  return { status: res.status, body: await res.json() };
};

it("does not blame the request for a row it could not read", async () => {
  const { body } = await readCorrupt();

  expect(body.message).not.toMatch(/invalid id/i);
  // The id was fine. Nothing in the sentence may suggest the caller sent something wrong.
  expect(body.message).not.toMatch(/\bid\b/i);
  expect(body.message).not.toMatch(/invalid|malformed|bad request/i);
});

it("says something on our side could not be read, and says out loud that a write may have landed", async () => {
  const { body } = await readCorrupt();

  expect(body.message).toMatch(/could not be read/i);
  // The claim this used to make - "Nothing has changed on your account" - is false on the write arm:
  // measured on a replica set, an `update` that throws leaves the change unpersisted but a delete
  // whose returning read fails has already happened, and the middleware cannot tell which operation
  // it is answering. So it may not say nothing changed, and it may not say nothing at all: silence
  // on a write reads as "nothing happened", which is the same claim in fewer words. This case used
  // to be named "promises nothing about what changed", which a sentence that says nothing about it
  // satisfies just as well - a name that read as coverage the assertions did not give. It holds the
  // fact being stated now, not merely left unstated.
  expect(body.message).not.toContain("Nothing has changed");
  expect(body.message).not.toMatch(/nothing (?:was|has) changed/i);
  expect(body.message).toMatch(/may have gone through/i);
  // As a possibility, because a possibility is what the middleware has: a sentence that hardened
  // this into "went through" would be false on the read arm, where nothing was written.
  expect(body.message).not.toMatch(/\b(?:did|has) go(?:ne)? through\b/i);
  expect(body.message).toMatch(/contact support/i);
  // No library prose and no column name: the seller gets a sentence, the log keeps the detail.
  expect(body.message).not.toContain("Inconsistent column data");
  expect(body.message).not.toMatch(/availableAt|P2023/);
});

it("answers 409, because a row that cannot be read conflicts with the request", async () => {
  // This case used to pin 500, and its reason was that a 4xx beside a sentence about our own data
  // would make the status and the body disagree about who is at fault. The disagreement is real but
  // it is not the one that costs anything: the body says the request stopped and may have gone
  // through, and who is at fault is not a fact the client acts on. What the status is read for is
  // whether to try again and whether to count a failure, and on both counts 500 is wrong - the row
  // will fail identically on every retry until the data is repaired, and a monitor counting 5xx
  // counts a data repair as a server fault. 409 is the conflict the sentence describes.
  const { status } = await readCorrupt();

  expect(status).toBe(409);
  // Not 503: that announces a temporary outage and invites exactly the retry that cannot work.
  expect(status).not.toBe(503);
  // Not 500 any more: nothing about this failure is a server error a retry would clear.
  expect(status).not.toBe(500);
});

it("carries a code, so a client can branch instead of matching the string", async () => {
  const { body } = await readCorrupt();

  expect(body.code).toBe("RECORD_UNREADABLE");
});

it("leaves the neighbouring branches alone", async () => {
  // The sentence changed on one branch. P2025 still answers its own way, which is the check that
  // this was a copy fix and not a rewrite of the handler.
  const res = await fetch(`${base}/other`);
  const body = await res.json();

  expect(res.status).toBe(404);
  expect(body.message).toBe("Not found.");
  expect(body.code).toBeUndefined();
});

it("is retried only where a retry is bounded and harmless", () => {
  // The status change has a second effect: the client's retry policy treats 5xx as worth one more
  // try for a read, and never for a write. That is the blast radius of the number, so it is pinned
  // rather than assumed - a read of the wallet asks again once, and a POST does not ask again at all.
  expect(isRetryableRequest({ response: { status: 500 } }, { method: "GET" })).toBe(true);
  expect(isRetryableRequest({ response: { status: 500 } }, { method: "POST" })).toBe(false);
});
