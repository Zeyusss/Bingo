// The gateway's Origin check is the CSRF control the auth cookies lean on: it is
// the only one left when COOKIE_SAME_SITE=none or the UIs and API sit on sibling
// subdomains. It used to be inline in api-gateway main.ts, where nothing could
// test it and a refactor could drop it without a failing test.
import fs from "fs";
import http from "http";
import path from "path";
import express from "express";
import { originBackstop } from "../../packages/middleware/origin-backstop";

const ALLOWED = ["https://shop.example.com", " https://seller.example.com "];

let server: http.Server;
let base: string;
const hits: string[] = [];

beforeAll(async () => {
  const app = express();
  app.use(originBackstop(ALLOWED));
  // Stand-ins for a proxied mount and the gateway's own routes.
  app.use("/proxied", (req, res) => {
    hits.push(`${req.method} ${req.path}`);
    res.status(200).json({ ok: true });
  });
  app.post("/gateway-own", (_req, res) => res.status(200).json({ ok: true }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  hits.length = 0;
});

const send = (method: string, url: string, origin?: string) =>
  fetch(base + url, { method, headers: origin === undefined ? {} : { origin } });

const METHODS = ["POST", "PUT", "PATCH", "DELETE"];

describe("origin backstop", () => {
  it.each(METHODS)("refuses %s with a foreign Origin and never reaches the mount", async (method) => {
    const res = await send(method, "/proxied/x", "https://evil.example");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ status: "error", message: "Unsupported request origin." });
    expect(hits).toEqual([]);
  });

  it.each(METHODS)("lets %s through from an allowed Origin", async (method) => {
    expect((await send(method, "/proxied/x", "https://shop.example.com")).status).toBe(200);
    expect(hits).toEqual([`${method} /x`]);
  });

  it("trims the configured origins", async () => {
    expect((await send("POST", "/proxied/x", "https://seller.example.com")).status).toBe(200);
  });

  it("lets a request with no Origin through (API clients), which is why it is a backstop", async () => {
    expect((await send("POST", "/proxied/x")).status).toBe(200);
  });

  it("refuses the Origin the browser sends from a sandboxed or redirected context", async () => {
    expect((await send("POST", "/proxied/x", "null")).status).toBe(403);
  });

  it("compares the whole Origin: a trailing slash, other scheme or other port is foreign", async () => {
    for (const origin of ["https://shop.example.com/", "http://shop.example.com", "https://shop.example.com:8443"]) {
      expect((await send("POST", "/proxied/x", origin)).status).toBe(403);
    }
  });

  it("lets a form the API itself served post back, which is not a cross-site request", async () => {
    // The unsubscribe confirm page is rendered from the public API URL and posts
    // to it, so the browser sends the API's own origin - a host CORS_ORIGINS does
    // not name, because that list holds the *other* sites we accept. This is the
    // click every buyer made that used to be answered 403.
    const res = await send("POST", "/proxied/x", base);
    expect(res.status).toBe(200);
    expect(hits).toEqual(["POST /x"]);
  });

  it("treats the same host over the other scheme as same-origin, because TLS may end at the proxy", async () => {
    // Behind TLS termination the socket is http while the browser's Origin says
    // https; a scheme comparison would refuse every same-origin form there.
    const httpsOwn = base.replace(/^http:/, "https:");
    expect((await send("POST", "/proxied/x", httpsOwn)).status).toBe(200);
  });

  it("still refuses another port on the same host, and a name that only ends with ours", async () => {
    const otherPort = base.replace(/:\d+$/, ":9");
    expect((await send("POST", "/proxied/x", otherPort)).status).toBe(403);
    expect((await send("POST", "/proxied/x", "https://shop.example.com.evil.example")).status).toBe(403);
  });

  it("does not look at GET: a state change on a GET is outside this check", async () => {
    expect((await send("GET", "/proxied/x", "https://evil.example")).status).toBe(200);
  });

  it("applies to a path nothing handles and to the gateway's own routes, not only the mounts", async () => {
    // A bypass would hide in a path the proxies do not own.
    const unmatched = await send("POST", "/no-such-mount", "https://evil.example");
    expect(unmatched.status).toBe(403);
    const own = await send("POST", "/gateway-own", "https://evil.example");
    expect(own.status).toBe(403);
    // Without the foreign Origin the same paths answer for themselves.
    expect((await send("POST", "/no-such-mount")).status).toBe(404);
    expect((await send("POST", "/gateway-own")).status).toBe(200);
  });
});

describe("the gateway mounts it first", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const main = strip(fs.readFileSync(path.join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8"));

  it("registers the backstop once, with the CORS_ORIGINS list", () => {
    expect(main.match(/app\.use\(originBackstop\(corsOrigins\)\)/g)).toHaveLength(1);
  });

  it("registers it above every proxy mount, the Stripe webhook included, and above the body parsers", () => {
    const at = main.indexOf("app.use(originBackstop(corsOrigins))");
    expect(at).toBeGreaterThan(-1);
    const firstProxy = main.indexOf("proxy(");
    expect(firstProxy).toBeGreaterThan(-1);
    expect(at).toBeLessThan(firstProxy);
    expect(at).toBeLessThan(main.indexOf("express.json("));
    // Every mount that proxies is after it, not only the first.
    for (const m of main.matchAll(/app\.use\([^;]*?\bproxy\(/g)) {
      expect(m.index!).toBeGreaterThan(at);
    }
  });
});
