// The contact form's server route: it must send through the product's own mail
// path, refuse a request that is missing what it needs, and count what it sends
// in the shared store rather than in this process.
//
// The assertions that carry row 124 are the key ones: the route counts under
// `ratelimit:contact-form:*`, so every replica shares one counter and a restart
// does not forget it, and a caller who rotates x-forwarded-for gets no fresh
// allowance. Both fail on the tree before the fix, where the counter is a Map in
// this module keyed on the first header entry.

const sendEmail = jest.fn();
jest.mock("@packages/mail", () => ({ sendEmail: (...args: any[]) => sendEmail(...args) }));

// The Redis client behind RedisRateLimitStore. The functions are wrapped rather
// than handed over directly because the route is loaded fresh per test (it reads
// TRUST_PROXY when it loads), which re-runs this factory; the wrapper keeps one
// stable jest.fn per command for the assertions to read.
const incr = jest.fn();
const pexpire = jest.fn();
const pttl = jest.fn();
const decr = jest.fn();
const del = jest.fn();
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: (...args: any[]) => incr(...args),
    pexpire: (...args: any[]) => pexpire(...args),
    pttl: (...args: any[]) => pttl(...args),
    decr: (...args: any[]) => decr(...args),
    del: (...args: any[]) => del(...args),
  },
}));
// The store logs through this on a Redis error, and the logger constructs a Kafka
// producer when it loads. Neither belongs in a unit spec.
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const ROUTE = "../../apps/user-ui/src/app/api/contact/route";

const valid = {
  name: "A buyer",
  email: "buyer@example.com",
  phone: "0100",
  subject: "Where is my order",
  message: "It has been a week.",
  inquiryType: "order",
};

let counters: Map<string, number>;
let keys: string[];

// A fresh module per test: the route reads TRUST_PROXY when it loads, so the
// ladder's answer has to be part of the load, not something set afterwards.
const load = (
  trustProxy?: string,
  inbox: string | null = "contact@bingo.test",
): ((request: Request) => Promise<Response>) => {
  if (trustProxy === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = trustProxy;
  if (inbox === null) delete process.env.CONTACT_INBOX_EMAIL;
  else process.env.CONTACT_INBOX_EMAIL = inbox;
  jest.resetModules();
  return require(ROUTE).POST;
};

const post = (
  POST: (request: Request) => Promise<Response>,
  body: Record<string, unknown> = valid,
  forwardedFor?: string,
) =>
  POST(
    new Request("http://localhost:3000/api/contact", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CONTACT_INBOX_EMAIL;
  counters = new Map();
  keys = [];
  incr.mockImplementation(async (key: string) => {
    keys.push(key);
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return next;
  });
  pexpire.mockResolvedValue(1);
  pttl.mockResolvedValue(600_000);
  sendEmail.mockResolvedValue(true);
});

afterEach(() => {
  delete process.env.TRUST_PROXY;
  delete process.env.CONTACT_INBOX_EMAIL;
  jest.resetModules();
});

it("sends the message through the product's own mail path", async () => {
  const res = await post(load());

  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toEqual({ ok: true });
  expect(sendEmail).toHaveBeenCalledTimes(1);
  const [to, subject, template, data] = sendEmail.mock.calls[0];
  expect(to).toBeTruthy();
  expect(subject).toContain("Where is my order");
  expect(template).toBe("contact-message");
  expect(data).toMatchObject({
    name: "A buyer",
    email: "buyer@example.com",
    message: "It has been a week.",
  });
});

it("sends to the configured inbox, not to a default", async () => {
  await post(load(undefined, "contact@bingo.test"));

  expect(sendEmail.mock.calls[0][0]).toBe("contact@bingo.test");
});

it("refuses to send when no inbox is configured, and delivers nowhere", async () => {
  // Row 524: the route used to fall back to a personal address, so an unset
  // variable delivered visitor mail to one person. Unset must refuse instead,
  // and must not spend the caller's allowance on a request it will not send.
  //
  // Both buckets are reachable here on purpose: TRUST_PROXY is a hop count and
  // the caller sends an address, so the per-address bucket exists for this
  // request. The refusal has to come before either bucket is counted - not just
  // before the shared ceiling, which is the one a request without an address
  // would have spent.
  const res = await post(load("1", null), valid, "198.51.100.9");

  expect(res.status).toBe(503);
  expect(sendEmail).not.toHaveBeenCalled();
  expect(keys).toEqual([]);
  expect(counters.get("ratelimit:contact-form:address:198.51.100.9")).toBeUndefined();
  expect(counters.get("ratelimit:contact-form:all")).toBeUndefined();
});

it("warns once that the inbox is missing, so an operator has a trace", async () => {
  // A deployment that forgets the variable refuses every visitor and the only
  // person who finds out is the visitor, so the first refusal writes a line
  // naming the variable. Once, not per request: a busy site would otherwise bury
  // the trace in itself.
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const POST = load(undefined, null);
    const first = await post(POST);
    const second = await post(POST);

    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("CONTACT_INBOX_EMAIL");
    expect(line).toContain("503");
  } finally {
    warn.mockRestore();
  }
});

it("refuses a request with no message, and sends nothing", async () => {
  const res = await post(load(), { ...valid, message: "   " });

  expect(res.status).toBe(400);
  expect(sendEmail).not.toHaveBeenCalled();
});

