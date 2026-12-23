import { readFileSync } from "fs";
import { join } from "path";
import {
  makeProxyErrorHandler,
  proxyStartedAt,
  stampProxyStart,
} from "../../apps/api-gateway/src/proxy-errors";

// A timeout and an early reset both arrive as ECONNRESET, because
// express-http-proxy enforces its `timeout` by aborting the request. The only
// thing that tells them apart is how long the attempt ran, measured from a stamp
// the mount's decorator leaves on the request. A mount without that stamp used
// to compute elapsed from 0, which cleared the "leash ran out" test every time,
// so every reset on the Stripe webhook mount was reported as a timeout with the
// advice that the request may still be completing. These cases pin both halves.

const fakeRes = (method: string) => {
  const res: any = {
    req: { method, headers: { "x-request-id": "test-request" } },
    statusCode: 0,
    body: undefined as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: any) {
      res.body = body;
      return res;
    },
  };
  return res;
};

const stampedAgo = (method: string, msAgo: number) => {
  const res = fakeRes(method);
  stampProxyStart(res.req as any);
  if (msAgo > 0) {
    (res.req as any).__proxyStartedAt = Date.now() - msAgo;
  }
  return res;
};

const resetError = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

describe("gateway proxy error handler", () => {
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  it.each([
    // [description, leash, ms since the attempt started, error, expected status, expected code]
    ["no stamp at all, so nothing proves a timeout", 25_000, null, resetError(), 502, "upstream_unreachable"],
    ["reset immediately after the attempt began", 25_000, 3, resetError(), 502, "upstream_unreachable"],
    ["reset 1.4s into a 15s leash", 15_000, 1_400, resetError(), 502, "upstream_unreachable"],
    ["reset after the 15s leash ran out", 15_000, 14_800, resetError(), 504, "upstream_timeout"],
    ["reset after the 25s webhook leash ran out", 25_000, 24_800, resetError(), 504, "upstream_timeout"],
    ["reset 18s into the 25s webhook leash (a slow refund still working)", 25_000, 18_000, resetError(), 502, "upstream_unreachable"],
    ["an explicit socket timeout needs no stamp", 15_000, null, Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), 504, "upstream_timeout"],
  ])("%s", (_description, leash, msAgo, err, status, code) => {
    const handler = makeProxyErrorHandler("test mount", leash as number);
    const res = msAgo === null ? fakeRes("POST") : stampedAgo("POST", msAgo as number);
    handler(err, res);
    expect(res.statusCode).toBe(status);
    expect(res.body.code).toBe(code);
  });

  it("tells a write to confirm and a read that it can try again", () => {
    const onWrite = fakeRes("PUT");
    makeProxyErrorHandler("cancel", 60_000)(Object.assign(new Error("x"), { code: "ETIMEDOUT" }), onWrite);
    expect(onWrite.body.message).toMatch(/may still be completing, so check before trying again/);

    const onRead = fakeRes("GET");
    makeProxyErrorHandler("read", 30_000)(Object.assign(new Error("x"), { code: "ETIMEDOUT" }), onRead);
    expect(onRead.body.message).toBe("The server took too long to answer. Try again in a moment.");

  });

  it("tells an unreachable write that the outcome is unknown, and a read that it could not reach the server", () => {
    // The arm that used to print "This request changed nothing" for both methods. A gateway that
    // never reached the upstream cannot know a write changed nothing, which is what the timeout arm
    // above already refuses to claim.
    const write = fakeRes("POST");
    makeProxyErrorHandler("write", 30_000)(resetError(), write);
    expect(write.body.message).toBe(
      "The server could not be reached. We cannot tell whether this request went through, so check before trying again.",
    );

    const read = fakeRes("GET");
    makeProxyErrorHandler("read", 30_000)(resetError(), read);
    expect(read.body.message).toBe(
      "The server could not be reached. Try again in a moment.",
    );
  });

  it("does not tell a read that a page failed, because the gateway cannot see the page", () => {
    // The sentence used to end "so this page could not be loaded", and the gateway sees one
    // request fail, not the page that made it. A buyer's search page with nine products on
    // screen lost a background notifications poll and was told the page could not be loaded,
    // once per retry; a seller's dashboard lost the same poll over a balance card that had
    // already printed the figure. Whether a page loaded is a fact the surface has and this
    // handler does not, so the sentence names the read and the surface says the rest.
    const read = fakeRes("GET");
    makeProxyErrorHandler("read", 30_000)(resetError(), read);
    const sentence = String(read.body.message);
    expect(sentence).toBe("The server could not be reached. Try again in a moment.");
    expect(sentence).not.toMatch(/page|document|screen|could not be loaded/i);
    // The write arm is untouched: the uncertainty it names is still the point of it.
    const write = fakeRes("POST");
    makeProxyErrorHandler("write", 30_000)(resetError(), write);
    expect(String(write.body.message)).toMatch(/cannot tell whether this request went through/);
  });

  it("answers an unanswered request only with one of the sentences it is allowed to say", () => {
    // An allowlist, not a ban on "changed nothing". The ban was measured green against an arm that
    // said "Nothing was changed." - the same claim, in words the pattern did not contain - so the
    // case answered a slightly different question from the one its comment claimed. Naming the class
    // is what holds: every method and both failure arms must produce one of these four sentences, so
    // a new arm cannot reach a seller without being added here deliberately.
    //
    // The class of defect this belongs to, because it is the third of its kind in one day: an
    // assertion about the absence of a thing has to name the thing's class, not one spelling of it.
    const allowed = new Set([
      // timed out - a read submitted nothing, so it is told to try again
      "The server took too long to answer. Try again in a moment.",
      // timed out - a write may have been carried out before the answer was lost
      "The server took too long to answer. This request may still be completing, so check before trying again.",
      // unreachable - a read loaded nothing, and says so without claiming anything changed
      "The server could not be reached. Try again in a moment.",
      // unreachable - a write may have arrived, which the gateway cannot know
      "The server could not be reached. We cannot tell whether this request went through, so check before trying again.",
    ]);
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
      for (const err of [resetError(), Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })]) {
        const res = fakeRes(method);
        makeProxyErrorHandler("mount", 30_000)(err, res);
        expect(allowed.has(String(res.body.message))).toBe(true);
      }
    }
  });

  it("reads a start stamp the shared decorator helper wrote", () => {
    const req: any = {};
    expect(proxyStartedAt(req)).toBe(0);
    stampProxyStart(req);
    expect(Date.now() - proxyStartedAt(req)).toBeLessThan(1_000);
  });

  // The pair that drifted once: the mount had the handler without the stamp.
  it("every mount that has the error handler also stamps its start", () => {
    const source = readFileSync(join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");
    const handlerMounts = source.match(/proxyErrorHandler:/g) || [];
    const stamps = source.match(/stampProxyStart\(/g) || [];
    expect(handlerMounts.length).toBeGreaterThan(0);
    // One stamp inside makeProxyOptions covers every handler built from it, so
    // the counts only balance if every hand-built mount stamps its own. A count
    // of "at least two" would pass with a third hand-built mount unstamped,
    // which is exactly the drift this test exists to catch.
    expect(stamps.length).toBeGreaterThanOrEqual(handlerMounts.length);
    expect(source).toMatch(/makeProxyErrorHandler\('POST \/order\/api\/create-order/);
    const webhookMount = source.slice(
      source.indexOf('"/order/api/create-order"'),
      source.indexOf("app.use(express.json"),
    );
    expect(webhookMount).toContain("stampProxyStart(srcReq)");
    expect(webhookMount).toContain("timeout: WEBHOOK_TIMEOUT_MS");
  });

  it("keeps the webhook leash above the handler's worst case", () => {
    const source = readFileSync(join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");
    const leash = Number(
      (source.match(/PROXY_WEBHOOK_TIMEOUT_MS \|\| ([\d_]+)/) || [])[1]?.replace(/_/g, ""),
    );
    // The handler can spend ~18s: two Stripe calls at a 4s timeout with one
    // network retry. A leash under that answers 504 for a refund that is still
    // going to succeed.
    expect(leash).toBeGreaterThanOrEqual(20_000);
  });
});
