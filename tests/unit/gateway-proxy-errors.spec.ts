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

    const unreachable = fakeRes("POST");
    makeProxyErrorHandler("write", 30_000)(resetError(), unreachable);
    expect(unreachable.body.message).toMatch(/changed nothing/);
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