it("refuses an address that is not an address", async () => {
  const res = await post(load(), { ...valid, email: "not-an-email" });

  expect(res.status).toBe(400);
  expect(sendEmail).not.toHaveBeenCalled();
});

it("says the message could not be sent when the mailer fails", async () => {
  sendEmail.mockResolvedValue(false);

  const res = await post(load());

  expect(res.status).toBe(502);
});

it("counts the send in the repo's shared store, under the contact-form prefix", async () => {
  await post(load());

  // The same store and the same `ratelimit:<prefix>:<key>` shape every other
  // limiter in the repo counts in, which is what makes the counter survive a
  // restart and be shared by every replica.
  expect(keys).toEqual(["ratelimit:contact-form:all"]);
});

it("refuses once the shared ceiling is spent, and says how long to wait", async () => {
  const POST = load();
  for (let i = 0; i < 20; i += 1) {
    expect((await post(POST, valid, `198.51.100.${i + 1}`)).status).toBe(200);
  }

  const blocked = await post(POST, valid, "198.51.100.200");

  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBeTruthy();
  expect(sendEmail).toHaveBeenCalledTimes(20);
});

it("gives a caller who rotates the forwarding header no fresh allowance without a trusted chain", async () => {
  const POST = load();
  for (let i = 0; i < 20; i += 1) await post(POST, valid, `203.0.113.${i + 1}`);

  // Twenty different addresses, one counter: with no proxy chain configured the
  // header is not read, so rotating it changes nothing.
  expect(new Set(keys)).toEqual(new Set(["ratelimit:contact-form:all"]));
  expect((await post(POST, valid, "203.0.113.250")).status).toBe(429);
});

it("with a trusted proxy, counts the address the proxy appended, not the one the caller wrote", async () => {
  const POST = load("1");
  // A proxy appends the peer it accepted the connection from, so the rightmost
  // entry is the one the caller cannot write. The leftmost entry is what the
  // caller sent, and it rotates in this loop.
  for (let i = 1; i <= 5; i += 1) {
    expect((await post(POST, valid, `10.0.0.${i}, 198.51.100.9`)).status).toBe(200);
  }

  const blocked = await post(POST, valid, "10.0.0.99, 198.51.100.9");

  expect(blocked.status).toBe(429);
  expect(sendEmail).toHaveBeenCalledTimes(5);
  expect(new Set(keys)).toEqual(
    new Set(["ratelimit:contact-form:address:198.51.100.9", "ratelimit:contact-form:all"]),
  );
});

it("does not let one address spend the shared ceiling with requests it refuses", async () => {
  const POST = load("1");
  for (let i = 0; i < 8; i += 1) await post(POST, valid, "198.51.100.9");

  // Five sends, three refusals at the address bucket, and the ceiling counted the
  // five that went on to send - not the eight that arrived.
  expect(counters.get("ratelimit:contact-form:all")).toBe(5);

  const other = await post(POST, valid, "198.51.100.10");

  expect(other.status).toBe(200);
  expect(counters.get("ratelimit:contact-form:all")).toBe(6);
});

it("trusts no address when the chain is configured but the header is missing", async () => {
  const POST = load("1");

  const res = await post(POST);

  expect(res.status).toBe(200);
  expect(keys).toEqual(["ratelimit:contact-form:all"]);
});

// The outage floor. RedisRateLimitStore answers a Redis failure with totalHits 0,
// which a successful INCR never returns, so this is exactly what the route sees
// when the shared store is down.
it("falls back to the in-process counter when the shared store cannot answer, and still refuses", async () => {
  incr.mockRejectedValue(new Error("redis down"));
  const POST = load("1");

  const statuses: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    statuses.push((await post(POST, valid, "198.51.100.9")).status);
  }

  // Exactly what this route allowed before the fix: five, then a refusal. A
  // request let through during an outage would be the fix making the outage
  // worse than the tree it replaced.
  expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  expect(sendEmail).toHaveBeenCalledTimes(5);
});

it("the outage floor still stops a caller who rotates the forwarding header", async () => {
  incr.mockRejectedValue(new Error("redis down"));
  const POST = load();

  for (let i = 0; i < 20; i += 1) await post(POST, valid, `203.0.113.${i + 1}`);

  const blocked = await post(POST, valid, "203.0.113.250");

  expect(blocked.status).toBe(429);
  expect(sendEmail).toHaveBeenCalledTimes(20);
});

it("does not wait ten seconds on a store that never answers, and counts in this process instead", async () => {
  // A Redis that is down does not reject: the client waits for a connection that
  // is not coming. Measured at ten seconds per request, which is a slower outage
  // than the one being handled, so the route stops waiting and counts here.
  incr.mockImplementation(() => new Promise(() => {}));
  const POST = load("1");

  const started = Date.now();
  const first = await post(POST, valid, "198.51.100.9");
  const elapsed = Date.now() - started;

  expect(first.status).toBe(200);
  // 1.5 s of deadline, not the client's ten seconds. The counting that happens
  // after the deadline is the same localRefusal the two tests above drive.
  expect(elapsed).toBeLessThan(4000);
  expect(sendEmail).toHaveBeenCalledTimes(1);
}, 20_000);
