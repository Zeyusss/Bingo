import express from "express";
import http from "http";
import { AddressInfo } from "net";
import { applyExpress4Compat } from "../../packages/middleware/express4-compat";

// Express 5 changes that the services depended on in Express 4.
const start = async () => {
  const app = express();
  app.use(express.json());
  applyExpress4Compat(app);
  app.get("/q", (req, res) => res.json({ query: req.query }));
  app.post("/b", (req, res) => {
    const { name } = req.body; // used to throw on Express 5 when no body was sent
    res.json({ name: name ?? null, body: req.body });
  });
  // same shape as the blog-service fallback (a bare "*" path throws in Express 5)
  app.use((_req, res) => {
    res.status(404).json({ message: "Route not found" });
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
};

describe("Express 4 behaviour kept on Express 5", () => {
  let s: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => { s = await start(); });
  afterAll(async () => { await s.close(); });

  it("parses nested and array query strings like Express 4", async () => {
    const r = await fetch(`${s.base}/q?filters[price]=10&tags[]=a&tags[]=b&x=1`);
    expect(await r.json()).toEqual({ query: { filters: { price: "10" }, tags: ["a", "b"], x: "1" } });
  });

  it("gives handlers an empty body object when the request has no body", async () => {
    const r = await fetch(`${s.base}/b`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: null, body: {} });
  });

  it("still reads a JSON body", async () => {
    const r = await fetch(`${s.base}/b`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) });
    expect(await r.json()).toEqual({ name: "x", body: { name: "x" } });
  });

  it("answers 404 JSON for an unknown path through a path-less fallback", async () => {
    const r = await fetch(`${s.base}/nope/deep/path`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ message: "Route not found" });
  });
});
