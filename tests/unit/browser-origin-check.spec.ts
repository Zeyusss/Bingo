// The per-handler origin check a GET that writes carries (row 289).
//
// `originBackstop` cannot cover these: STATE_CHANGING_METHODS excludes GET by
// design, so a read that changes state is outside it. This file pins the three
// branches of the check that stands in its place, because the branch that matters
// most is the one that is easiest to get wrong - a request with no Origin header
// must not pass merely because the header is missing.
import express from "express";
import { once } from "events";
import { requireBrowserOrigin } from "@packages/middleware/require-browser-origin";

const ORIGIN = "http://localhost:3000";

const app = express();
app.get("/probe", requireBrowserOrigin, (_req, res) => res.status(200).json({ ok: true }));

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
});

const probe = (headers: Record<string, string> = {}) => fetch(`${base}/probe`, { headers });

describe("a GET that writes, and who may make it", () => {
  it("passes a browser request from one of our own origins", async () => {
    const res = await probe({ origin: ORIGIN, "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(200);
  });

  it("refuses a browser request whose Origin is not ours", async () => {
    const res = await probe({ origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ status: "error", message: "Unsupported request origin." });
  });

  it("passes a request from a page this service itself served", async () => {
    // Same-origin is not a cross-site request whatever CORS_ORIGINS names: this
    // is the confirm page posting back to the host that served it.
    const res = await probe({ origin: base, "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(200);
  });

  it("refuses a cross-site request that carries Sec-Fetch-Site and no Origin", async () => {
    // The branch a top-level navigation, an <img> or a prefetch exercises: Lax
    // cookies ride it, and there is no Origin header to judge.
    const res = await probe({ "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
  });

  it("passes a same-site request that carries Sec-Fetch-Site and no Origin", async () => {
    const res = await probe({ "sec-fetch-site": "same-site" });
    expect(res.status).toBe(200);
  });

  it("passes a caller with neither header, which is a script rather than a browser", async () => {
    const res = await probe();
    expect(res.status).toBe(200);
  });
});
