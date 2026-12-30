/**
 * @jest-environment node
 */
// A refund that fails is the only route to the row state that reads "not Paid and no refund
// recorded" - the three chargeback-loss arms on the case panel all describe it. Cancelling a paid
// card order refunds in full through the stripe stand-in, so it lands the row on the refunded arm
// instead, and the stub's decline counter had no way to be seeded from outside its own process. A
// drive that starts the stub as its own process (the browser checks do) held no reference to that
// map, so no drive could make a refund fail at all.
//
// This starts the stub the way a drive does, seeds a decline over HTTP, and reads it back. The two
// halves that matter are both here: a seeded intent declines the create it was seeded for, and an
// intent nobody seeded answers exactly as it did before the route existed.
import { spawn, type ChildProcess } from "child_process";
import net from "net";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const waitForStub = async (port: number) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__calls`);
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the stripe stub did not start on ${port}`);
};

let child: ChildProcess | null = null;
let base = "";

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(ROOT, "tests/e2e/stripe-stub-serve.mjs")], {
    cwd: ROOT,
    env: { ...process.env, STRIPE_STUB_PORT: String(port) },
    stdio: "ignore",
  });
  await waitForStub(port);
}, 20000);

afterAll(async () => {
  if (child) {
    child.kill("SIGKILL");
    child = null;
  }
});

const post = (route: string, body: unknown) =>
  fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const remaining = async (intent: string) => {
  const res = await fetch(`${base}/__seed/declines?payment_intent=${encodeURIComponent(intent)}`);
  const body = (await res.json()) as { remaining: number };
  return body.remaining;
};

// The provider's own routes read a form body, because that is what the client in this tree sends:
// `params` in the stub is `new URLSearchParams(raw)`, and a JSON body would arrive as one key with no
// `payment_intent` in it - which reads as "no intent" and answers 200 for a refund nobody asked for.
const createRefund = (intent: string) =>
  fetch(`${base}/v1/refunds`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ payment_intent: intent, amount: "100" }).toString(),
  });

describe("the stripe stand-in's decline seed", () => {
  it("declines the next refund create on an intent a run seeded, and spends the seed", async () => {
    const intent = "pi_seeded_once";
    const seeded = await post("/__seed/declines", { payment_intent: intent, count: 1 });
    expect(seeded.status).toBe(200);
    expect(await seeded.json()).toEqual({ seeded: 1 });
    expect(await remaining(intent)).toBe(1);

    const declined = await createRefund(intent);
    expect(declined.status).toBe(402);
    const body = (await declined.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("card_declined");
    expect(await remaining(intent)).toBe(0);

    // The seed is spent, not sticky: the next create on the same intent succeeds, which is what a
    // drive that wants one failed refund and then a retry depends on.
    const accepted = await createRefund(intent);
    expect(accepted.status).toBe(200);
  });

  it("declines as many creates as the seed asked for", async () => {
    const intent = "pi_seeded_twice";
    expect(await (await post("/__seed/declines", { payment_intent: intent, count: 2 })).json()).toEqual({ seeded: 2 });
    expect((await createRefund(intent)).status).toBe(402);
    expect((await createRefund(intent)).status).toBe(402);
    expect((await createRefund(intent)).status).toBe(200);
    expect(await remaining(intent)).toBe(0);
  });

  it("answers a refund create exactly as before on an intent nobody seeded", async () => {
    // The condition that makes this test tooling rather than a behaviour change: with nothing
    // seeded, the route that declines is never reached.
    const intent = "pi_never_seeded";
    expect(await remaining(intent)).toBe(0);
    const accepted = await createRefund(intent);
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as { status?: string; payment_intent?: string };
    expect(body.status).toBe("succeeded");
    expect(body.payment_intent).toBe(intent);
  });

  it("refuses a seed it cannot read rather than seeding nothing quietly", async () => {
    expect((await post("/__seed/declines", {})).status).toBe(400);
    expect((await post("/__seed/declines", { payment_intent: "pi_x", count: "two" })).status).toBe(400);
    expect((await post("/__seed/declines", { payment_intent: "pi_x", count: -1 })).status).toBe(400);
    const notJson = await fetch(`${base}/__seed/declines`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(notJson.status).toBe(400);
    // And the refusals left no seed behind.
    expect(await remaining("pi_x")).toBe(0);
  });

  it("reads the count back for an intent, so seeded and not-seeded are two different answers", async () => {
    const intent = "pi_read_back";
    await post("/__seed/declines", { payment_intent: intent, count: 3 });
    expect(await remaining(intent)).toBe(3);
    const missing = await fetch(`${base}/__seed/declines`);
    expect(missing.status).toBe(400);
  });
});
