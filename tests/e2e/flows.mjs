// End to end checks against a locally started stack (see .github/workflows/e2e.yml).
// Test data only: throwaway users, a fake shop and product. No payment provider is called.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");
const { assertTestDatabase } = require("../support/test-database.js");
// This run deletes rows by query against whatever DATABASE_URL names, so the name has to
// say it is a test database before the first fixture is written or removed.
assertTestDatabase(process.env.DATABASE_URL, "tests/e2e/flows.mjs");
const bcrypt = require("bcryptjs");
const Redis = require("ioredis");
const WebSocket = require("ws");
import crypto from "crypto";
import http from "http";
import { spawn } from "child_process";
import { startStripeStub } from "./stripe-stub.mjs";
import { refundReconcileChecks } from "./refund-reconcile.mjs";
import { chargeRefundGateChecks } from "./charge-refund-gate.mjs";
import { couponClaimRaceChecks } from "./coupon-claim-races.mjs";
import { reconcileJobChecks } from "./jobs.mjs";
import { canonicalJobId } from "./job-id.mjs";
import { totp } from "./totp.mjs";
const { summaryLines } = require("./results-summary.js");
const { waitUntil, NOTIFY_MARKER_DEADLINE_MS, MAIL_DEADLINE_MS } = require("./wait-until.js");

// The address id every fixture order carries. It has to be ObjectId-shaped: `address.id` is
// `@db.ObjectId`, and `getOrderDetails` reads the address by this value whenever it is set, so the
// bare string it used to be ("addr") made that read raise P2023 and the error middleware answer 400
// "Invalid id." on a route that was working. No address row holds this id, so the read finds nothing
// and the order renders without one - which is all a fixture order has.
const FIXTURE_ADDRESS_ID = "000000000000000000000000";

const GATEWAY = process.env.E2E_GATEWAY || "http://localhost:8080";
// The chat socket goes through the gateway, because that is the only address a
// deploy publishes and the only way the socket reaches the service there. This
// used to be the chatting service's own port, so the check passed against a
// shape DEPLOY.md forbids - a socket that only works on a private port says
// nothing about the deployment, and the upgrade was never exercised.
const CHATTING_WS = process.env.E2E_CHATTING_WS || `${GATEWAY}/chatting`;
const MAIL = process.env.E2E_MAIL || "http://localhost:8025";
const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_DATABASE_URL);

const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
// each phase uses its own address range, so a phase never reuses an address the other one has limited
let ipCounter = process.argv[2] === "early" ? 10 : 20000;
const freshIp = () => `10.20.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

// minimal cookie jar
class Jar {
  constructor() { this.c = {}; }
  absorb(res) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (!value || /expires=thu, 01 jan 1970/i.test(line)) delete this.c[name];
      else this.c[name] = value;
    }
  }
  header() { return Object.entries(this.c).map(([k, v]) => `${k}=${v}`).join("; "); }
  // Copy the CSRF cookies from another jar, the way a browser carries the whole
  // set: when a flow copies a refresh cookie to model a second browser holding
  // the same session, the token for that session travels with it.
  adopt(other) {
    for (const [k, v] of Object.entries(other.c)) if (/csrf/i.test(k)) this.c[k] = v;
  }
}

// Row 297: the double-submit token a real client sends on a cookie-authenticated
// write. It reads the cookie of the role it is acting as, exactly as the UIs do
// (libs/auth/csrf-client readCsrfToken), and falls back to another app's cookie
// only when its own is missing - which is why most flows can pass no role: each
// jar here holds one role's session.
//
// Row 326: the fallback is not a substitute for matching the role. One browser
// can hold a buyer and a seller session at once, and the two tokens are not
// interchangeable - each is the HMAC of that role's refresh session, so the
// buyer's token is refused on a seller route even when it sits in the same jar.
// A flow that models that shared browser passes csrfRole and gets the role's own
// cookie, so the request carries what the UIs would carry.
const CSRF_COOKIE_BY_ROLE = { user: "csrf_token", seller: "seller_csrf_token", admin: "admin_csrf_token" };
const CSRF_COOKIES = Object.values(CSRF_COOKIE_BY_ROLE);
const csrfFor = (jar, role) => {
  if (!jar) return undefined;
  if (role) return jar.c[CSRF_COOKIE_BY_ROLE[role]];
  for (const name of CSRF_COOKIES) if (jar.c[name]) return jar.c[name];
  return undefined;
};

const call = async (method, path, { jar, body, ip, headers = {}, csrf = true, csrfToken, csrfRole } = {}) => {
  // The header a browser client would send, from the cookie the server set. A
  // flow can opt out (csrf: false) to prove the check refuses, pin an old value
  // (csrfToken) to prove rotation, or name the role it is acting as (csrfRole)
  // when the jar holds more than one session.
  const token = csrf === false ? undefined : csrfToken ?? csrfFor(jar, csrfRole);
  const res = await fetch(GATEWAY + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip ?? freshIp(),
      ...(jar ? { cookie: jar.header() } : {}),
      ...(token && !["GET", "HEAD"].includes(method) ? { "x-csrf-token": token } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  jar?.absorb(res);
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const otpFromMail = async (to) => {
  for (let i = 0; i < 30; i++) {
    const list = await (await fetch(`${MAIL}/api/v1/messages`)).json();
    const hit = (list.messages || []).find((m) => (m.To || []).some((t) => t.Address === to));
    if (hit) {
      const msg = await (await fetch(`${MAIL}/api/v1/message/${hit.ID}`)).json();
      const m = /<h2>\s*(\d+)\s*<\/h2>/.exec(msg.HTML || "");
      if (m) return m[1];
    }
    await sleep(500);
  }
  throw new Error(`no OTP mail for ${to}`);
};

// How many mails with this subject the buyer has. Counted rather than "some
// arrived", because a paid order that emails twice is the bug this checks.
// The catcher in this workflow is Mailpit, and its message summaries carry a
// top-level `Subject` string and a `To` array, not the Content tree MailHog
// nests them in. Reading Content here is why a count came back 0 while the
// mail was sitting in the catcher.
const mailFor = async (to) => {
  // Mailpit pages its list, and by this point the suite has sent a lot of OTP
  // mail: ask for enough of it that an older confirmation is still counted.
  const list = await (await fetch(`${MAIL}/api/v1/messages?limit=500`)).json();
  return (list.messages || []).filter((m) => (m.To || []).some((t) => t.Address === to));
};

// What the catcher actually holds for this address, so a wrong count says why.
const mailSample = async (to) =>
  (await mailFor(to)).slice(0, 5).map((m) => String(m.Subject ?? ""));

const mailCount = async (to, subject) =>
  (await mailFor(to)).filter((m) => String(m.Subject ?? "").includes(subject)).length;

// Confirmations that name one order. The sweep also sends the confirmations of
// the cash on delivery orders this same buyer placed earlier in the suite, and
// they land after the card payment starts, so counting every confirmation the
// buyer has would count other orders' mail as this payment's duplicates. The
// order id is in the body (the tracking link carries it), so the count is of
// mail about this order only.
const mailNaming = async (to, subject, orderId) => {
  const hits = (await mailFor(to)).filter((m) => String(m.Subject ?? "").includes(subject));
  let naming = 0;
  for (const m of hits) {
    const msg = await (await fetch(`${MAIL}/api/v1/message/${m.ID}`)).json();
    if (`${msg.HTML ?? ""}${msg.Text ?? ""}`.includes(orderId)) naming += 1;
  }
  return naming;
};

// The confirmation is owed by the claim and sent by the notifications job, not
// by the webhook, so it arrives on the job's schedule rather than at once.
// Waiting for it is what proves the marker really does get swept.
//
// The deadline is longer than one sweep interval plus a batch, not just longer
// than the interval: the resend waits for the next tick, and the tick starts the
// whole batch before it reaches this order. 180s left 60s of slack on a box where
// a batch can take that long, which is a case that fails on the machine's mood.
const waitForMailNaming = async (to, subject, orderId, atLeast, timeoutMs = MAIL_DEADLINE_MS) =>
  waitUntil({
    read: () => mailNaming(to, subject, orderId),
    ok: (count) => count >= atLeast,
    deadlineMs: timeoutMs,
  });

// The sweep marks the order AFTER it mails it, and after it writes the seller's and
// the admin's notifications (order-notifications.job.ts: `sendEmail` at :188, then
// the notification writes, then `stampNotified` at :442). So "the mail is in the
// catcher" and "the order reads notified" are milliseconds apart on an idle box and
// seconds apart under load, and reading the second one once, straight after the
// first, is a coin flip whose odds are that window over the 5s poll.
//
// The deadline is deliberately shorter than the sweep interval: an order whose stamp
// failed is mailed again on the next tick and stamped then, so a deadline longer than
// one interval would let the second mail satisfy this and hide the failure the case
// exists to catch. The unit spec pins that relationship against the job's own cron.
const waitForNotified = async (orderId, timeoutMs = NOTIFY_MARKER_DEADLINE_MS) =>
  waitUntil({
    read: () => prisma.orders.findUnique({ where: { id: orderId } }),
    ok: (row) => row?.notifiedAt != null,
    deadlineMs: timeoutMs,
  });

// Stripe signs `${timestamp}.${rawBody}` with the webhook secret; the service
// verifies exactly that, so the flow has to sign the bytes it sends.
const signStripe = (rawBody) => {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET || "whsec_dummy")
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
};

const results = [];
// A check passes, fails, or pins behaviour the product does not enforce. The third state exists
// because a check that passes while its own name says the behaviour is not enforced is a line in
// a report claiming coverage it does not have - so a pinned check prints PINNED, says in the
// table that it is not coverage, and is counted apart from the passes. The runner lives in
// ./check-runner.js so the throw path can be driven by a spec: a pinned check that throws is an
// ordinary failure, and that is the only thing that stops the state being a permanent excuse.
const { runCheck } = require("./check-runner.js");
const check = (name, fn, options) => runCheck(results, name, fn, options);
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const expectStatus = (r, ok, label) =>
  expect(ok.includes(r.status), `${label}: got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);

// Every fixture identity the suite creates has to be per-run, or the second run on the
// same database dies inside the fixture instead of testing anything: a fixed phone is a
// unique-constraint error, and a fixed image file id is an already-attached refusal. The
// seller-signup phone was the last one left fixed, which is row 1752 - the suite could not
// run twice - so it moves here too and the close condition for that row is two runs of the
// suite against the same database with the same result.
//
// A counter seeded from the run id, not a clock slice and not a draw.
//
// A clock slice repeats every sixteen minutes forty seconds, so two runs starting in the
// same millisecond of that cycle build the same phone. A draw does not repeat on a cycle,
// but it collides with probability k squared over two million for k fixtures in one run,
// and the failure is a unique-constraint error inside a fixture - the bug this file exists
// to remove, only rarer, which is worse than the steady one because it is harder to believe
// when it happens.
//
// The run id is unique per run by construction (every fixture identity above already depends
// on it), so it seeds the six digits and the counter walks forward from there. That is a
// guarantee WITHIN a run - every fixture takes a fresh seq, so two fixtures in one run cannot
// share a number whatever the seed - and a probability ACROSS runs, not a guarantee: two runs
// whose seeds land within about five of each other collide, at roughly k squared over two
// million for k fixtures, which is about what the draw it replaces costs. The mix is a
// multiply-xor rather than a sum, because run ids are milliseconds in base 36 and adjacent
// runs differ in their last character, so a sum starts them a few numbers apart - the
// collision again, for any run with more than a handful of fixtures.
//
// No figure here, deliberately. Over the forty consecutive run ids in the 8-10 December log
// the smallest gap between two runs' starting points was 104,760, but that is an observation
// about that sample rather than a property of the mix: resampled at one-minute spacing the
// same measurement finds gaps of ten, and two thousand run ids a minute apart produce two
// identical starting points. A number that reads as a guarantee is the thing this comment is
// here to stop people believing.
const phoneStart = (() => {
  let h = 0x811c9dc5;
  for (const ch of String(run)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 1_000_000;
})();
let phoneSeq = 0;
const sparePhone = (n) =>
  `2010${String((phoneStart + phoneSeq++) % 1_000_000).padStart(6, "0")}${String(n).padStart(2, "0")}`;

const state = {};
const user = { name: "E2E User", email: `user-${run}@bingo.test`, phone: "201012345678", password: PASSWORD };
const seller = { name: "E2E Seller", email: `seller-${run}@bingo.test`, phone_number: sparePhone(90), country: "EG", password: PASSWORD };
const adminEmail = `admin-${run}@bingo.test`;


const MODE = process.argv[2] || "main";

// The Stripe stub the services are pointed at (STRIPE_API_HOST/PORT/PROTOCOL in
// the workflow). Started here with the other fixtures: a check that reaches the
// provider before the refund checks must not find the port closed.
const stripeStub = await startStripeStub();

// ---------- health and readiness ----------
await check("health: every service answers /health and /ready", async () => {
  const gw = await fetch(GATEWAY + "/health");
  expect(gw.status === 200, `gateway /health returned ${gw.status}`);
  const services = [
    ["auth", 6001, true],
    ["product", 6002, true],
    ["seller", 6003, false],
    ["order", 6004, true],
    ["admin", 6005, false],
    ["chatting", 6006, true],
    ["recommendation", 6007, false],
    ["blog", 6009, false],
  ];
  for (const [name, port, usesRedis] of services) {
    const h = await fetch(`http://localhost:${port}/health`);
    expect(h.status === 200, `${name} /health returned ${h.status}`);
    const r = await fetch(`http://localhost:${port}/ready`);
    const body = await r.json().catch(() => ({}));
    expect(r.status === 200, `${name} /ready returned ${r.status} ${JSON.stringify(body).slice(0, 120)}`);
    expect(body.checks?.database === "ok", `${name} database check: ${JSON.stringify(body.checks)}`);
    if (usesRedis) expect(body.checks?.redis === "ok", `${name} redis check: ${JSON.stringify(body.checks)}`);
  }
});

// ---------- gateway timeouts ----------
// A service that accepts the connection and never answers used to hang the
// buyer's request with no response at all: the proxies carried no timeout. These
// checks run their own gateway on a short leash, pointed at a listener that
// accepts and stays silent, then at a closed port, so both answers are real
// rather than stubbed.
const GATEWAY_DIST = "apps/api-gateway/dist";

const startGatewayOn = async (port, env) => {
  const child = spawn(process.execPath, ["main.js"], {
    cwd: GATEWAY_DIST,
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  try {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(`gateway on ${port} exited: ${log.slice(-300)}`);
      try {
        const r = await fetch(`http://localhost:${port}/gateway-health`);
        if (r.ok) return { child, log: () => log };
      } catch {}
      await sleep(100);
    }
    throw new Error(`gateway on ${port} never answered: ${log.slice(-300)}`);
  } catch (error) {
    child.kill();
    throw error;
  }
};

// Accepts the connection, reads the request, never answers.
const stall = http.createServer(() => {});
await new Promise((resolve) => stall.listen(0, "127.0.0.1", resolve));
const stallUrl = `http://127.0.0.1:${stall.address().port}`;

await check("gateway: a stalled upstream answers 504 in bounded time", async () => {
  const { child, log } = await startGatewayOn(8081, {
    PRODUCT_SERVICE_URL: stallUrl,
    PROXY_TIMEOUT_MS: "1500",
  });
  try {
    const started = Date.now();
    const r = await fetch("http://localhost:8081/product/api/get-products", { signal: AbortSignal.timeout(10000) });
    const took = Date.now() - started;
    const body = await r.json().catch(() => ({}));
    expect(r.status === 504, `a stalled upstream answered ${r.status} ${JSON.stringify(body).slice(0, 150)}`);
    expect(body.code === "upstream_timeout", `code is ${body.code}`);
    // A GET submitted nothing, so it is told to try again, not to confirm.
    expect(/try again/i.test(body.message || ""), `message reads: ${body.message}`);
    expect(took < 6000, `the answer took ${took}ms against a 1500ms leash`);
    expect(/timeout on \/product/.test(log()), `no timeout was logged with its mount: ${log().slice(-400)}`);
  } finally {
    child.kill();
  }
});

await check("gateway: an unreachable upstream answers 502, not a hang", async () => {
  const { child } = await startGatewayOn(8082, {
    PRODUCT_SERVICE_URL: "http://127.0.0.1:1",
    PROXY_TIMEOUT_MS: "1500",
  });
  try {
    const r = await fetch("http://localhost:8082/product/api/get-products", { signal: AbortSignal.timeout(10000) });
    const body = await r.json().catch(() => ({}));
    expect(r.status === 502, `a closed port answered ${r.status} ${JSON.stringify(body).slice(0, 150)}`);
    expect(body.code === "upstream_unreachable", `code is ${body.code}`);
  } finally {
    child.kill();
  }
});

await check("gateway: a timed-out POST says the request may still be completing", async () => {
  const { child } = await startGatewayOn(8083, {
    ORDER_SERVICE_URL: stallUrl,
    PROXY_TIMEOUT_MS: "1500",
  });
  try {
    const r = await fetch("http://localhost:8083/order/api/confirm-cash-on-delivery", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "00000000-0000-0000-0000-000000000000" }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await r.json().catch(() => ({}));
    expect(r.status === 504, `a stalled POST answered ${r.status}`);
    // The money rule: a timed-out POST may have done its work and lost only the
    // answer, so it must not read as "failed, try again".
    expect(/may still be completing/i.test(body.message || ""), `message reads: ${body.message}`);
    expect(!/try again in a moment/i.test(body.message || ""), `a POST got the GET wording: ${body.message}`);
  } finally {
    child.kill();
  }
});

await new Promise((resolve) => stall.close(resolve));

if (MODE === "early") {
  // Runs right after the stack starts, before anything else uses the login limiter.
  const jwt = require("jsonwebtoken");
  const admin = await prisma.users.create({
    data: { name: "E2E Admin", email: adminEmail, phone: "201000000001", password: await bcrypt.hash(PASSWORD, 10), role: "admin" },
  });
  const sign = (id, role) => jwt.sign({ id, role }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "15m" });

const openSocket = (cookie) =>
  new Promise((resolve) => {
    const ws = new WebSocket("ws://localhost:6008", { headers: cookie ? { Cookie: cookie } : {} });
    ws.on("open", () => { ws.close(); resolve("open"); });
    ws.on("unexpected-response", (_req, res) => resolve(`http ${res.statusCode}`));
    ws.on("error", () => resolve("error"));
    setTimeout(() => resolve("timeout"), 5000);
  });

await check("auth service limiter counts each client, not the gateway", async () => {
  // 14 refresh calls, each from a different client address
  let limited = 0;
  for (let i = 0; i < 14; i++) {
    const r = await call("POST", "/api/refresh-token", { body: { role: "user" } });
    if (r.status === 429) limited++;
  }
  expect(limited === 0, `${limited} of 14 refresh calls from different clients were limited`);
});



await check("logger socket: no cookie and user cookie are refused, admin cookie is accepted", async () => {
  const none = await openSocket();
  expect(none === "http 401", `no cookie: ${none}`);
  const asUser = await openSocket(`access_token=${sign(admin.id, "user")}`);
  expect(asUser === "http 401", `user cookie: ${asUser}`);
  const asAdmin = await openSocket(`admin_access_token=${sign(admin.id, "admin")}`);
  expect(asAdmin === "open", `admin cookie: ${asAdmin}`);
});

// ---------- rate limits (last, they use up the budget) ----------
await check("gateway: refresh calls are not limited like logins", async () => {
  const ip = freshIp();
  let limited = 0;
  for (let i = 0; i < 8; i++) {
    const r = await call("POST", "/api/refresh-token", { ip, body: { role: "user" } });
    if (r.status === 429) limited++;
  }
  expect(limited === 0, `${limited} of 8 refresh calls got 429`);
});

await check("gateway: repeated logins from one address are limited", async () => {
  const ip = freshIp();
  let limited = 0;
  for (let i = 0; i < 8; i++) {
    const r = await call("POST", "/api/login-user", { ip, body: { email: "nobody@bingo.test", password: "x" } });
    if (r.status === 429) limited++;
  }
  expect(limited > 0, "no 429 after 8 logins from one address");
});

  const failedEarly = results.filter((r) => !r.ok);
  // The header comes from whichever phase writes first; the count comes once, from the last.
  fs.appendFileSync("e2e-results.md", summaryLines(results, { header: true, footer: false }).join("\n") + "\n");
  await prisma.$disconnect();
  redis.disconnect();
  process.exit(failedEarly.length ? 1 : 0);
}

// ---------- seed (test only) ----------
await check("seed: admin user, shop, product, blog", async () => {
  state.admin = await prisma.users.create({
    data: { name: "E2E Admin", email: adminEmail, phone: "201000000001", password: await bcrypt.hash(PASSWORD, 10), role: "admin" },
  });
});

// ---------- user signup with OTP ----------
await check("user signup sends a 6 digit OTP", async () => {
  const r = await call("POST", "/api/user-registration", { body: user });
  expectStatus(r, [200], "registration");
  state.otp = await otpFromMail(user.email);
  expect(/^\d{6}$/.test(state.otp), `OTP is "${state.otp}", expected 6 digits`);
});

await check("wrong OTP is counted, right OTP creates the user", async () => {
  const bad = await call("POST", "/api/verify-user", { body: { ...user, otp: state.otp === "000000" ? "111111" : "000000" } });
  expectStatus(bad, [400], "wrong otp");
  expect(/2 attempts remaining/.test(JSON.stringify(bad.json)), `message was ${JSON.stringify(bad.json)}`);
  const ok = await call("POST", "/api/verify-user", { body: { ...user, otp: state.otp } });
  expectStatus(ok, [200, 201], "verify");
  const again = await call("POST", "/api/verify-user", { body: { ...user, otp: state.otp } });
  expect(again.status >= 400, "the same OTP worked twice");
});

// ---------- login, refresh, logout ----------
const userJar = new Jar();
await check("user login sets access and refresh cookies", async () => {
  // Kafka is not reachable in this job (dummy keys), logging must not make requests wait
  const started = Date.now();
  const r = await call("POST", "/api/login-user", { jar: userJar, body: { email: user.email, password: user.password } });
  expectStatus(r, [200], "login");
  expect(Date.now() - started < 10000, `login took ${Date.now() - started} ms with Kafka down`);
  expect(userJar.c.access_token && userJar.c.refresh_token, "cookies missing");
  const me = await call("GET", "/api/logged-in-user", { jar: userJar });
  expectStatus(me, [200, 201], "logged-in-user");
  state.userId = me.json?.user?.id;
  expect(!JSON.stringify(me.json).includes("$2"), "logged-in-user returned the password hash");
});

// Row 297: the token is what makes a cookie-authenticated write prove it came
// from our own page. Refused without it, accepted with it, and dead once the
// session it was minted for is replaced.
const wrongPassword = { currentPassword: "not-the-password", newPassword: "Whatever123!", confirmPassword: "Whatever123!" };

await check("a cookie-authenticated write is refused without the CSRF token", async () => {
  const r = await call("POST", "/api/change-password", { jar: userJar, csrf: false, body: wrongPassword });
  expect(r.status === 403, `write without a token returned ${r.status}`);
  expect(r.json?.code === "CSRF_TOKEN_MISSING", `code was ${JSON.stringify(r.json?.code)}`);
  // The refusal hands a live session a token, so a cold tab can retry once.
  expect(userJar.c.csrf_token, "the refusal did not set a token");
  // ... and the same request with the token reaches the handler, which answers
  // for the password rather than for the token.
  const ok = await call("POST", "/api/change-password", { jar: userJar, body: wrongPassword });
  expect(ok.status !== 403, `write with a token was still refused: ${ok.status}`);
});

await check("a refresh without the CSRF token is refused, and one with it is not", async () => {
  // The refresh route is the one that matters most: it is what keeps a session
  // alive, and it is the call each axios instance makes through withCsrfRetry.
  // Pinned by behaviour so a later merge that drops the wrapper fails here rather
  // than after fifteen minutes in production.
  const refused = await call("POST", "/api/refresh-token", { jar: userJar, csrf: false, body: { role: "user" } });
  expect(refused.status === 403, `refresh without a token returned ${refused.status}`);
  expect(refused.json?.code === "CSRF_TOKEN_MISSING", `code was ${JSON.stringify(refused.json?.code)}`);
  const allowed = await call("POST", "/api/refresh-token", { jar: userJar, body: { role: "user" } });
  expectStatus(allowed, [200, 201], "refresh with the token");
});

await check("the CSRF token rotates with the session", async () => {
  const before = userJar.c.csrf_token;
  const r = await call("POST", "/api/refresh-token", { jar: userJar, body: { role: "user" } });
  expectStatus(r, [200, 201], "refresh");
  expect(userJar.c.csrf_token && userJar.c.csrf_token !== before, "the token did not rotate with the session");
  const stale = await call("POST", "/api/change-password", { jar: userJar, csrfToken: before, body: wrongPassword });
  expect(stale.status === 403, `the token from the previous session was accepted: ${stale.status}`);
  const fresh = await call("POST", "/api/change-password", { jar: userJar, body: wrongPassword });
  expect(fresh.status !== 403, `the new token was refused: ${fresh.status}`);
});

await check("refresh rotates the token and a replayed old token revokes the family", async () => {
  const oldRefresh = userJar.c.refresh_token;
  const oldCsrf = userJar.c.csrf_token;
  const r = await call("POST", "/api/refresh-token", { jar: userJar, body: { role: "user" } });
  expectStatus(r, [200, 201], "refresh");
  expect(userJar.c.refresh_token && userJar.c.refresh_token !== oldRefresh, "refresh token was not rotated");
  // The second browser holds the pair that existed before the refresh: the old
  // refresh cookie and the token minted for it. Adopting after the refresh would
  // hand it the new token and the replay would be refused for CSRF instead of
  // being recognised as a replay - which is what the run showed.
  const second = new Jar();
  second.c.refresh_token = oldRefresh;
  second.c.csrf_token = oldCsrf;
  const r2 = await call("POST", "/api/refresh-token", { jar: second, body: { role: "user" } });
  expect(r2.status >= 400, `replayed rotated token returned ${r2.status}`);
  // the replay revoked the whole family, so the session minted a moment ago is dead too
  const r3 = await call("POST", "/api/refresh-token", { jar: userJar, body: { role: "user" } });
  expect(r3.status >= 400, `family revocation check returned ${r3.status}`);
  const relogin = await call("POST", "/api/login-user", { jar: userJar, body: { email: user.email, password: user.password } });
  expectStatus(relogin, [200], "login after family revocation");
});

await check("refresh asked for another role does not use the user cookie", async () => {
  const j = new Jar();
  j.c.refresh_token = userJar.c.refresh_token;
  j.adopt(userJar);
  const r = await call("POST", "/api/refresh-token", { jar: j, body: { role: "admin" } });
  expect(r.status >= 400, `got ${r.status}, an admin refresh succeeded with a user cookie`);
});

// Row 326: the refusal a client can recover from is a 403 with a fresh token.
// The other case is a browser holding an access cookie and no refresh session at
// all: nothing is going to mint a token for it, so no retry helps, and a 403
// there is a write the UI retries forever. It answers 401 SESSION_MISSING - the
// status every client already treats as "sign in again" - and clears the dead
// access cookie on the way out.
await check("a write with no refresh session says the session is gone, not that the token is missing", async () => {
  const orphan = new Jar();
  orphan.c.access_token = userJar.c.access_token;
  // The token is copied too: it cannot outlive the session it was minted for,
  // and holding one must not turn the answer back into a 403.
  orphan.c.csrf_token = userJar.c.csrf_token;
  const r = await call("PUT", "/api/update-user-profile", { jar: orphan, body: { name: "Nobody" } });
  expect(r.status === 401, `a write with no refresh session returned ${r.status}`);
  expect(r.json?.code === "SESSION_MISSING", `code was ${JSON.stringify(r.json?.code)}`);
  expect(!orphan.c.access_token, "the dead access cookie was left in the browser");
});

// Row 327: the three session-plumbing routes opt out of the CSRF refusal when the
// browser presents no refresh session that verifies at all (skipWhenNoSession).
// There is nothing to protect - the request cannot act as any identity - and the
// handler's own answer is the right one: "no refresh token" for a refresh, which
// also clears the cookie it was handed, and a logout that ends whatever the
// browser still had. Without the opt-out a signed-out browser got a CSRF 403
// where it used to get "no refresh token", and a dead refresh cookie was never
// cleared, so the client kept presenting it.
await check("refresh and both logouts answer for themselves when there is no session", async () => {
  const empty = new Jar();
  const refresh = await call("POST", "/api/refresh-token", { jar: empty, body: { role: "user" } });
  expect(refresh.status === 400, `a refresh with no session returned ${refresh.status}`);
  expect(refresh.json?.code !== "CSRF_TOKEN_MISSING", "a refresh with no session was refused as a CSRF failure");

  // A cookie that no longer verifies: the handler clears what the browser sent.
  const dead = new Jar();
  dead.c.refresh_token = "not-a-token";
  const stale = await call("POST", "/api/refresh-token", { jar: dead, body: { role: "user" } });
  expect(stale.status === 400, `a refresh with a dead cookie returned ${stale.status}`);
  expect(!dead.c.refresh_token, "the dead refresh cookie was left in the browser");

  for (const route of ["/api/logout-user", "/api/logout-seller"]) {
    const out = await call("POST", route, { jar: new Jar() });
    expect(out.status === 200, `${route} with no session returned ${out.status}`);
  }
});

await check("a token without an id (old format) is refused", async () => {
  const jwt = require("jsonwebtoken");
  const j = new Jar();
  j.c.refresh_token = jwt.sign({ id: state.userId, role: "user" }, process.env.REFRESH_TOKEN_SECRET, { expiresIn: "7d" });
  const r = await call("POST", "/api/refresh-token", { jar: j, body: { role: "user" } });
  expect(r.status >= 400, `got ${r.status}`);
});

await check("logout ends the access token too, on an account that never logged out", async () => {
  // Nothing writes tokenVersion except the logout bump, so a fresh account has
  // the column absent. Measured here rather than argued from the code: the guard
  // used to be a plain null, which matches no absent row, so the bump landed on
  // nothing and the access token stayed valid for the rest of its 15 minutes.
  const before = await prisma.users.findUnique({ where: { id: state.userId }, select: { tokenVersion: true } });
  expect(before.tokenVersion === null || before.tokenVersion === undefined, `a new account already has tokenVersion ${before.tokenVersion}`);

  const saved = userJar.c.refresh_token;
  const savedCsrf = userJar.c.csrf_token;
  const out = await call("POST", "/api/logout-user", { jar: userJar });
  expectStatus(out, [200], "logout");
  const j = new Jar();
  j.c.refresh_token = saved;
  j.c.csrf_token = savedCsrf;
  const r = await call("POST", "/api/refresh-token", { jar: j, body: { role: "user" } });
  expect(r.status >= 400, `refresh after logout returned ${r.status}`);

  const after = await prisma.users.findUnique({ where: { id: state.userId }, select: { tokenVersion: true } });
  expect(after.tokenVersion === 1, `after logout the stored tokenVersion is ${JSON.stringify(after.tokenVersion)}, expected 1`);

  await call("POST", "/api/login-user", { jar: userJar, body: { email: user.email, password: user.password } });
});

// ---------- seller ----------
const sellerJar = new Jar();
await check("seller signup with OTP and login", async () => {
  const r = await call("POST", "/api/seller-registration", { body: seller });
  expectStatus(r, [200], "seller registration");
  const otp = await otpFromMail(seller.email);
  expect(/^\d{6}$/.test(otp), `seller OTP is "${otp}"`);
  const v = await call("POST", "/api/verify-seller", { body: { ...seller, otp } });
  expectStatus(v, [200, 201], "verify-seller");
  state.seller = v.json?.seller;
  const l = await call("POST", "/api/login-seller", { jar: sellerJar, body: { email: seller.email, password: seller.password } });
  expectStatus(l, [200], "login-seller");
  const me = await call("GET", "/api/logged-in-seller", { jar: sellerJar });
  expectStatus(me, [200, 201], "logged-in-seller");
  expect(!JSON.stringify(me.json).includes("$2"), "logged-in-seller returned the password hash");
});

// The admin account has a second factor, so the password step answers with a challenge cookie
// and no session. This completes it the way a person's app does: a fresh admin enrols on the
// first sign-in (the server shows the key once, and this is the only place the harness sees it),
// and later sign-ins enter a code. No seam, no test-only bypass: the routes are the ones a
// browser calls.
const adminSecrets = new Map();
const signInAdmin = async (jar, email, password = PASSWORD) => {
  const login = await call("POST", "/api/login-admin", { jar, body: { email, password } });
  expectStatus(login, [200], "login-admin");
  if (login.json?.mfaEnrolmentRequired) {
    const start = await call("POST", "/api/admin-mfa/enrol/start", { jar, body: {} });
    expectStatus(start, [200], "admin-mfa enrol start");
    const secret = start.json?.secret;
    expect(typeof secret === "string" && secret.length >= 16, `enrol/start returned no key: ${start.text}`);
    adminSecrets.set(email, secret);
    const confirm = await call("POST", "/api/admin-mfa/enrol/confirm", { jar, body: { code: totp(secret) } });
    expectStatus(confirm, [200], "admin-mfa enrol confirm");
  } else if (login.json?.mfaRequired) {
    const secret = adminSecrets.get(email);
    expect(secret, `the harness has no authenticator key for ${email}`);
    const verify = await call("POST", "/api/admin-mfa/verify", { jar, body: { code: totp(secret) } });
    expectStatus(verify, [200], "admin-mfa verify");
  }
};

// A code inside the fifteen-minute window, which the money routes need before they will act.
// It is the same code a person types into the dialog, and it is entered through the same route.
const stepUpAdmin = async (jar, email) => {
  const secret = adminSecrets.get(email);
  expect(secret, `the harness has no authenticator key for ${email}`);
  const stepped = await call("POST", "/api/admin-mfa/step-up", { jar, body: { code: totp(secret) } });
  expectStatus(stepped, [200], "admin-mfa step-up");
};

const adminJar = new Jar();
await check("admin login", async () => {
  await signInAdmin(adminJar, adminEmail);
  expect(adminJar.c.admin_access_token && adminJar.c.admin_refresh_token, "admin cookies missing");
  // Row 299: this read is what hands the admin browser its CSRF cookie, exactly as
  // the admin UI's first page load does. Without it every admin write in this suite
  // would arrive with a session and no token once the services check it.
  const me = await call("GET", "/api/logged-in-admin", { jar: adminJar });
  expectStatus(me, [200, 201], "logged-in-admin");
  expect(adminJar.c.admin_csrf_token, "the admin CSRF cookie was not issued");
  // One code for the whole run: the money routes accept a code entered in the last fifteen
  // minutes, and a suite that re-entered one before every call would be testing the dialog.
  await stepUpAdmin(adminJar, adminEmail);
});

// ---------- delivery ----------
// A fresh environment has no administrator, and a zone with no price refuses every checkout with
// `shipping_zone_unpriced` - the right answer for a deployment, and the wrong one for a suite that
// has to reach the payment step. So this environment seeds the zone table and prices ONE zone: the
// fixtures deliver to Cairo, and Greater Cairo prices Cairo. The figure is a fixture for this
// environment and not a tariff - the seed ships every zone unpriced on purpose, because a price
// invented in code is charged to buyers as if an admin had chosen it - and every other zone stays
// unpriced, so a case that wants the refusal still has a destination to ask about.
const E2E_ZONE_PRICE_MINOR = 5000; // 50.00 EGP, in this environment only.
await check("seed: the zone table, with Greater Cairo priced so a checkout can be placed", async () => {
  const seeded = await call("POST", "/admin/api/shipping-zones/seed", { jar: adminJar, body: {} });
  expectStatus(seeded, [200], "seed the shipping zone table");
  expect(
    Array.isArray(seeded.json?.problems) && seeded.json.problems.length === 0,
    `the zone seed has problems: ${JSON.stringify(seeded.json?.problems)}`,
  );
  // The rate hangs off the zone's method, and a flat rate is a number of piastres.
  const priced = await call("PATCH", "/admin/api/shipping-zones/greater-cairo/rate", {
    jar: adminJar,
    body: { rateType: "flat", rateValue: E2E_ZONE_PRICE_MINOR },
  });
  expectStatus(priced, [200], "price the Greater Cairo zone");
  expect(
    priced.json?.rateValue === E2E_ZONE_PRICE_MINOR,
    `the rate did not land: ${priced.json?.rateValue}`,
  );
});

await check("seed: shop, product, blog", async () => {
  const s = await prisma.sellers.findUnique({ where: { email: seller.email } });
  state.sellerId = s.id;
  const shop = await prisma.shops.create({ data: { name: `Shop ${run}`, slug: `shop-${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: s.id } });
  state.shopId = shop.id;
  const mk = (suffix, stock) =>
    prisma.products.create({
      data: {
        title: `Mug ${suffix}`, slug: `mug-${run}-${suffix}`, category: "home", subCategory: "kitchen",
        short_description: "short", detailed_description: "long", stock, regular_price: 100, sale_price: 100,
        custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: shop.id,
      },
    });
  state.productA = await mk("a", 5);
  state.productB = await mk("b", 1);
  // An offer: started yesterday, ends next week. get-filtered-offers only lists
  // products with a past starting_date and a future ending_date, so without one
  // the /offers page, its filters, sort and pagination have no data to cover.
  const day = 24 * 60 * 60 * 1000;
  state.productOffer = await prisma.products.create({
    data: {
      title: `Lamp offer ${run}`, slug: `lamp-offer-${run}`, category: "home", subCategory: "lighting",
      short_description: "short", detailed_description: "long", stock: 5, regular_price: 200, sale_price: 150,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: shop.id,
      starting_date: new Date(Date.now() - day), ending_date: new Date(Date.now() + 7 * day),
    },
  });
  state.blog = await prisma.blog.create({ data: { title: `Draft ${run}`, content: "body", authorId: s.id, status: "Pending" } });
});

// ---------- search ----------
await check("product search finds the seeded product", async () => {
  // public search only lists shops of verified sellers (#259)
  await prisma.sellers.update({ where: { id: state.sellerId }, data: { isVerified: true } });
  const r = await call("GET", "/product/api/search-advanced?query=mug&page=1&limit=20");
  expectStatus(r, [200], "search-advanced");
  expect(JSON.stringify(r.json).includes(state.productA.id), "the seeded product is not in the results");
});

await check("the offers list returns the seeded offer", async () => {
  const r = await call("GET", "/product/api/get-filtered-offers?page=1&limit=12");
  expectStatus(r, [200], "get-filtered-offers");
  expect(JSON.stringify(r.json).includes(state.productOffer.id), "the seeded offer is not in the offers list");
  const miss = await call("GET", "/product/api/get-filtered-offers?page=1&limit=12&priceRange=1000,2000");
  expect(!JSON.stringify(miss.json).includes(state.productOffer.id), "the price filter did not exclude the offer");
});

// ---------- no password hashes in responses ----------
await check("public and admin responses never include a password hash", async () => {
  const leaks = [];
  for (const [jar, path] of [
    [null, "/product/api/get-filtered-shops?page=1&limit=10"],
    [null, `/seller/api/get-seller/${state.shopId}`],
    [adminJar, "/admin/api/get-all-admins"],
    [adminJar, "/admin/api/get-all-users"],
    [adminJar, "/admin/api/get-all-sellers"],
    [adminJar, `/admin/api/users/${state.userId}/details`],
    [adminJar, "/order/api/get-admin-orders"],
    [adminJar, "/blogs/admin/all"],
  ]) {
    const r = await call("GET", path, jar ? { jar } : {});
    if (JSON.stringify(r.json).includes("$2b$")) leaks.push(path);
  }
  expect(leaks.length === 0, `password hash found in: ${leaks.join(", ")}`);
});

// ---------- row 499: the cron page lists each job once ----------
// A service schedules a job under the name the registry publishes
// (`order-mark-abandoned`) and the job records its runs under the id it was written
// with (`order_mark_abandoned`). The page unioned the two spellings, so every job
// appeared twice - once with a name and no schedule, once with a schedule, no name,
// marked as though its service had stopped registering it.
//
// This is the disagreement measured where both sides are real: the page's own read,
// over the real registry and the real recorded set, rather than the unit spec's
// in-memory Map of the redis module. The count is checked against both sources and
// not against the page itself, because a count alone passes when two jobs collapse
// into one and another doubles.
await check("cron jobs: one row per job across both spellings", async () => {
  const r = await call("GET", "/admin/api/cron-jobs/all?limit=500", { jar: adminJar });
  expectStatus(r, [200], "cron-jobs/all");
  const rows = r.json?.data?.jobs ?? [];
  const total = r.json?.data?.pagination?.totalItems;
  expect(rows.length > 0, "the cron page returned no rows at all");

  // The same rule the page resolves through, imported rather than copied: a local
  // table here would let this check pass while the page disagreed with it.
  const canonical = canonicalJobId;

  const seen = new Map();
  for (const row of rows) {
    const key = canonical(row.id);
    expect(!seen.has(key), `two rows for ${key}: ${seen.get(key)} and ${row.id}`);
    seen.set(key, row.id);
  }

  // Both real sources, read here rather than taken from the page's answer.
  const registryFields = (await redis.hgetall("cron:registry")) ?? {};
  const registryIds = [];
  for (const raw of Object.values(registryFields)) {
    let specs = [];
    try { specs = JSON.parse(raw); } catch { continue; }
    for (const spec of Array.isArray(specs) ? specs : []) {
      if (spec?.name) registryIds.push(spec.name);
    }
  }
  const recordedIds = await redis.smembers("cron:recorded");
  expect(registryIds.length > 0, "the registry published no jobs, so this check would prove nothing");
  const distinct = new Set([...registryIds, ...recordedIds].map(canonical));

  expect(rows.length === distinct.size, `page lists ${rows.length} rows for ${distinct.size} distinct job ids`);
  expect(total === distinct.size, `pagination totalItems is ${total}, distinct job ids are ${distinct.size}`);

  const sweep = rows.filter((row) => canonical(row.id) === "case_sweep");
  expect(sweep.length === 1, `case_sweep appears ${sweep.length} times`);
  expect(Boolean(sweep[0].schedule), `case_sweep has no schedule: ${JSON.stringify(sweep[0])}`);
  expect(
    Boolean(sweep[0].name) && sweep[0].name !== sweep[0].id,
    `case_sweep is named by its raw id: ${sweep[0].name}`,
  );
});

// ---------- blog ----------
await check("seller can open their own Pending blog by id, the public route cannot", async () => {
  const mine = await call("GET", `/blogs/my-blogs/${state.blog.id}`, { jar: sellerJar });
  expectStatus(mine, [200], "seller route");
  const pub = await call("GET", `/blogs/${state.blog.id}`);
  expect(pub.status === 404 || pub.status === 403, `public route returned ${pub.status} for a Pending blog`);
});

await check("seller can edit their Pending blog, it stays Pending", async () => {
  const r = await call("PUT", `/blogs/${state.blog.id}`, { jar: sellerJar, body: { title: `Edited ${run}`, content: "<p>new body</p>" } });
  expectStatus(r, [200], "edit pending blog");
  const row = await prisma.blog.findUnique({ where: { id: state.blog.id } });
  expect(row.status === "Pending", `status after edit is ${row.status}`);
  expect(row.title === `Edited ${run}`, "title was not saved");
});

await check("a user cannot comment on a Pending blog", async () => {
  const r = await call("POST", `/blogs/${state.blog.id}/comments`, { jar: userJar, body: { content: "hello" } });
  expect(r.status >= 400, `comment on a Pending blog returned ${r.status}`);
});

// ---------- abandoned cart ----------
await check("abandoned-cart admin routes are admin only", async () => {
  const asUser = await call("GET", "/product/api/abandoned-cart/all", { jar: userJar });
  expect([401, 403].includes(asUser.status), `user got ${asUser.status}`);
  const asAdmin = await call("GET", "/product/api/abandoned-cart/all", { jar: adminJar });
  expectStatus(asAdmin, [200], "admin");
  const anon = await call("POST", "/product/api/abandoned-cart/track", { body: { userId: state.userId, items: [{}] } });
  expect([401, 403].includes(anon.status), `anonymous track got ${anon.status}`);
});

await check("opt-out is saved, respected by remove, and needs login", async () => {
  const anon = await call("PUT", "/product/api/abandoned-cart/opt-out");
  expect([401, 403].includes(anon.status), `anonymous opt-out got ${anon.status}`);
  const r = await call("PUT", "/product/api/abandoned-cart/opt-out", { jar: userJar });
  expectStatus(r, [200], "opt-out");
  await call("DELETE", "/product/api/abandoned-cart/remove", { jar: userJar });
  const row = await prisma.abandoned_carts.findUnique({ where: { userId: state.userId } });
  expect(row && row.emailOptOut === true, `row after remove: ${JSON.stringify(row)}`);
});

// ---------- cash on delivery and stock ----------
const makeOrder = async (product, quantity) => {
  const sessionId = `sess-${run}-${Math.random().toString(36).slice(2, 8)}`;
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId, userId: state.userId, products: [product.id], total: product.regular_price * quantity,
      status: "pending_payment", sessionId, shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  await redis.set(`payment-session:${sessionId}`, JSON.stringify({
    userId: state.userId, shippingAddressId: FIXTURE_ADDRESS_ID, sellers: [], totalAmount: order.total,
    // the confirm re-prices the session from this cart, so it has to hold the line the order was made from
    cart: [{ id: product.id, quantity, selectedOptions: {} }],
  }), "EX", 600);
  return { sessionId, order };
};

await check("cash on delivery places the order and takes stock once", async () => {
  const { sessionId, order } = await makeOrder(state.productA, 2);
  const r = await call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } });
  expectStatus(r, [201], "confirm");
  const p = await prisma.products.findUnique({ where: { id: state.productA.id } });
  expect(p.stock === 3, `stock is ${p.stock}, expected 3`);
  const o = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(o.status === "Pending", `order status ${o.status}`);
  const again = await call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } });
  expect(again.status >= 400, "second confirm succeeded");
  const p2 = await prisma.products.findUnique({ where: { id: state.productA.id } });
  expect(p2.stock === 3, `stock after second confirm is ${p2.stock}`);
});

await check("two confirms of one session end in one order, stock taken once, no 5xx", async () => {
  const { sessionId } = await makeOrder(state.productA, 1);
  const [x, y] = await Promise.all([
    call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } }),
    call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } }),
  ]);
  const statuses = [x.status, y.status].sort();
  expect(statuses[0] < 500 && statuses[1] < 500, `confirm race gave ${statuses}`);
  const wins = [x, y].filter((r) => r.status === 201).length;
  expect(wins === 1, `${wins} confirms succeeded (${statuses})`);
  const p = await prisma.products.findUnique({ where: { id: state.productA.id } });
  expect(p.stock === 2, `stock after confirm race is ${p.stock}, expected 2`);
});

await check("two cancels at once end in one cancel, stock back once, no 5xx", async () => {
  const { sessionId, order } = await makeOrder(state.productA, 1);
  const c = await call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } });
  expectStatus(c, [201], "confirm before cancel race");
  const [x, y] = await Promise.all([
    call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar }),
    call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar }),
  ]);
  const statuses = [x.status, y.status].sort();
  expect(statuses[0] < 500 && statuses[1] < 500, `cancel race gave ${statuses}`);
  const wins = [x, y].filter((r) => r.status === 200).length;
  expect(wins === 1, `${wins} cancels succeeded (${statuses})`);
  const p = await prisma.products.findUnique({ where: { id: state.productA.id } });
  expect(p.stock === 2, `stock after cancel race is ${p.stock}, expected 2`);
});

// ---------- what a cash on delivery cancel owes, and what it does not ----------
// Nothing is collected until the buyer hands over the cash, so an order cancelled
// while Pending owes no refund at all, and one cancelled after the cash was
// collected owes the whole total back to a person rather than to a provider. The
// double-cancel above asserts the stock and the status codes and never looks at
// the refund fields, so a cancel that wrote a refund on an unpaid order - or
// forgot one on a paid order - would have passed it.
await check("a COD cancel before the cash was collected writes no refund", async () => {
  const { sessionId, order } = await makeOrder(state.productA, 1);
  const c = await call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } });
  expectStatus(c, [201], "confirm the COD order");
  const cancel = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(cancel, [200], "cancel the COD order before the cash was collected");
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(after.status === "Cancelled", `the order is ${after.status}`);
  expect(
    after.refundStatus == null,
    `a cancel before the cash was collected wrote refundStatus ${after.refundStatus}`,
  );
  expect(
    after.refundOwedMinor == null,
    `a cancel before the cash was collected wrote refundOwedMinor ${after.refundOwedMinor}`,
  );
  expect(after.refundNote == null, `a cancel before the cash was collected wrote refundNote ${after.refundNote}`);
});

await check("a COD cancel after the cash was collected owes the total to a person", async () => {
  const order = await seedConfirmationOrder("cod-cancel-paid");
  const totalMinor = Math.round(order.total * 100);
  const cancel = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(cancel, [200], "cancel the paid COD order");
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(after.status === "Cancelled", `the order is ${after.status}`);
  // "manual", not "pending": the pending written inside the cancellation
  // transaction is the claim, and the handler computes the final status after the
  // provider step - for collected cash that is manual, because a person hands it
  // back. The lifecycle sweep only reads "pending", so it never touches a cash
  // row: manual is the end state, not a stage on the way to one.
  expect(after.refundStatus === "manual", `a paid COD cancel wrote refundStatus ${after.refundStatus}`);
  expect(
    after.refundOwedMinor === totalMinor,
    `the owed amount is ${after.refundOwedMinor}, expected ${totalMinor}`,
  );
  expect(/cash/i.test(String(after.refundNote ?? "")), `the reason line is ${after.refundNote}`);
});

// ---------- the card path, once, end to end ----------
// Nothing created a real intent, paid it and delivered the signed event through
// the real webhook, so "a buyer can pay by card" was an assumption. This runs
// the same code against the Stripe stub: the intent the checkout endpoint
// builds, the signed webhook delivery Stripe would send, and what the order,
// the stock and the buyer's inbox look like afterwards.
await check("card payment: intent, signed webhook, one paid order, one email, stock committed", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const account = `acct_e2e_${run}`;
  const before = await prisma.products.findUnique({ where: { id: product.id } });
  const sessionId = `sess-${run}-card`;

  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "pending_payment",
      sessionId,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  // The session the checkout page leaves behind, including the seller's
  // connected account: the intent endpoint refuses a session without one.
  await redis.set(`payment-session:${sessionId}`, JSON.stringify({
    userId: state.userId,
    shippingAddressId: FIXTURE_ADDRESS_ID,
    sellers: [{ stripeAccountId: account, shopId: state.shopId }],
    totalAmount: total,
    cart: [{ id: product.id, quantity, selectedOptions: {} }],
  }), "EX", 600);

  const pi = await call("POST", "/order/api/create-payment-intent", {
    jar: userJar,
    body: { amount: total, sellerStripeAccountId: account, sessionId },
  });
  expectStatus(pi, [200], "create payment intent");
  const clientSecret = pi.json?.clientSecret;
  expect(typeof clientSecret === "string" && clientSecret.includes("_secret"), `clientSecret is ${JSON.stringify(clientSecret)}`);
  const intentId = clientSecret.split("_secret")[0];

  const created = stripeStub.calls.filter((c) => c.method === "POST" && c.path === "/v1/payment_intents");
  expect(created.length === 1, `${created.length} intents were created for one checkout`);
  expect(created[0].params["metadata[sessionId]"] === sessionId, "the intent carries sessionId=" + created[0].params["metadata[sessionId]"]);
  expect(created[0].params["metadata[userId]"] === state.userId, "the intent carries userId=" + created[0].params["metadata[userId]"]);
  // Stripe charges in minor units.
  expect(created[0].params.amount === String(Math.round(total * 100)), `intent amount is ${created[0].params.amount}, expected ${Math.round(total * 100)}`);

  const stamped = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(stamped.paymentIntentId === intentId, `the order carries intent ${stamped.paymentIntentId}`);

  const event = {
    id: `evt_${run}_card`,
    object: "event",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: intentId,
        object: "payment_intent",
        status: "succeeded",
        amount: Math.round(total * 100),
        amount_received: Math.round(total * 100),
        metadata: { sessionId, userId: state.userId },
      },
    },
  };
  const raw = JSON.stringify(event);
  const post = async () => fetch(`${GATEWAY}/order/api/create-order`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signStripe(raw) },
    body: raw,
  });

  const wh = await post();
  expect(wh.status === 200, `the webhook answered ${wh.status}: ${(await wh.text()).slice(0, 200)}`);

  const paid = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(paid.status === "Paid", `order status is ${paid.status}`);
  expect(paid.paymentIntentId === intentId, `paid order carries intent ${paid.paymentIntentId}`);

  const after = await prisma.products.findUnique({ where: { id: product.id } });
  expect(after.stock === before.stock - quantity, `stock is ${after.stock}, expected ${before.stock - quantity}`);
  expect(after.totalSales === before.totalSales + quantity, `totalSales is ${after.totalSales}, expected ${before.totalSales + quantity}`);

  // Sent by the order-notifications job off the marker the claim wrote.
  const emailAfter = await waitForMailNaming(user.email, "Order Confirmation", order.id, 1);
  expect(
    emailAfter === 1,
    `${emailAfter} confirmation emails name order ${order.id}; the mail catcher holds for ${user.email}: ${JSON.stringify(await mailSample(user.email))}`,
  );

  // Stripe redelivers. The same event twice must not pay twice, take stock
  // twice or email twice.
  const replay = await post();
  expect(replay.status === 200, `the replayed webhook answered ${replay.status}`);
  const stillPaid = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(stillPaid.status === "Paid", `after the replay the order is ${stillPaid.status}`);
  const afterReplay = await prisma.products.findUnique({ where: { id: product.id } });
  expect(afterReplay.stock === after.stock, `stock after the replay is ${afterReplay.stock}, expected ${after.stock}`);
  expect(afterReplay.totalSales === after.totalSales, `totalSales after the replay is ${afterReplay.totalSales}, expected ${after.totalSales}`);
  const emailReplay = await mailNaming(user.email, "Order Confirmation", order.id);
  expect(emailReplay === emailAfter, `${emailReplay - emailAfter} extra confirmation emails after the replay`);

  // Last, so a wrong method cannot hide whether the money, the stock and the
  // mail are right.
  const recorded = await prisma.orders.findUnique({ where: { id: order.id } });
  // The canonical channel, because that is what the paid-intent arm now stores - this
  // line pins the column, not the word a screen prints from it.
  expect(recorded.paymentMethod === "card", `paid order payment method is ${recorded.paymentMethod}`);

  // The same order, now that the field is populated, has to refund through the
  // provider. The fallback that used to catch a null method is gone, so this
  // proves the real card branch.
  const refundsBefore = stripeStub.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds").length;
  const cancel = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(cancel, [200], "cancel a card order that recorded its method");
  const refunded = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(refunded.status === "Cancelled", `cancelled order status is ${refunded.status}`);
  expect(refunded.refundStatus === "refunded", `refund status is ${refunded.refundStatus}`);
  const refunds = stripeStub.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(refunds.length === refundsBefore + 1, `${refunds.length - refundsBefore} refunds were created for the cancel`);
  const refund = refunds[refunds.length - 1];
  expect(refund.params.payment_intent === intentId, `the refund was for intent ${refund.params.payment_intent}`);
  expect(refund.params.amount === String(Math.round(total * 100)), `refund amount is ${refund.params.amount}, expected ${Math.round(total * 100)}`);
  const restored = await prisma.products.findUnique({ where: { id: product.id } });
  expect(restored.stock === before.stock, `stock after the refund is ${restored.stock}, expected ${before.stock}`);
});

// ---------- the admin resend, on a real order in the give-up state ----------
// The give-up notice tells an admin to resend the confirmation, and this route is
// the only way back for an order the sweep stopped retrying. It filters on
// optional columns, which is the class of bug that shipped three times today: a
// plain `notifiedAt: null` matches no order that was never notified, so the route
// answered "already sent" to exactly the orders it exists for. A stubbed prisma
// returns what the test tells it regardless of the filter, so this seeds the
// give-up state in Mongo and waits for the sweep's mail.
// A function declaration, not a const arrow: the COD-cancel checks above use it
// before this line, and a const is in its temporal dead zone until the module
// reaches it - the run died with "Cannot access 'seedConfirmationOrder' before
// initialization" rather than testing anything.
async function seedConfirmationOrder(suffix, over = {}) {
  return prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [state.productA.id],
      total: state.productA.regular_price,
      status: "Paid",
      paymentMethod: "Cash on Delivery",
      sessionId: `sess-${run}-${suffix}`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: state.productA.id, quantity: 1, price: state.productA.regular_price, selectedOptions: {} }] },
      ...over,
    },
  });

await check("the webhook path is rate limited, and a 429 carries the contract", async () => {
  // The gateway mounts /order/api/create-order itself, ahead of the /order mount
  // that carries apiLimiter, so this path used to have no limiter at all. This
  // workflow sets RATE_LIMIT_WEBHOOK_MAX to 5 and the webhook check above has
  // already spent two of them.
  const statuses = [];
  let limited = null;
  for (let i = 0; i < 8; i += 1) {
    const r = await fetch(`${GATEWAY}/order/api/create-order`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    statuses.push(r.status);
    if (r.status === 429) {
      limited = { retryAfter: r.headers.get("retry-after"), body: await r.text() };
      break;
    }
  }

  expect(limited !== null, `no 429 after ${statuses.length} posts: ${statuses.join(",")}`);
  expect(limited.retryAfter === "60", `Retry-After is ${limited.retryAfter}`);
  expect(JSON.parse(limited.body).code === "rate_limited", `body is ${limited.body}`);
  // Every request before it was refused for the right reason - no signature -
  // rather than throttled, and an unsigned request never reaches the handler.
  expect(
    statuses.slice(0, -1).every((status) => status === 400),
    `statuses before the 429: ${statuses.join(",")}`,
  );
  });
}

await check("an admin resend sends the confirmation of a given-up order", async () => {
  const givenUpAt = new Date(Date.now() - 60_000);
  const order = await seedConfirmationOrder("resend", {
    notifyPendingAt: givenUpAt,
    notifyAttempts: 5,
    lastNotifyError: "confirmation email did not send",
    notifyAbandonedAt: givenUpAt,
  });
  // Nothing sends it on its own: the sweep's due read leaves out an abandoned
  // order, which is the whole reason the admin control has to exist.
  await sleep(3000);
  const before = await mailNaming(user.email, "Order Confirmation", order.id);
  expect(before === 0, `${before} confirmation emails went out for a given-up order without a resend`);

  const r = await call("POST", `/order/api/admin-resend-confirmation/${order.id}`, { jar: adminJar });
  expectStatus(r, [200], "admin resend");
  const queued = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(queued.notifyAbandonedAt == null, `notifyAbandonedAt is ${queued.notifyAbandonedAt} after the resend`);
  expect(queued.notifyAttempts === 0, `notifyAttempts is ${queued.notifyAttempts} after the resend`);
  expect(queued.lastNotifyError == null, `lastNotifyError is ${queued.lastNotifyError} after the resend`);
  expect(queued.notifiedAt == null, "the resend marked the order notified without sending anything");

  // The sweep is the sender, so the mail is the proof that the filter the route
  // writes with matches a real order on Mongo.
  const mailed = await waitForMailNaming(user.email, "Order Confirmation", order.id, 1);
  expect(mailed === 1, `${mailed} confirmation emails name order ${order.id} after the resend; the catcher holds ${JSON.stringify(await mailSample(user.email))}`);
  // Waited for, not read once: the marker is written after the send, so the mail
  // being in the catcher says nothing yet about whether this order was stamped.
  const sent = await waitForNotified(order.id);
  expect(
    sent.notifiedAt != null,
    `the sweep mailed the resent order but did not mark it notified within ${NOTIFY_MARKER_DEADLINE_MS / 1000}s of the mail; notifiedAt is ${sent.notifiedAt}`,
  );
});

await check("a stale give-up cannot re-abandon an order an admin just resent", async () => {
  const givenUpAt = new Date(Date.now() - 60_000);
  const order = await seedConfirmationOrder("resend-stale", {
    notifyPendingAt: givenUpAt,
    notifyAttempts: 5,
    lastNotifyError: "confirmation email did not send",
  });

  const resend = await call("POST", `/order/api/admin-resend-confirmation/${order.id}`, { jar: adminJar });
  expectStatus(resend, [200], "admin resend");

  // Reproduced, not simulated: a sweep that decided to give up from a read taken
  // before the resend writes its give-up afterwards, with the job's own filter
  // against real Mongo. The attempts the resend zeroed are what disarms it.
  // The 5 here mirrors MAX_ATTEMPTS in the job: this suite cannot import the
  // TypeScript helper, so a changed constant would leave this copy passing. The
  // unit spec pins the helper itself.
  const staleGiveUp = await prisma.orders.updateMany({
    where: { id: { in: [order.id] }, notifyAttempts: { gte: 5 } },
    data: { notifyAbandonedAt: new Date(), notifyLeaseUntil: null },
  });
  expect(
    staleGiveUp.count === 0,
    `the stale give-up matched ${staleGiveUp.count} order(s) after the resend`,
  );
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(after.notifyAbandonedAt == null, `the order is abandoned again: ${after.notifyAbandonedAt}`);

  // The point of the guard: the mail the admin was told was queued still goes.
  const mailed = await waitForMailNaming(user.email, "Order Confirmation", order.id, 1);
  expect(mailed === 1, `${mailed} confirmation emails name order ${order.id} after a stale give-up`);
});

await check("the resend refuses what the sweep would never mail", async () => {
  const notified = await seedConfirmationOrder("resend-notified", {
    notifyPendingAt: new Date(),
    notifiedAt: new Date(),
  });
  const a = await call("POST", `/order/api/admin-resend-confirmation/${notified.id}`, { jar: adminJar });
  expect(a.status === 409, `resend of an already-notified order answered ${a.status}`);

  const refunded = await seedConfirmationOrder("resend-refunded", {
    notifyPendingAt: new Date(),
    refundStatus: "refunded",
    notifyAttempts: 3,
  });
  const b = await call("POST", `/order/api/admin-resend-confirmation/${refunded.id}`, { jar: adminJar });
  expect(
    b.status === 409 && /refund/i.test(JSON.stringify(b.json)),
    `resend of a refunded order answered ${b.status}: ${JSON.stringify(b.json)}`,
  );
  const refundedAfter = await prisma.orders.findUnique({ where: { id: refunded.id } });
  expect(refundedAfter.notifyAttempts === 3, `the refused resend reset a refunded order's attempts to ${refundedAfter.notifyAttempts}`);

  const cancelled = await seedConfirmationOrder("resend-cancelled", {
    notifyPendingAt: new Date(),
    status: "Cancelled",
  });
  const c = await call("POST", `/order/api/admin-resend-confirmation/${cancelled.id}`, { jar: adminJar });
  expect(c.status === 409, `resend of a cancelled order answered ${c.status}`);

  // The control is the admin's: a buyer's own token cannot queue a send.
  const d = await call("POST", `/order/api/admin-resend-confirmation/${cancelled.id}`, { jar: userJar });
  expect(d.status === 401 || d.status === 403, `a buyer token got ${d.status} on the admin resend`);
});

// ---------- a card order cancelled, refunded through the provider ----------
// The refund is the money path nothing ran end to end: the arithmetic is unit
// tested, the provider call was not. The services point at a local stub for this
// run (STRIPE_API_HOST/PORT/PROTOCOL in the workflow), so the same code that
// talks to Stripe runs here and the order has to settle itself afterwards.
await check("a paid order cancelled refunds through the provider and settles", async () => {
  const product = state.productA;
  const quantity = 2;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_${run}`;
  // The sale the order represents: stock and totalSales as if it had been bought.
  const sold = await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-refund`,
      // No address row: `getOrderDetails` reads `address` by this id when it is set, and a
      // placeholder string is not an ObjectId, so the detail read would answer 400 before the
      // payload this flow asserts is ever built. The snapshot below is the address the page shows.
      shippingAddressId: null,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  const callsBefore = stripeStub.calls.length;

  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(r, [200], "cancel a paid order");
  expect(r.json?.refund?.refunded === true, `the response says refunded=${JSON.stringify(r.json?.refund)}`);

  const settled = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(settled.status === "Cancelled", `order status is ${settled.status}`);
  // The ending is asserted where the buyer's page is told it. `wasCancelled` exists because the
  // status column can be overwritten by a later refund and `orderAxisOf` answers "cancelled" from
  // it first, and the detail endpoint derives `state` from the order's own history and carries
  // `state.wasCancelled` - so that is the boundary a buyer reads. The stored column facts below
  // are the other side of it. This flow used to assert the column alone; that is the behaviour
  // #1688 removes.
  // What this pins and what it does not: the boundary pins what the page is told and the row pins
  // what is stored. The axis's *output* inside the service - that `orderStageOf` answers
  // "cancelled" from the log alone - is pinned by its own unit case, which goes red when that arm
  // is deleted. A green here is not coverage of it.
  const detail = await call("GET", `/order/api/get-order-details/${order.id}`, { jar: userJar });
  expectStatus(detail, [200], "read the cancelled order");
  const payload = detail.json?.order ?? {};
  // Printed so the run log records which fields this payload really carries. Two reviews
  // disagreed about whether `orderStage` is on it; it is not (it is built only in the list
  // handler), and the log is the evidence rather than either reading.
  console.log(`  [detail] order keys: ${Object.keys(payload).join(", ")}`);
  console.log(`  [detail] state: ${JSON.stringify(payload.state)}`);
  // Named `detailState` because `state` in this file is the run's fixture state, and a
  // `const state` here would shadow it for the whole flow - the reads above it would throw.
  const detailState = payload.state;
  expect(
    detailState?.wasCancelled === true,
    `the detail's state says wasCancelled=${JSON.stringify(detailState?.wasCancelled)}`,
  );
  // The same fact as the word the page prints: `headlineOf` asks the axis first, so a cancelled
  // order says "cancelled" even though its money was refunded.
  expect(
    detailState?.headline === "cancelled",
    `the detail's state headline is ${JSON.stringify(detailState?.headline)}`,
  );
  // `state` is null for an order with no rows in its log, which is a different fact from an
  // order whose axis says cancelled - so the payload's own word for "there is a state here".
  expect(payload.stateKnown === true, `the detail says stateKnown=${JSON.stringify(payload.stateKnown)}`);
  // And the column keeps its own step: a cancellation no longer writes "Cancelled" into it.
  expect(settled.deliveryStatus !== "Cancelled", `delivery status is ${settled.deliveryStatus}`);
  expect(settled.refundStatus === "refunded", `refund status is ${settled.refundStatus}`);

  const back = await prisma.products.findUnique({ where: { id: product.id } });
  expect(back.stock === sold.stock + quantity, `stock is ${back.stock}, expected ${sold.stock + quantity}`);
  expect(back.totalSales === sold.totalSales - quantity, `totalSales is ${back.totalSales}, expected ${sold.totalSales - quantity}`);

  const made = stripeStub.calls.slice(callsBefore);
  const intentReads = made.filter((c) => c.method === "GET" && c.path === `/v1/payment_intents/${intentId}`);
  expect(intentReads.length === 1, `the intent was read ${intentReads.length} times`);
  const refunds = made.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(refunds.length === 1, `${refunds.length} refunds were created`);
  const refund = refunds[0];
  // Stripe charges in minor units: the refund is the order's share, in piastres.
  expect(refund.params.amount === String(Math.round(total * 100)), `refund amount is ${refund.params.amount}, expected ${Math.round(total * 100)}`);
  expect(refund.params.payment_intent === intentId, `refund intent is ${refund.params.payment_intent}`);
  expect(refund.params["metadata[orderId]"] === order.id, `refund metadata orderId is ${refund.params["metadata[orderId]"]}`);
  // The key names the promise, not the order: the order, the payment, the figure this send moves
  // and what had settled when it was made. Per-order was wrong in both directions - a second promise
  // on one order replayed the first at the provider, and two orders refunding the same amount
  // collided inside the provider's idempotency window.
  expect(
    refund.idempotencyKey === `pending-request:${order.id}:${intentId}:${Math.round(total * 100)}:0`,
    `idempotency key is ${refund.idempotencyKey}`,
  );
  // A plain charge moved no money to a seller and took no fee, so neither flag
  // may be sent: Stripe rejects both on such an intent.
  expect(!("reverse_transfer" in refund.params), `a plain charge sent reverse_transfer=${refund.params.reverse_transfer}`);
  expect(!("refund_application_fee" in refund.params), `a plain charge sent refund_application_fee=${refund.params.refund_application_fee}`);

  // The buyer's own view: their order list shows it cancelled, not paid.
  const mine = await call("GET", "/order/api/get-user-orders", { jar: userJar });
  expectStatus(mine, [200], "buyer order list");
  const seen = (mine.json?.orders || []).find((o) => o.id === order.id);
  expect(Boolean(seen), "the cancelled order is missing from the buyer's order list");
  expect(seen.status === "Cancelled", `the buyer sees status ${seen.status}`);
  expect(seen.refundStatus === "refunded", `the buyer sees refundStatus ${seen.refundStatus}`);
});

// The one branch that stops a buyer being paid twice: a live refund on the intent
// that carries no order id is either this order's money refunded by hand or
// another legacy order's share, and issuing another would refund one of them
// twice. The service must issue nothing and leave the order for a person.
await check("a live refund nobody can attribute stops another one being issued", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_orphan_${run}`;
  const sold = await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-orphan`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  // Live, no order id, and not this order's amount: it cannot be attributed to
  // anyone, which is exactly the case that must not be retried.
  stripeStub.seedRefund(intentId, { status: "succeeded", amount: Math.round(total * 100) + 500, metadata: null });

  // No create is attempted at all, and that is the change this flow now pins. The route
  // used to send first and discover this afterwards: the create declined, the recovery
  // path asked the provider, found a live refund it could not attribute, and left the
  // order Cancelled with a pending refund. The pre-send check asks before anything is
  // sent, so the answer arrives with no create in the log - a stronger guarantee than
  // "we sent one and it failed", and the reason no decline is staged here any more.
  const before = stripeStub.calls.length;
  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(r, [200], "cancel with an unattributable live refund");
  const creates = stripeStub.calls.slice(before).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(creates.length === 0, `${creates.length} refund creates, expected none`);

  const settled = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(settled.status === "Cancelled", `order status is ${settled.status}`);
  // Manual, not pending: nothing was sent and no machine will send it, so the row goes in
  // front of a person instead of the sweep that only looks for pending refunds.
  expect(settled.refundStatus === "manual", `refund status is ${settled.refundStatus}, expected manual`);
  expect(r.json?.refund?.manual === true, `the response says ${JSON.stringify(r.json?.refund)}`);
  // The status alone is not enough: the queue a person works from lists rows by what they are
  // owed, so a "manual" row with nothing recorded is invisible to the person who has to send the
  // money. The field is written on the failure path at cancel time, which is this path.
  const owedMinor = Math.round(total * 100);
  expect(
    settled.refundOwedMinor === owedMinor,
    `the owed amount is ${settled.refundOwedMinor}, expected ${owedMinor}`,
  );
  const back = await prisma.products.findUnique({ where: { id: product.id } });
  expect(back.stock === sold.stock + quantity, `stock is ${back.stock}, expected ${sold.stock + quantity}`);
});

// ---------- the refund queue reads real orders ----------
// The queue's select is the one thing a mocked client cannot check. A field that
// does not exist on the model makes Prisma reject the whole query, so the screen
// reads "could not be read" for every admin while every unit test stays green.
// Four shapes are seeded as real rows and read back through the gateway.
// Every read of the refund queue goes through this. The route caps a page at 50 and
// sorts oldest attempt first, so a reader that takes page one is asserting about
// whichever fifty rows happen to be oldest rather than about the row it names. A
// check that passes on a fresh database and fails on a used one is not a check.
// Walks the pages the route offers, up to a bound, and returns the rows and the
// reported total. The cap is not raised: a bigger page would test a limit the route
// does not offer.
// One page of the queue, with the 429 the route's limiter answers handled once. The
// retry exists for one reason: this flow reads the queue several times inside a single
// minute - the queue check, the settle check and the backfill check each walk it, and
// the route shares its 20-a-minute account bucket with the case actions. It is not a
// licence to ignore a 429 here: a second refusal fails the check and names both
// responses, because a limiter problem that a check swallows is a limiter problem nobody
// will ever see.
//
// The wait is the limiter's window length, not a figure the server asked for: the 429 body
// is { status, message, code: "rate_limited" } with no retryAfter in it, the number goes
// out as a Retry-After header, and call() returns { status, json } and drops headers. So
// the number below is ADMIN_CASE_LIMIT.windowMs, 60_000, with max 20 per window
// (apps/order-service/src/middleware/rateLimiter.ts:16) - the window the bucket refills
// over, named here so it can be checked rather than trusted. Widening call() to return
// headers is a bigger change than this patch and buys nothing while the window is exactly
// a minute.
const QUEUE_BUCKET_WINDOW_MS = 60_000; // ADMIN_CASE_LIMIT.windowMs, max 20
const readQueuePage = async (jar, page) => {
  const path = page === 1
    ? "/order/api/admin-refunds-needing-attention?limit=50"
    : `/order/api/admin-refunds-needing-attention?limit=50&page=${page}`;
  const first = await call("GET", path, { jar });
  if (first.status !== 429) return first;
  // The constant itself, with no clamp around it. The clamp used to guard a figure the
  // server sent; against a constant in this file it guards a number that cannot move, and
  // it leaves a reader hunting for the value that can. If this ever becomes a number read
  // off a response, the clamp comes back with it.
  const waitMs = QUEUE_BUCKET_WINDOW_MS;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  const second = await call("GET", path, { jar });
  expect(
    second.status !== 429,
    `the queue read was refused twice by the limiter: first ${first.status} ${JSON.stringify(first.json)}, then ${second.status} ${JSON.stringify(second.json)} after waiting ${Math.round(waitMs / 1000)}s`,
  );
  return second;
};

const readRefundQueue = async (jar) => {
  const first = await readQueuePage(jar, 1);
  expectStatus(first, [200], "refund queue read");
  const total = Number(first.json?.total);
  // No fallback. A fallback to page one is the defect this walk removes, and a check
  // that silently degrades to it when the route stops reporting a total is worse than
  // no check: it would read one page and pass.
  expect(
    Number.isFinite(total),
    `the queue reported no numeric total (${JSON.stringify(first.json?.total)}), so one page cannot be told from a complete read`,
  );
  // The route's read limiter is 20 a minute for the account, so the walk keeps its own
  // bound below that: a queue past this many pages reds for a limiter reason and says so,
  // rather than spending the budget and turning the last page into a 429.
  const MAX_QUEUE_PAGES = 8;
  const pages = Math.max(1, Math.ceil(total / 50));
  expect(
    pages <= MAX_QUEUE_PAGES,
    `the queue holds ${total} rows, past the ${MAX_QUEUE_PAGES}-page bound this walk keeps inside the route's 20-a-minute read limiter`,
  );
  const orders = [...(first.json?.orders ?? [])];
  for (let page = 2; page <= pages; page++) {
    const more = await readQueuePage(jar, page);
    expectStatus(more, [200], `refund queue page ${page}`);
    orders.push(...(more.json?.orders ?? []));
  }
  expect(orders.length >= total, `read ${orders.length} queue rows and the queue reported ${total}`);
  return { orders, total, first };
};

await check("the refund queue lists the refunds a person must settle, with their reasons", async () => {
  // A card refund the job stopped retrying, on an intent whose only refund was
  // cancelled. That is the shape the probe used to issue a fresh refund from: the
  // route asks the provider before recording a hand payout, so the row has to
  // look like a card order for that question to mean anything, and the cancelled
  // attempt is what makes the old repair path reachable.
  const stuckIntent = `pi_queue_stuck_${run}`;
  const stuck = await seedConfirmationOrder("queue-stuck", {
    status: "Cancelled",
    refundStatus: "pending",
    refundAttempts: 4,
    refundLastAttemptAt: new Date(Date.now() - 3600_000),
    paymentMethod: "card",
    paymentIntentId: stuckIntent,
    refundOwedMinor: Math.round(state.productA.regular_price * 100),
    refundOwedSource: "cap",
    refundSettledBaseMinor: 0,
  });
  const unpricedIntent = `pi_queue_unpriced_${run}`;
  const unpriced = await seedConfirmationOrder("queue-unpriced", {
    status: "Cancelled",
    refundStatus: "pending",
    refundAttempts: 4,
    refundLastAttemptAt: new Date(Date.now() - 3600_000),
    paymentMethod: "card",
    paymentIntentId: unpricedIntent,
  });
  stripeStub.setIntent(unpricedIntent, {
    amount: Math.round(state.productA.regular_price * 100),
    currency: "egp",
  });
  // The same row, except the provider did send the refund and only the status
  // write was lost. Settling it by hand would pay the buyer twice.
  const providerIntent = `pi_queue_provider_${run}`;
  const stuckProvider = await seedConfirmationOrder("queue-stuck-provider", {
    status: "Cancelled",
    refundStatus: "pending",
    refundAttempts: 4,
    refundLastAttemptAt: new Date(Date.now() - 3600_000),
    paymentMethod: "card",
    paymentIntentId: providerIntent,
  });
  stripeStub.seedRefund(stuckIntent, {
    amount: Math.round(state.productA.regular_price * 100),
    status: "cancelled",
    metadata: { orderId: stuck.id },
  });
  stripeStub.seedRefund(providerIntent, {
    amount: Math.round(state.productA.regular_price * 100),
    status: "succeeded",
    metadata: { orderId: stuckProvider.id },
  });
  // What the job writes when it commits a refund to a hand: the whole total as a
  // reservation, and the amount a person still has to send.
  const manual = await seedConfirmationOrder("queue-manual", {
    status: "Cancelled",
    refundStatus: "manual",
    refundNote: "The payment provider did not send this refund.",
    refundedMinor: Math.round(state.productA.regular_price * 100),
    refundOwedMinor: Math.round(state.productA.regular_price * 100),
  });
  const handPending = await seedConfirmationOrder("queue-manual-pending", {
    status: "Cancelled",
    refundStatus: "manual_pending",
    refundNote: "A hand refund was started and has not been finished.",
  });
  const inFlight = await seedConfirmationOrder("queue-in-flight", {
    status: "Cancelled",
    refundStatus: "pending",
    refundAttempts: 1,
  });

  const { orders: rows, first: r } = await readRefundQueue(adminJar);
  const byId = new Map(rows.map((o) => [o.id, o]));

  for (const o of [stuck, unpriced, manual, handPending]) {
    expect(byId.has(o.id), `order ${o.id} (${o.refundStatus}) is not in the queue`);
  }
  // A pending refund the job has only tried once is still in flight, not work.
  expect(!byId.has(inFlight.id), "a pending refund still being retried is in the queue");

  // The reason has to be on the row: a blank line where the reason goes is worse
  // than no queue at all.
  expect(
    byId.get(manual.id).refundNote === "The payment provider did not send this refund.",
    `the manual row's note is ${byId.get(manual.id).refundNote}`,
  );
  expect(
    byId.get(handPending.id).refundNote === "A hand refund was started and has not been finished.",
    `the manual_pending row's note is ${byId.get(handPending.id).refundNote}`,
  );
  // total is the order's own field. The select asked for totalAmount, which does
  // not exist, and that rejected the query.
  expect(
    byId.get(manual.id).total === state.productA.regular_price,
    `the row's total is ${byId.get(manual.id).total}, expected ${state.productA.regular_price}`,
  );
  expect(
    typeof r.json?.total === "number" && r.json.total >= 3,
    `the queue reports total ${JSON.stringify(r.json?.total)}`,
  );

  // A buyer must not be able to read the queue.
  const asUser = await call("GET", "/order/api/admin-refunds-needing-attention", { jar: userJar });
  expect(
    asUser.status === 403 || asUser.status === 401,
    `a buyer read the admin refund queue: ${asUser.status}`,
  );

  // A row has to be able to leave, or the list only ever grows. The job marks an
  // order "manual" and no case owns it, so this route is the only clear it has.
  const owedBefore = byId.get(manual.id).refundOwedMinor;
  expect(owedBefore > 0, `the manual row owes ${owedBefore}, so the queue cannot show what to send`);
  // The reference is required where the money is recorded, and nothing is written
  // without one: the ledger row and the case row carry it as the only tie to the
  // transfer that moved the money. This is the row's own subject and it had no e2e
  // coverage - which is why a stale caller surfaced instead of this guard.
  // The settle route is one of the money routes, so it needs a code entered in the last
  // fifteen minutes. The sign-in entered one; this enters another here so a long run cannot
  // drift past the window between the sign-in and the first settle.
  await stepUpAdmin(adminJar, adminEmail);
  const unreferenced = await call("POST", `/order/api/admin-settle-refund/${manual.id}`, { jar: adminJar });
  expect(
    unreferenced.status === 400 &&
      unreferenced.json?.details?.reason === "reference_required",
    `a settle with no reference answered ${unreferenced.status}: ${JSON.stringify(unreferenced.json)}`,
  );
  const untouched = await prisma.orders.findUnique({ where: { id: manual.id } });
  expect(
    untouched.refundStatus === "manual" && untouched.refundOwedMinor === owedBefore,
    `a refused settle wrote the row: ${untouched.refundStatus} owing ${untouched.refundOwedMinor}`,
  );
  const refusedLedger = await prisma.ledger_entries.findFirst({ where: { orderId: manual.id } });
  expect(!refusedLedger, `a refused settle wrote a ledger row: ${refusedLedger?.entryType}`);
  const settled = await call("POST", `/order/api/admin-settle-refund/${manual.id}`, {
    jar: adminJar,
    body: { reference: `e2e-transfer-${run}` },
  });
  expectStatus(settled, [200], "settle a hand refund");
  const after = await prisma.orders.findUnique({ where: { id: manual.id } });
  expect(after.refundStatus === "refunded", `after settling the order is ${after.refundStatus}`);
  expect(after.refundOwedMinor == null, `after settling the owed amount is ${after.refundOwedMinor}`);
  // The committed amount stays recorded: settling confirms it, it does not add
  // a second payout.
  expect(
    after.refundedMinor === Math.round(state.productA.regular_price * 100),
    `after settling refundedMinor is ${after.refundedMinor}`,
  );
  const reread = await readRefundQueue(adminJar);
  expect(
    !reread.orders.some((o) => o.id === manual.id),
    "the settled order is still in the queue",
  );
  // Settling twice is refused rather than writing a second time.
  const twice = await call("POST", `/order/api/admin-settle-refund/${manual.id}`, { jar: adminJar });
  expect(twice.status === 409, `settling the same order twice answered ${twice.status}`);

  // A pending refund the job has stopped retrying is a person's to finish:
  // attempt 4 is the last one it grants a backoff for, so nothing will ever send
  // it again. The server says so on the row, and the route has to agree - a
  // button the route refuses is worse than no button.
  expect(
    byId.get(stuck.id).canSettle === true,
    `a stuck pending row says canSettle=${byId.get(stuck.id).canSettle}`,
  );
  expect(
    byId.get(handPending.id).canSettle === false,
    `a case's row says canSettle=${byId.get(handPending.id).canSettle}`,
  );
  // A pending refund the job is still retrying stays the job's: settling it by
  // hand would race the next attempt.
  const liveSettle = await call("POST", `/order/api/admin-settle-refund/${inFlight.id}`, { jar: adminJar });
  expect(
    liveSettle.status === 409 && /retrying/i.test(JSON.stringify(liveSettle.json)),
    `settling a live pending refund answered ${liveSettle.status}: ${JSON.stringify(liveSettle.json)}`,
  );
  // The question must not move money: an intent whose refunds all failed used to
  // get a fresh refund created from this click.
  const refundCreatesBefore = stripeStub.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds").length;
  const stuckSettle = await call("POST", `/order/api/admin-settle-refund/${stuck.id}`, {
    jar: adminJar,
    body: { reference: `e2e-transfer-stuck-${run}` },
  });
  expectStatus(stuckSettle, [200], "settle a stuck pending refund");
  const refundCreates = stripeStub.calls
    .filter((c) => c.method === "POST" && c.path === "/v1/refunds")
    .slice(refundCreatesBefore);
  expect(
    refundCreates.length === 0,
    `settling by hand issued ${refundCreates.length} refund(s) at the provider: ${JSON.stringify(refundCreates.map((c) => c.params))}`,
  );
  expect(
    stuckSettle.json?.providerRefund !== true,
    `the provider had no refund for this order, but the route answered ${JSON.stringify(stuckSettle.json)}`,
  );
  expect(byId.get(unpriced.id).canSettle === false, "an unpriced pending row offered a payout");
  expect(byId.get(unpriced.id).canConfirmProvider === true, "an unpriced card row lost its provider check");
  expect(byId.get(stuckProvider.id).canSettle === false, "an unpriced card row offered a hand payout");
  expect(byId.get(stuckProvider.id).canConfirmProvider === true, "an unpriced provider-paid row lost its confirmation");
  const beforeUnpriced = stripeStub.calls.length;
  const unpricedSettle = await call("POST", `/order/api/admin-settle-refund/${unpriced.id}`, {
    jar: adminJar,
    body: { reference: `e2e-transfer-unpriced-${run}` },
  });
  expect(
    unpricedSettle.status === 409 && unpricedSettle.json?.details?.reason === "refund_amount_not_recorded",
    `the unpriced refund answered ${unpricedSettle.status}: ${JSON.stringify(unpricedSettle.json)}`,
  );
  expect(
    !stripeStub.calls.slice(beforeUnpriced).some((c) => c.method === "POST" && c.path === "/v1/refunds"),
    "settling an unpriced row sent a provider refund",
  );
  const unpricedAfter = await prisma.orders.findUnique({ where: { id: unpriced.id } });
  expect(
    unpricedAfter.refundStatus === "pending" && unpricedAfter.refundOwedMinor == null && unpricedAfter.refundedMinor == null,
    "the unpriced refund acquired a price or left pending",
  );
  const unpricedLedger = await prisma.ledger_entries.findFirst({ where: { orderId: unpriced.id } });
  expect(!unpricedLedger, "settling an unpriced refund wrote a ledger row");

  const stuckAfter = await prisma.orders.findUnique({ where: { id: stuck.id } });
  expect(
    stuckAfter.refundStatus === "refunded",
    `after settling a stuck refund the order is ${stuckAfter.refundStatus}`,
  );
  const stuckLedger = await prisma.ledger_entries.findFirst({
    where: { orderId: stuck.id },
    orderBy: { createdAt: "desc" },
  });
  expect(stuckLedger, "settling a stuck pending refund wrote no ledger row");
  expect(
    stuckLedger.entryType === "cod_settlement" &&
      stuckLedger.amountMinor === Math.round(state.productA.regular_price * 100),
    `the stuck refund's ledger row is ${stuckLedger.entryType} for ${stuckLedger.amountMinor}`,
  );

  // The provider did send this one. The route asks before recording anything, so
  // it marks the order refunded and writes no hand payout.
  const providerSettle = await call("POST", `/order/api/admin-settle-refund/${stuckProvider.id}`, {
    jar: adminJar,
    body: { providerOnly: true },
  });
  expectStatus(providerSettle, [200], "settle a stuck pending refund the provider already sent");
  expect(
    providerSettle.json?.providerRefund === true,
    `the route recorded a hand payout over a refund the provider sent: ${JSON.stringify(providerSettle.json)}`,
  );
  const providerAfter = await prisma.orders.findUnique({ where: { id: stuckProvider.id } });
  expect(
    providerAfter.refundStatus === "refunded" && providerAfter.refundOwedMinor == null,
    `the provider-refunded order is ${providerAfter.refundStatus} owing ${providerAfter.refundOwedMinor}`,
  );
  const providerLedger = await prisma.ledger_entries.findFirst({ where: { orderId: stuckProvider.id } });
  expect(
    !providerLedger,
    `a hand payout was recorded for an order the provider had already refunded: ${providerLedger?.entryType} ${providerLedger?.amountMinor}`,
  );

  // The shape every order already in the queue had on the day this shipped: no
  // recorded owed amount, and refundedMinor holding the whole total as a
  // reservation. The payout must still be recorded for the whole order.
  const legacy = await seedConfirmationOrder("queue-legacy", {
    status: "Cancelled",
    refundStatus: "manual",
    refundedMinor: Math.round(state.productA.regular_price * 100),
  });
  const legacyRow = (await readRefundQueue(adminJar)).orders.find((o) => o.id === legacy.id);
  expect(legacyRow, "the pre-deploy row is not in the queue");
  expect(
    legacyRow.refundOwedMinor == null,
    `the pre-deploy row already has an owed amount: ${legacyRow.refundOwedMinor}`,
  );
  // A pre-deploy row is a hand payout of the whole order like any other, so it carries the
  // reference the route now requires. The two callers above that post none are not the same
  // shape: the provider-already-sent row records no payout, and the retrying row is refused
  // before the reference is read. This one pays money, so it is the one that needs it.
  const legacySettle = await call("POST", `/order/api/admin-settle-refund/${legacy.id}`, {
    jar: adminJar,
    body: { reference: `e2e-transfer-legacy-${run}` },
  });
  expectStatus(legacySettle, [200], "settle a pre-deploy row");
  expect(
    legacySettle.json?.amountMinor === Math.round(state.productA.regular_price * 100),
    `a pre-deploy row settled for ${legacySettle.json?.amountMinor} instead of the whole order`,
  );
  const ledger = await prisma.ledger_entries.findFirst({
    where: { orderId: legacy.id },
    orderBy: { createdAt: "desc" },
  });
  expect(ledger, "settling a pre-deploy row wrote no ledger row");
  expect(
    ledger.entryType === "cod_settlement" &&
      ledger.amountMinor === Math.round(state.productA.regular_price * 100),
    `the ledger row is ${ledger.entryType} for ${ledger.amountMinor}`,
  );
});

// The backfill that prices the rows already in the queue, run for real against
// the database it will run against once. Three shapes: a manual row with no
// amount, a manual_pending row whose owning case decided 20000 beside a newer
// case with no decision, and a manual_pending row whose case was already settled.
await check("the refund-owed backfill prices the right case and finishes a settled one", async () => {
  const totalMinor = Math.round(state.productA.regular_price * 100);
  const manualNoAmount = await seedConfirmationOrder("bf-manual", {
    status: "Cancelled",
    refundStatus: "manual",
    refundedMinor: totalMinor,
  });
  const ownerCase = await prisma.order_cases.create({
    data: {
      orderId: (await seedConfirmationOrder("bf-owner-case", {
        status: "Cancelled",
        refundStatus: "manual_pending",
      })).id,
      userId: state.userId,
      shopId: state.shopId,
      // Required on order_cases: a case always comes from a help request, and it
      // carries that request's type.
      helpRequestId: crypto.randomBytes(12).toString("hex"),
      type: "not_received",
      status: "decided",
      decisionOutcome: "full_refund",
      decisionAmountMinor: 20000,
      refundStatus: "manual_pending",
    },
  });
  const ownedOrder = await prisma.orders.update({
    where: { id: ownerCase.orderId },
    data: { openCaseId: ownerCase.id, refundedMinor: totalMinor },
  });
  // A newer case on the same order with no decision: the old script took the
  // newest case and priced from nothing.
  await prisma.order_cases.create({
    data: {
      orderId: ownedOrder.id,
      userId: state.userId,
      shopId: state.shopId,
      helpRequestId: crypto.randomBytes(12).toString("hex"),
      type: "not_received",
      status: "awaiting_seller",
    },
  });
  const settledOrder = await seedConfirmationOrder("bf-settled", {
    status: "Cancelled",
    refundStatus: "manual_pending",
    refundedMinor: totalMinor,
  });
  await prisma.order_cases.create({
    data: {
      orderId: settledOrder.id,
      userId: state.userId,
      shopId: state.shopId,
      helpRequestId: crypto.randomBytes(12).toString("hex"),
      type: "not_received",
      status: "decided",
      decisionOutcome: "full_refund",
      decisionAmountMinor: 30000,
      refundStatus: "manual_settled",
    },
  });

  // An order document with no isDeleted field at all - what a row written outside
  // Prisma looks like. No typed Prisma filter reaches it (false, not: true and
  // NOT { isDeleted: true } all miss it, and isSet is refused on a required
  // field), so the queue cannot see it until the repair writes false on it. The
  // queue read is exercised against the real client while the document is in
  // this state: if the filter it uses throws, this goes red here.
  const bare = await seedConfirmationOrder("bf-no-isdeleted", {
    status: "Cancelled",
    refundStatus: "manual",
    refundOwedMinor: 24000,
  });
  await prisma.$runCommandRaw({
    update: "orders",
    updates: [{ q: { _id: { $oid: bare.id } }, u: { $unset: { isDeleted: "" } } }],
  });
  const queueIds = async () => (await readRefundQueue(adminJar)).orders;
  const beforeRepair = await readRefundQueue(adminJar);
  expect(
    !beforeRepair.orders.some((o) => o.id === bare.id),
    "an order with no isDeleted field is in the queue before the repair",
  );

  const runScript = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["scripts/backfill-refund-owed.js", ...args], {
        env: process.env,
      });
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (out += String(d)));
      child.on("close", (code) => resolve({ code, out }));
    });

  // Report only by default: nothing may be written by a run that was only
  // looking.
  const reportOnly = await runScript([]);
  expect(reportOnly.code === 0, `report-only run exited ${reportOnly.code}: ${reportOnly.out}`);
  const untouched = await prisma.orders.findUnique({ where: { id: manualNoAmount.id } });
  expect(
    untouched.refundOwedMinor == null,
    `a report-only run wrote ${untouched.refundOwedMinor}`,
  );
  // Report-only means report-only for the repair too: the document still has no
  // isDeleted field.
  expect(
    /with no isDeleted field/.test(reportOnly.out),
    `a report-only run did not report the documents with no isDeleted: ${reportOnly.out.slice(0, 300)}`,
  );
  const bareBefore = (
    await prisma.$runCommandRaw({ find: "orders", filter: { _id: { $oid: bare.id } }, limit: 1 })
  ).cursor.firstBatch[0];
  expect(
    !("isDeleted" in bareBefore),
    `a report-only run wrote isDeleted ${bareBefore.isDeleted}`,
  );

  const applied = await runScript(["--apply"]);
  expect(applied.code === 0, `backfill exited ${applied.code}: ${applied.out}`);

  const priced = await prisma.orders.findUnique({ where: { id: manualNoAmount.id } });
  expect(priced.refundOwedMinor === totalMinor, `the manual row priced at ${priced.refundOwedMinor}, expected ${totalMinor}`);
  const fromOwner = await prisma.orders.findUnique({ where: { id: ownedOrder.id } });
  expect(
    fromOwner.refundOwedMinor === 20000,
    `the manual_pending row priced at ${fromOwner.refundOwedMinor}, expected the owning case's 20000`,
  );
  const finished = await prisma.orders.findUnique({ where: { id: settledOrder.id } });
  expect(
    finished.refundStatus === "refunded" && finished.refundOwedMinor == null,
    `a settled case left the order ${finished.refundStatus} with owed ${finished.refundOwedMinor}`,
  );

  // The repair is what makes the document reachable: false on it, and the queue
  // read now returns it as a row a person can settle.
  const bareAfter = (
    await prisma.$runCommandRaw({ find: "orders", filter: { _id: { $oid: bare.id } }, limit: 1 })
  ).cursor.firstBatch[0];
  expect(
    bareAfter.isDeleted === false,
    `after --apply the document's isDeleted is ${JSON.stringify(bareAfter.isDeleted)}`,
  );
  const repairedRow = (await queueIds()).find((o) => o.id === bare.id);
  expect(repairedRow, "the repaired order is still not in the queue");
  expect(
    repairedRow.canSettle === true,
    `the repaired row says canSettle=${repairedRow.canSettle}`,
  );

  // Idempotent: a second run has nothing to write.
  const again = await runScript(["--apply"]);
  expect(/wrote 0/.test(again.out), `a second run wrote something: ${again.out.slice(-200)}`);
});

// A real checkout creates the intent with the seller's destination and the
// platform's application fee (payment.ts:195-207). Refunding one of those
// without reverse_transfer and refund_application_fee takes the buyer's money
// out of the platform balance while the seller keeps their share and the
// platform keeps a fee for a sale that was undone.
await check("a marketplace refund takes the money back from the seller and the fee back", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_dest_${run}`;
  stripeStub.setIntent(intentId, {
    transfer_data: { destination: `acct_e2e_${run}` },
    application_fee_amount: Math.round(total * 10),
  });
  await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-dest`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  const before = stripeStub.calls.length;

  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(r, [200], "cancel a marketplace order");
  const made = stripeStub.calls.slice(before);
  const refunds = made.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(refunds.length === 1, `${refunds.length} refunds were created`);
  const refund = refunds[0];
  expect(refund.params.reverse_transfer === "true", `reverse_transfer is ${refund.params.reverse_transfer}, expected true`);
  expect(refund.params.refund_application_fee === "true", `refund_application_fee is ${refund.params.refund_application_fee}, expected true`);
  expect(refund.params.amount === String(Math.round(total * 100)), `refund amount is ${refund.params.amount}`);
  const settled = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(settled.refundStatus === "refunded", `refund status is ${settled.refundStatus}`);
});

await check("a card order cannot be cancelled twice, and the second cancel refunds nothing", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_twice_${run}`;
  // The live row, not the seed-time snapshot: earlier checks have moved the stock.
  const sold = await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-twice`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  const first = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(first, [200], "first cancel of a card order");

  const before = stripeStub.calls.length;
  const second = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expect(second.status >= 400 && second.status < 500, `the second cancel answered ${second.status}`);
  const made = stripeStub.calls.slice(before).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(made.length === 0, `${made.length} refunds were created by the second cancel`);

  const settled = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(settled.status === "Cancelled", `order status is ${settled.status}`);
  expect(settled.refundStatus === "refunded", `refund status is ${settled.refundStatus}`);
  const back = await prisma.products.findUnique({ where: { id: product.id } });
  expect(back.stock === sold.stock + quantity, `stock is ${back.stock}, expected ${sold.stock + quantity}`);
});

// Stripe's SDK waits 80 seconds by default and retries twice. A provider that
// accepts the connection and then goes quiet used to hold the request for all
// of that, which is longer than the window Stripe itself gives a webhook before
// it retries - so the same work ran twice. This is the measurement, not the
// arithmetic: the stub is told to never answer the refund create, and the cancel
// has to come back anyway.
await check("a provider that never answers cannot hold a refund request open", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_stall_${run}`;
  await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-stall`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  // The intent has to exist, or the refund path stops before the call we want
  // to stall and this would pass without proving anything.
  stripeStub.setIntent(intentId, { amount: Math.round(total * 100), currency: "egp" });
  // Two hits: the first attempt and the client's single retry.
  stripeStub.hangNext("/v1/refunds", 4);

  const started = Date.now();
  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  const took = Date.now() - started;
  stripeStub.closeHanging();

  // 4s timeout plus one retry is about 8.5s per call, and the refund path makes
  // two calls, so a handler that spent both ceilings would be at about 17s. The
  // threshold is under the ~20s Stripe gives a delivery, not under 30s: a bound
  // that a 23.5s handler passes is not a bound.
  //
  // This check stalls the create only, so it measures the two-call shape. The
  // route's real ceiling is five calls - processRefund's retrieve and create,
  // then refundAlreadyIssued's list, its own retrieve and its repair create -
  // about 42s if every one of them went silent. That shape is the next check.
  expect(took < 20_000, `the cancel took ${took}ms with the provider never answering`);
  const stalled = stripeStub.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(stalled.length >= 1, "the refund was never attempted, so nothing was stalled");
  // The status code is not the measurement here. Whether the cancel stands or
  // is undone depends on whether the provider could be asked about the refund,
  // and a stalled provider cannot be asked, so either answer can be honest
  // (a 200 that says the refund is pending, or a 502 that says the order was
  // put back). What has to hold is that the wait was bounded and the order is
  // left in one coherent state, never one that claims money moved.
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(after.refundStatus !== "refunded", `refund status is ${after.refundStatus} after a refund that never answered`);
  const coherent =
    (after.status === "Cancelled" && after.refundStatus === "pending") ||
    (after.status === "Paid" && after.refundStatus == null);
  expect(
    coherent,
    `order is ${after.status} with refund status ${after.refundStatus}, which is neither cancelled-with-refund-owed nor untouched`,
  );
  expect(r.status === 200 || r.status === 502, `the cancel answered ${r.status} with the provider stalled`);
});

// The route's ceiling is not two calls. processRefund reads the intent and
// creates the refund, and when that fails the route asks refundAlreadyIssued,
// which lists the intent's refunds, reads the intent again through refundBody
// and can issue a repair refund: five calls, about 42s at 8.5s each. This check
// silences the reads as well, which is the shape a provider that accepts the
// connection and then stops answering actually presents to that path.
await check("a provider silent on the reads cannot hold a refund request open either", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_stall_reads_${run}`;
  await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-stall-reads`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  stripeStub.setIntent(intentId, { amount: Math.round(total * 100), currency: "egp" });
  // The intent read and the refunds list, each with its single retry. The create
  // is never reached: the read that has to succeed first never answers.
  stripeStub.hangNext(`/v1/payment_intents/${intentId}`, 2, "GET");
  stripeStub.hangNext("/v1/refunds", 2, "GET");

  const started = Date.now();
  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  const took = Date.now() - started;
  stripeStub.closeHanging();

  // The route's ceiling is five calls, about 42s. It is not a webhook, so
  // Stripe's ~20s delivery window does not bound it; what has to hold is that it
  // ends at all, at the arithmetic ceiling rather than at the SDK's 80s.
  expect(took < 45_000, `the cancel took ${took}ms with the provider silent on every read`);
  const made = stripeStub.calls.filter(
    (c) => c.method === "POST" && c.path === "/v1/refunds" && c.params.payment_intent === intentId,
  );
  expect(made.length === 0, `${made.length} refunds were created without ever reading the intent`);
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  // No standalone "not refunded" assertion here: on the 502 arm a row another writer
  // refunded is legitimate, and the two branch messages below say what is wrong with the
  // row they see.
  // A 200 on this arm is one shape, and it is the guard: the pre-send check could not
  // read the provider, so nothing was sent and no machine will send it, and the row goes
  // in front of a person - Cancelled with refundStatus "manual". "pending" is not
  // accepted there. `made.length === 0` above says no create was attempted, so nothing
  // was sent, and pending would claim the provider holds a refund it never received -
  // the state this row exists to remove. A flow that accepts it lets the defect back in
  // green.
  //
  // A 502 asserts no shape at all, and the reason is that the route's 502 is three exits
  // which leave three different states by design:
  //   `reverted`          orders.ts:5833 - the undo transaction committed, so the order is
  //                       back as it was with refundStatus null (orders.ts:5681);
  //   `blocked`           orders.ts:5846 - the undo rolled back, so the cancel's own
  //                       refundStatus "pending" (order-cancel.ts:158) stands and the
  //                       reconciliation job retries it, handing it to a person after 24h;
  //   `changed-elsewhere` orders.ts:5840 - the undo's updateMany matched nothing, so the
  //                       row is whatever another writer left it as, refunded included.
  // One predicate cannot describe those three. So a 502 here is not an incoherent shape to
  // report; it means the pre-send refusal did not fire, which is a behaviour change on the
  // arm itself - and the message says which documented exit the row matches so the reader
  // knows whether they are looking at a fault.
  expect(r.status === 200 || r.status === 502, `the cancel answered ${r.status} with the reads silent`);
  if (r.status === 200) {
    expect(
      after.status === "Cancelled" && after.refundStatus === "manual",
      `a 200 left ${after.status} with refund status ${after.refundStatus}, expected Cancelled with manual`,
    );
  } else {
    const exit =
      after.status === "Paid" && after.refundStatus == null
        ? "reverted - the order was put back"
        : after.status === "Cancelled" && after.refundStatus === "pending"
          ? "blocked - the undo rolled back and the refund is still pending for the reconciliation job"
          : "changed-elsewhere - another writer moved the row, which is not itself a fault";
    expect(
      false,
      `the cancel answered 502 (${exit}). The pre-send refusal did not fire on this arm, so the arm attempted a create - that is a behaviour change, not an incoherent shape. Row: ${after.status} with refund status ${after.refundStatus}.`,
    );
  }
});

// A declined refund, after the repair send was deleted. The check that follows a failed send no
// longer issues a second refund of its own: a send inside a question, under a key carrying the
// attempt count, was the double-refund path. So the door refuses - the order is left as it was -
// and the money still has to land. This case follows it the whole way: the refusal, the row the
// retry depends on, and a second attempt sending exactly once under the promise key.
await check("a declined refund leaves the order uncancelled, and the retry sends once under the promise key", async () => {
  const product = state.productA;
  const quantity = 1;
  const total = product.regular_price * quantity;
  const intentId = `pi_e2e_repair_${run}`;
  await prisma.products.update({
    where: { id: product.id },
    data: { stock: { decrement: quantity }, totalSales: { increment: quantity } },
  });
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [product.id],
      total,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: intentId,
      sessionId: `sess-${run}-repair`,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: product.id, quantity, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  // An earlier attempt on this intent failed, and the next create declines too, which is what sends
  // the cancel down the recovery path.
  stripeStub.seedRefund(intentId, { status: "failed", amount: Math.round(total * 100), metadata: { orderId: order.id } });
  stripeStub.failNextCreates(intentId, 1);

  const before = stripeStub.calls.length;
  const r = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  // The refusal, not a success: the refund did not happen and the order was put back.
  expectStatus(r, [502], "cancel after a declined refund");
  const creates = stripeStub.calls.slice(before).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(creates.length === 1, `${creates.length} refund creates, expected only the declined attempt`);
  expect(creates[0].failed === true, "the one create was not the declined one");
  // No repair send: the deleted block would have issued a second create here, under a key of its
  // own, on a row whose first attempt may have landed.
  expect(
    !creates.some((c) => String(c.idempotencyKey || "").startsWith("order-refund-repair-")),
    "a repair create was sent after the declined one",
  );

  // The row the retry depends on: the cancellation was undone, and the failed attempt is at the
  // provider for the next attempt's pre-send question to find.
  const after = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(after.status === "Paid", `order status after the refusal is ${after.status}`);
  expect(after.refundStatus === null, `refundStatus after the refusal is ${after.refundStatus}`);

  // The retry: the buyer cancels again, nothing fails this time, and the money lands under the
  // promise key - one send, not two.
  const beforeRetry = stripeStub.calls.length;
  const retry = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(retry, [200], "the retry cancel");
  const retryCreates = stripeStub.calls.slice(beforeRetry).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  expect(retryCreates.length === 1, `${retryCreates.length} refund creates on the retry, expected one`);
  expect(
    retryCreates[0].idempotencyKey === `pending-request:${order.id}:${intentId}:${Math.round(total * 100)}:0`,
    `retry idempotency key is ${retryCreates[0].idempotencyKey}`,
  );
  expect(
    retryCreates[0].params.payment_intent === intentId,
    `retry intent is ${retryCreates[0].params.payment_intent}, expected ${intentId}`,
  );
  expect(
    retryCreates[0].params.amount === String(Math.round(total * 100)),
    `retry amount is ${retryCreates[0].params.amount}`,
  );
  const settled = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(settled.status === "Cancelled", `order status is ${settled.status}`);
  expect(settled.refundStatus === "refunded", `refund status is ${settled.refundStatus}`);
  expect(retry.json?.refund?.refunded === true, `the response says refunded=${JSON.stringify(retry.json?.refund)}`);
});

// ---------- a coupon applied at checkout, and given back on cancel ----------
await check("a coupon is counted when the order is placed and given back when it is cancelled", async () => {
  const code = `E2E-${run}`;
  const created = await call("POST", "/product/api/create-discount-code", {
    jar: sellerJar,
    body: { public_name: `E2E ${run}`, discountType: "percentage", discountValue: 10, discountCode: code, maxUses: 5, perUserLimit: 1 },
  });
  expectStatus(created, [201], "create discount code");
  const coupon = await prisma.discount_codes.findUnique({ where: { discountCode: code } });
  expect(Boolean(coupon), "the discount code was not created");
  expect((coupon.usedCount ?? 0) === 0, `usedCount starts at ${coupon.usedCount}`);
  // A code only discounts products that carry it.
  await prisma.products.update({ where: { id: state.productA.id }, data: { discount_codes: [coupon.id] } });

  const quantity = 1;
  const cart = [{ id: state.productA.id, quantity, selectedOptions: {} }];
  const verify = await call("PUT", "/order/api/verify-coupon", { jar: userJar, body: { couponCode: code, cart } });
  expectStatus(verify, [200], "verify the coupon");
  expect(verify.json?.valid === true, `the coupon was refused: ${verify.json?.message}`);
  const discountAmount = Number(verify.json?.discountAmount ?? 0);
  expect(discountAmount > 0, `the coupon is worth ${discountAmount}`);
  // Pin the rate itself. Everything else here is measured against
  // verify-coupon's own discountAmount, so a code charging 50% instead of 10%
  // would move both sides together and still pass. Only an amount worked out
  // here, from the live product row, catches a wrong rate. The field carries
  // EGP, the same unit as the subtotal (resolve-coupon.ts: lineTotal *
  // discountValue / 100, rounded to 2dp), and a line is priced at the sale
  // price capped by the regular price.
  const liveA = await prisma.products.findUnique({
    where: { id: state.productA.id },
    select: { regular_price: true, sale_price: true },
  });
  const unitPrice = Math.min(liveA.sale_price ?? liveA.regular_price, liveA.regular_price);
  const subtotal = unitPrice * quantity;
  const expectedDiscount = Math.round(subtotal * 0.1 * 100) / 100;
  expect(
    Math.abs(discountAmount - expectedDiscount) < 0.01,
    `a 10% code took ${discountAmount} off ${subtotal}, expected ${expectedDiscount}`,
  );
  const total = Math.round((subtotal - discountAmount) * 100) / 100;

  const sessionId = `sess-${run}-coupon`;
  const order = await prisma.orders.create({
    data: {
      shopId: state.shopId,
      userId: state.userId,
      products: [state.productA.id],
      total,
      couponCode: code,
      status: "pending_payment",
      sessionId,
      shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: state.productA.id, quantity, price: state.productA.regular_price, selectedOptions: {} }] },
    },
  });
  await redis.set(`payment-session:${sessionId}`, JSON.stringify({
    userId: state.userId,
    shippingAddressId: FIXTURE_ADDRESS_ID,
    sellers: [],
    totalAmount: total,
    coupon: { code, discountAmount },
    cart,
  }), "EX", 600);

  const placed = await call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId } });
  expectStatus(placed, [201], "place the order with a coupon");
  const placedOrder = await prisma.orders.findUnique({ where: { id: order.id } });
  expect(placedOrder.status === "Pending", `order status after placing is ${placedOrder.status}`);
  expect(Math.abs(Number(placedOrder.total) - total) < 0.01, `the order total is ${placedOrder.total}, expected ${total}`);
  const counted = await prisma.discount_codes.findUnique({ where: { discountCode: code } });
  expect(counted.usedCount === 1, `usedCount after placing is ${counted.usedCount}`);
  const redemptions = await prisma.coupon_redemptions.count({ where: { couponId: coupon.id, orderId: order.id } });
  expect(redemptions === 1, `${redemptions} redemption rows for the order`);

  const cancelled = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: userJar });
  expectStatus(cancelled, [200], "cancel the order with a coupon");
  const givenBack = await prisma.discount_codes.findUnique({ where: { discountCode: code } });
  expect(givenBack.usedCount === 0, `usedCount after cancelling is ${givenBack.usedCount}`);
  const left = await prisma.coupon_redemptions.count({ where: { couponId: coupon.id } });
  expect(left === 0, `${left} redemption rows left after cancelling`);
  // The point of giving the use back: the code is usable again, for this buyer too.
  const again = await call("PUT", "/order/api/verify-coupon", { jar: userJar, body: { couponCode: code, cart } });
  expectStatus(again, [200], "verify the coupon again");
  expect(again.json?.valid === true, `the code was not usable again: ${again.json?.message}`);
});

// ---------- the coupon use is held from checkout, not counted at payment ----------
await check("a coupon use is held at checkout, and a replaced checkout does not count against the buyer", async () => {
  // Its own product and its own sessions: this phase holds stock, and the checks
  // after it need the main product's units.
  const claimProduct = await prisma.products.create({
    data: {
      title: `Claim Cup ${run}`, slug: `claim-cup-${run}`, category: "home", subCategory: "decor",
      short_description: "short", detailed_description: "long", stock: 5, regular_price: 100, sale_price: 100,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: state.shopId,
    },
  });
  const code = `E2E-CLAIM-${run}`;
  const created = await call("POST", "/product/api/create-discount-code", {
    jar: sellerJar,
    body: { public_name: `E2E claim ${run}`, discountType: "percentage", discountValue: 10, discountCode: code, maxUses: 5, perUserLimit: 1 },
  });
  expectStatus(created, [201], "create the claim discount code");
  const coupon = await prisma.discount_codes.findUnique({ where: { discountCode: code } });
  expect(Boolean(coupon), "the claim discount code was not created");
  await prisma.products.update({ where: { id: claimProduct.id }, data: { discount_codes: [coupon.id] } });

  // The column is a plain String. A checkout session id is a randomUUID, and
  // typing it as an ObjectId made Prisma reject every claim with "Malformed
  // ObjectID" - a checkout with a valid coupon answered 500 and stored no
  // session, while the mocked-Prisma tests all passed.
  const uuid = crypto.randomUUID();
  const row = await prisma.coupon_claims.create({
    data: { couponId: coupon.id, userId: state.userId, sessionId: uuid, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
  });
  const readBack = await prisma.coupon_claims.findUnique({ where: { sessionId: uuid } });
  expect(readBack && readBack.sessionId === uuid, `the claim stored session ${readBack?.sessionId}`);
  await prisma.coupon_claims.delete({ where: { id: row.id } });

  const homeAddress = await prisma.address.create({
    data: { userId: state.userId, label: "Home", name: "E2E", phone: "201012345672", street: "3 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: false },
  });
  const workAddress = await prisma.address.create({
    data: { userId: state.userId, label: "Work", name: "E2E", phone: "201012345672", street: "4 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: false },
  });
  const cart = [{ id: claimProduct.id, quantity: 1, selectedOptions: {} }];
  const first = await call("POST", "/order/api/create-payment-session", {
    jar: userJar,
    body: { cart, selectedAddressId: homeAddress.id, coupon: { code } },
  });
  expectStatus(first, [200, 201], "open a checkout with a coupon");
  const sessionOne = first.json.sessionId;
  const held = await prisma.coupon_claims.findUnique({ where: { sessionId: sessionOne } });
  expect(Boolean(held) && held.couponId === coupon.id, "the checkout did not hold a use of the coupon");
  // Held for as long as this checkout can still be paid, not for a fixed window.
  const heldMinutes = Math.round((held.expiresAt.getTime() - Date.now()) / 60000);
  expect(heldMinutes > 20, `the claim expires in ${heldMinutes} minutes`);

  // A different delivery address replaces the session. The buyer's own earlier
  // claim is not a second use: this used to come back 409 "already used" before
  // the old claim was released, so every retry failed until the claim expired.
  const second = await call("POST", "/order/api/create-payment-session", {
    jar: userJar,
    body: { cart, selectedAddressId: workAddress.id, coupon: { code } },
  });
  expectStatus(second, [200, 201], "replace the checkout with the same coupon");
  expect(second.json.sessionId !== sessionOne, "the replacing checkout reused the old session");
  const replacement = await prisma.coupon_claims.findUnique({ where: { sessionId: second.json.sessionId } });
  expect(Boolean(replacement), "the replacing checkout holds no claim");
  const leftOnOld = await prisma.coupon_claims.count({ where: { sessionId: sessionOne } });
  expect(leftOnOld === 0, `the replaced session still holds ${leftOnOld} claim(s)`);

  // Give the units back: this phase is done and the checks after it need stock.
  // The order lines go first: orders cannot be deleted while a line still points
  // at them.
  const claimOrders = await prisma.orders.findMany({
    where: { sessionId: { in: [sessionOne, second.json.sessionId] } },
    select: { id: true },
  });
  const claimOrderIds = claimOrders.map((o) => o.id);
  await prisma.order_items.deleteMany({ where: { orderId: { in: claimOrderIds } } });
  await prisma.orders.deleteMany({ where: { id: { in: claimOrderIds } } });
  await prisma.stock_reservations.deleteMany({ where: { sessionId: { in: [sessionOne, second.json.sessionId] } } });
  await prisma.products.update({ where: { id: claimProduct.id }, data: { reservedStock: 0 } });
  await redis.del(`payment-session:${sessionOne}`, `payment-session:${second.json.sessionId}`, `payment-session-user:${state.userId}`);
});

await check("seller creates a product through the API, missing images refused", async () => {
  // creating products needs a verified seller; set the state a passed review would set
  await prisma.sellers.update({ where: { id: state.sellerId }, data: { isVerified: true } });
  const noImg = await call("POST", "/product/api/create-product", { jar: sellerJar, body: {
    title: `Api Vase ${run}`, short_description: "made by api", detailed_description: "created in e2e",
    slug: `api-vase-${run}`, tags: "e2e,api", category: "home", subCategory: "decor",
    stock: 4, regular_price: 250, sale_price: 200, images: [],
  }});
  expect(noImg.status === 400, `create-product without images: ${noImg.status}`);
  // The file id is per run and the upload row it names is seeded here: a hardcoded id
  // is claimed by the first run's product, and every later run is refused with
  // "Invalid image." for the right reason, which reads as a product defect.
  const fileId = `e2e-file-${run}`;
  await prisma.images.create({
    data: { file_id: fileId, url: "https://ik.imagekit.io/w7lwh7wre/profile.webp", shopId: state.shopId, position: 0 },
  });
  const r = await call("POST", "/product/api/create-product", { jar: sellerJar, body: {
    title: `Api Vase ${run}`, short_description: "made by api", detailed_description: "created in e2e",
    slug: `api-vase-${run}`, tags: "e2e,api", category: "home", subCategory: "decor",
    stock: 4, regular_price: 250, sale_price: 200,
    images: [{ fileId, file_url: "https://ik.imagekit.io/w7lwh7wre/profile.webp" }],
  }});
  expectStatus(r, [200, 201], "create-product");
  const saved = await prisma.products.findUnique({ where: { slug: `api-vase-${run}` } });
  expect(saved && saved.shopId === state.shopId && saved.status === "Active", "API product not saved Active under the seller shop");
  const found = await call("GET", "/product/api/search-advanced?query=vase&page=1&limit=20");
  expect(JSON.stringify(found.json).includes(saved.id), "API product is not in public search");
});

await check("review needs a purchase and allows one per user", async () => {
  // a paid order on a spare shop, so the shop-deletion checks on the main shop are untouched
  const reviewSeller = await prisma.sellers.create({ data: { name: "Review Seller", email: `review-${run}@bingo.test`, phone_number: sparePhone(96), country: "EG", password: "x" } });
  const reviewShop = await prisma.shops.create({ data: { name: `Review Shop ${run}`, slug: `review-shop-${run}`, address: "5 Test St", category: [], socialLinks: [], sellerId: reviewSeller.id } });
  const bought = await prisma.products.create({
    data: {
      title: `Bought Lamp ${run}`, slug: `bought-lamp-${run}`, category: "home", subCategory: "lighting",
      short_description: "short", detailed_description: "long", stock: 3, regular_price: 60, sale_price: 60,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: reviewShop.id,
    },
  });
  await prisma.orders.create({
    data: {
      shopId: reviewShop.id, userId: state.userId, products: [bought.id], total: 60,
      status: "Paid", deliveryStatus: "Delivered", deliveryDisputedAt: null, refundStatus: null, shippingAddressId: FIXTURE_ADDRESS_ID,
      shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: bought.id, quantity: 1, price: 60, selectedOptions: {} }] },
    },
  });
  const ok = await call("POST", "/product/api/create-review", { jar: userJar, body: { productId: bought.id, rating: 5, reviews: "Great lamp" } });
  expectStatus(ok, [200, 201], "create-review");
  const dup = await call("POST", "/product/api/create-review", { jar: userJar, body: { productId: bought.id, rating: 4, reviews: "Again" } });
  expect(dup.status === 400, `duplicate review: ${dup.status}`);
  const notBought = await prisma.products.create({
    data: {
      title: `Not Bought ${run}`, slug: `not-bought-${run}`, category: "home", subCategory: "kitchen",
      short_description: "short", detailed_description: "long", stock: 3, regular_price: 50, sale_price: 50,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: reviewShop.id,
    },
  });
  const noBuy = await call("POST", "/product/api/create-review", { jar: userJar, body: { productId: notBought.id, rating: 5, reviews: "Never bought it" } });
  expect(noBuy.status === 400, `review without purchase: ${noBuy.status}`);
});

await check("two parallel orders for the last item: one wins, stock never goes below 0", async () => {
  const a = await makeOrder(state.productB, 1);
  const b = await makeOrder(state.productB, 1);
  const [ra, rb] = await Promise.all([
    call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId: a.sessionId } }),
    call("POST", "/order/api/confirm-cod-order", { jar: userJar, body: { sessionId: b.sessionId } }),
  ]);
  const wins = [ra, rb].filter((r) => r.status === 201).length;
  const p = await prisma.products.findUnique({ where: { id: state.productB.id } });
  expect(wins === 1, `${wins} orders succeeded (${ra.status}, ${rb.status})`);
  expect(p.stock === 0, `stock is ${p.stock}`);
  const loser = [a, b][[ra, rb].findIndex((r) => r.status !== 201)];
  const lo = await prisma.orders.findUnique({ where: { id: loser.order.id } });
  expect(lo.status === "pending_payment", `losing order status ${lo.status}`);
});

await check("unknown emails get the same answer as wrong passwords", async () => {
  const noUser = await call("POST", "/api/login-user", { body: { email: `ghost-${run}@bingo.test`, password: PASSWORD } });
  expect(noUser.status === 401 && /Invalid email or password/.test(JSON.stringify(noUser.json)), `unknown user login: ${noUser.status} ${noUser.text}`);
  const noSeller = await call("POST", "/api/login-seller", { body: { email: `ghost-${run}@bingo.test`, password: PASSWORD } });
  expect(noSeller.status === 401 && /Invalid email or password/.test(JSON.stringify(noSeller.json)), `unknown seller login: ${noSeller.status} ${noSeller.text}`);
  const noAdmin = await call("POST", "/api/login-admin", { body: { email: `ghost-${run}@bingo.test`, password: PASSWORD } });
  expect(noAdmin.status === 401 && /Invalid email or password/.test(JSON.stringify(noAdmin.json)), `unknown admin login: ${noAdmin.status} ${noAdmin.text}`);
  const fp = await call("POST", "/api/forget-password-user", { body: { email: `ghost-${run}@bingo.test` } });
  expect(fp.status === 200 && /If an account exists/.test(JSON.stringify(fp.json)), `unknown email forgot password: ${fp.status} ${fp.text}`);
});

await check("a demoted admin loses admin access right away", async () => {
  const email = `demoted-${run}@bingo.test`;
  const u = await prisma.users.create({ data: { name: "Demoted", email, phone: "201000000002", password: await bcrypt.hash(PASSWORD, 10), role: "admin" } });
  const jar = new Jar();
  await signInAdmin(jar, email);
  const before = await call("GET", "/admin/api/get-all-users", { jar });
  expectStatus(before, [200], "admin route as admin");
  await prisma.users.update({ where: { id: u.id }, data: { role: "user" } });
  const after = await call("GET", "/admin/api/get-all-users", { jar });
  expect(after.status === 403 || after.status === 401, `demoted admin got ${after.status}`);
});

await check("a broken coupon request never gives a 5xx", async () => {
  const cart = [{ id: state.productA.id, quantity: 1, selectedOptions: {} }];
  const objectCode = await call("PUT", "/order/api/verify-coupon", { jar: userJar, body: { couponCode: { $ne: null }, cart } });
  expect(objectCode.status < 500, `object couponCode returned ${objectCode.status}`);
  const longCode = await call("PUT", "/order/api/verify-coupon", { jar: userJar, body: { couponCode: "x".repeat(5000), cart } });
  expect(longCode.status < 500, `oversized couponCode returned ${longCode.status}`);
  const objectCart = await call("PUT", "/order/api/verify-coupon", { jar: userJar, body: { couponCode: "SALE10", cart: { id: "x" } } });
  expect(objectCart.status < 500, `object cart returned ${objectCart.status}`);
});

await check("a seller token gets 401/403 on buyer routes, never a 500", async () => {
  const urls = [
    ["GET", "/api/logged-in-user"],
    ["GET", "/api/shipping-addresses"],
    ["GET", "/api/profile-picture-eligibility"],
    ["GET", "/api/user-followed-shops"],
    ["GET", "/order/api/get-user-orders"],
    ["POST", "/order/api/create-payment-session"],
    ["POST", "/order/api/confirm-cod-order"],
    ["PUT", "/product/api/abandoned-cart/opt-out"],
    ["DELETE", "/product/api/abandoned-cart/remove"],
    ["GET", "/admin/api/get-user-notifications"],
    ["PATCH", "/admin/api/user-notifications/mark-all-read"],
    ["DELETE", "/admin/api/user-notifications/delete-all-read"],
  ];
  for (const [m, u] of urls) {
    const r = await call(m, u, m === "GET" ? { jar: sellerJar } : { jar: sellerJar, body: {} });
    expect(r.status === 401 || r.status === 403, `${m} ${u} returned ${r.status}`);
  }
});

await check("an order cannot use someone else's delivery address, and a new address starts a new session", async () => {
  const other = await prisma.users.create({ data: { name: "Other", email: `other-${run}@bingo.test`, phone: "201000000003", password: "x", role: "user" } });
  const theirs = await prisma.address.create({ data: { userId: other.id, label: "Home", name: "Other", phone: "201012345670", street: "9 Secret St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  const mine1 = await prisma.address.create({ data: { userId: state.userId, label: "Home", name: "Me", phone: "201012345671", street: "1 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  const mine2 = await prisma.address.create({ data: { userId: state.userId, label: "Work", name: "Me", phone: "201012345671", street: "2 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: false } });
  const cart = [{ id: state.productA.id, quantity: 1, selectedOptions: {} }];
  const bad = await call("POST", "/order/api/create-payment-session", { jar: userJar, body: { cart, selectedAddressId: theirs.id } });
  expect(bad.status === 400, `another user's address got ${bad.status}`);
  const noAddr = await call("POST", "/order/api/create-payment-session", { jar: userJar, body: { cart } });
  expect(noAddr.status === 400, `no address got ${noAddr.status}`);
  expect(!noAddr.json?.sessionId, "address-less call still opened a session");
  const s1 = await call("POST", "/order/api/create-payment-session", { jar: userJar, body: { cart, selectedAddressId: mine1.id } });
  expectStatus(s1, [200, 201], "own address");
  const s2 = await call("POST", "/order/api/create-payment-session", { jar: userJar, body: { cart, selectedAddressId: mine2.id } });
  expectStatus(s2, [200, 201], "second own address");
  expect(s1.json.sessionId !== s2.json.sessionId, "changing the address reused the old session");
  const o = await prisma.orders.findFirst({ where: { sessionId: s2.json.sessionId } });
  expect(o && o.shippingAddressSnapshot?.street === "2 Test St", `snapshot street is ${o?.shippingAddressSnapshot?.street}`);
});

await check("an upload folder outside the allowed list is rejected", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  for (const folder of ["/products", "../products", "shops/../../products"]) {
    const r = await call("POST", "/seller/api/upload-image", { jar: sellerJar, body: { file: png, fileName: "x.png", folder } });
    expect(r.status === 400, `folder ${folder} got ${r.status}`);
  }
  const ok = await call("POST", "/seller/api/upload-image", { jar: sellerJar, body: { file: png, fileName: "x.png", folder: "shops" } });
  expect(ok.status !== 400 || !/folder/.test(ok.json?.message || ""), `allowed folder rejected: ${ok.status}`);
});

await check("admin verification stats and history answer 200 (not read as a seller id)", async () => {
  for (const path of ["/admin/api/verifications/stats", "/admin/api/verifications/history"]) {
    const r = await call("GET", path, { jar: adminJar });
    expectStatus(r, [200], path);
  }
});

await check("odd page, limit, price and query values never give a 5xx", async () => {
  const urls = [
    "/product/api/search-advanced?query[$ne]=x",
    "/product/api/search-advanced?query=mug&page=-1&limit=20",
    "/product/api/search-advanced?query=mug&page=abc&limit=-4",
    "/product/api/get-filtered-products?priceRange=a,b&page=0",
    "/product/api/get-filtered-offers?page=-5&limit=0",
    "/product/api/get-filtered-shops?page=-2&limit=-1",
    "/blogs?page=-1&limit=999999",
    "/product/api/get-todays-deals?page=-3",
  ];
  for (const u of urls) {
    const r = await call("GET", u);
    expect(r.status < 500, `${u} returned ${r.status}`);
  }
  const big = await call("GET", "/product/api/search-advanced?query=mug&page=1&limit=100000");
  expect(big.status === 200 && (big.json?.products?.length ?? 0) <= 100, "limit is not capped at 100");
});

await check("caller mistakes answer 4xx: bad JSON, huge body, malformed id", async () => {
  const bad = await fetch(GATEWAY + "/api/login-user", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": freshIp() }, body: "{not json" });
  expect(bad.status === 400, `malformed JSON returned ${bad.status}`);
  const huge = await fetch(GATEWAY + "/api/login-user", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": freshIp() }, body: JSON.stringify({ a: "x".repeat(6 * 1024 * 1024) }) });
  expect(huge.status === 413, `huge body returned ${huge.status}`);
  const id = await call("GET", "/product/api/get-user-review/not-an-id", { jar: userJar });
  expect(id.status >= 400 && id.status < 500, `malformed id returned ${id.status}`);
});

await check("forgot password: right OTP resets, wrong and reused OTPs do not", async () => {
  const email = `otp-${run}@bingo.test`;
  await prisma.users.create({ data: { name: "Otp User", email, phone: "201000000011", password: await bcrypt.hash(PASSWORD, 10), role: "user" } });
  const req1 = await call("POST", "/api/forget-password-user", { body: { email } });
  expect(req1.status === 200 && /If an account exists/.test(JSON.stringify(req1.json)), `forget-password: ${req1.status} ${req1.text}`);
  const otp = await redis.get(`otp:password-reset:${email}`);
  expect(otp && otp.length >= 4, "no OTP in redis after forget-password");
  const badVerify = await call("POST", "/api/verify-password-user", { body: { email, otp: otp === "999999" ? "000000" : "999999" } });
  expect(badVerify.status >= 400 && badVerify.status < 500, `wrong OTP verify: ${badVerify.status}`);
  const okVerify = await call("POST", "/api/verify-password-user", { body: { email, otp } });
  expectStatus(okVerify, [200], "verify-password-user with right OTP");
  const reset = await call("POST", "/api/reset-password-user", { body: { email, newPassword: "NewPassw0rd9" } });
  expectStatus(reset, [200], "reset-password-user");
  const reuse = await call("POST", "/api/reset-password-user", { body: { email, newPassword: "NewPassw0rd8" } });
  expect(reuse.status >= 400 && reuse.status < 500, `reset without a fresh OTP grant: ${reuse.status}`);
  const oldLogin = await call("POST", "/api/login-user", { body: { email, password: PASSWORD } });
  expect(oldLogin.status === 401, `old password still works: ${oldLogin.status}`);
  const newLogin = await call("POST", "/api/login-user", { body: { email, password: "NewPassw0rd9" } });
  expectStatus(newLogin, [200], "login with the new password");
});

await check("chat: a user cannot read another user's conversation, sellers stay off user routes", async () => {
  const mine = await call("POST", "/chatting/api/create-user-conversationGroup", { jar: userJar, body: { sellerId: state.sellerId } });
  expectStatus(mine, [200, 201], "create conversation");
  const convoId = mine.json?.conversation?.id || mine.json?.conversationGroup?.id || mine.json?.id;
  expect(convoId, `no conversation id in ${JSON.stringify(mine.json).slice(0, 150)}`);
  const otherEmail = `peek-${run}@bingo.test`;
  await prisma.users.create({ data: { name: "Peek", email: otherEmail, phone: "201000000012", password: await bcrypt.hash(PASSWORD, 10), role: "user" } });
  const otherJar = new Jar();
  await call("POST", "/api/login-user", { jar: otherJar, body: { email: otherEmail, password: PASSWORD } });
  const peek = await call("GET", `/chatting/api/get-messages/${convoId}`, { jar: otherJar });
  expect(peek.status === 401 || peek.status === 403 || peek.status === 404, `other user read the conversation: ${peek.status}`);
  const sellerPeek = await call("GET", `/chatting/api/get-messages/${convoId}`, { jar: sellerJar });
  expect(sellerPeek.status === 401 || sellerPeek.status === 403, `seller on user messages route: ${sellerPeek.status}`);
});

await check("tokens: an expired or forged access token gets 401, never data", async () => {
  const jwt = require("jsonwebtoken");
  const expired = jwt.sign({ id: state.userId, role: "user" }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: -10 });
  const bad = jwt.sign({ id: state.userId, role: "user" }, "wrong-secret", { expiresIn: 900 });
  for (const token of [expired, bad, "not-a-token"]) {
    const r = await fetch(GATEWAY + "/api/logged-in-user", { headers: { cookie: `access_token=${token}` } });
    expect(r.status === 401, `token check returned ${r.status}`);
  }
});

await check("odd input stays 4xx: unicode, huge strings, empty bodies", async () => {
  const weird = await call("GET", `/product/api/search-advanced?query=${encodeURIComponent("\u202e\u0627\u0644\u0639\u0631\u0628\u064a\u0629 \ud83d\ude00 " + "x".repeat(5000))}`);
  expect(weird.status < 500, `unicode+huge search returned ${weird.status}`);
  const empty = await call("POST", "/order/api/create-payment-session", { jar: userJar, body: {} });
  expect(empty.status >= 400 && empty.status < 500, `empty session body: ${empty.status}`);
  const emptyVerify = await call("POST", "/api/verify-user", { body: {} });
  expect(emptyVerify.status >= 400 && emptyVerify.status < 500, `empty verify body: ${emptyVerify.status}`);
  const longName = await call("PUT", "/order/api/cancel-order/not-an-id", { jar: userJar, body: { reason: "x".repeat(20000) } });
  expect(longName.status < 500, `huge reason returned ${longName.status}`);
});

await check("chat websocket: bad token refused, a chat message reaches the seller", async () => {
  const WebSocket = require("ws");
  // earlier checks rotate and revoke this user's session; the server closes a socket whose session is gone
  const fresh = await call("POST", "/api/login-user", { jar: userJar, body: { email: user.email, password: user.password } });
  expectStatus(fresh, [200], "login before the websocket check");
  const WS = CHATTING_WS.replace("http", "ws") + "/";
  const connect = (cookie) => new Promise((resolve) => {
    const w = new WebSocket(WS, { headers: { cookie } });
    w.msgs = [];
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    w.on("message", (m) => { try { w.msgs.push(JSON.parse(m.toString())); } catch {} });
    // a rejected socket is closed by the server right after the upgrade, so wait a moment after open
    w.on("open", () => setTimeout(() => done(w), 1500));
    w.on("close", (code) => done({ closed: code }));
    w.on("error", () => done({ closed: -1 }));
    setTimeout(() => done({ closed: 0 }), 12000);
  });
  // This socket now goes through the gateway, so a close that is not 4001 has two
  // possible authors: the chat service refusing the token (4001, what this
  // asserts) or the gateway failing the upgrade before the service saw it (a
  // handshake error, a 502, a close with no code). The message names both, so a
  // red here sends the reader to the right log instead of to the chat service
  // for a fault in the door.
  const bad = await connect("access_token=forged-token");
  expect(bad.closed === 4001, `forged token close code ${bad.closed} - 4001 is the chat service refusing the token; anything else can be the gateway failing the upgrade through ${CHATTING_WS} (check the api-gateway log as well as chatting-service's)`);

  const convo = await call("POST", "/chatting/api/create-user-conversationGroup", { jar: userJar, body: { sellerId: state.sellerId } });
  const convoId = convo.json?.conversation?.id || convo.json?.conversationGroup?.id || convo.json?.id;
  expect(convoId, `no conversation id in ${JSON.stringify(convo.json).slice(0, 150)}`);
  const sellerWs = await connect(sellerJar.header());
  expect(!sellerWs.closed, `seller ws closed ${sellerWs.closed} through ${CHATTING_WS} - the upgrade can have failed at the gateway or the chat service`);
  const userWs = await connect(userJar.header());
  expect(!userWs.closed, `user ws closed ${userWs.closed} through ${CHATTING_WS} - the upgrade can have failed at the gateway or the chat service`);
  const body = `hello ${run}`;
  userWs.send(JSON.stringify({ type: "NEW_MESSAGE", fromUserId: state.userId, toUserId: state.sellerId, messageBody: body, conversationId: convoId, senderType: "user" }));
  let got = null;
  for (let i = 0; i < 20 && !got; i++) {
    got = sellerWs.msgs.find((m) => m.type === "NEW_MESSAGE" && m.payload?.content === body);
    if (!got) await sleep(500);
  }
  expect(got, "the seller never received the chat message");
  userWs.terminate(); sellerWs.terminate();
});


await check("malformed ids get a 400, not a 500, on the cart, wishlist and address routes", async () => {
  const bad = "not-an-id";
  const calls = [
    ["DELETE", `/product/api/cart/remove/${bad}`, undefined],
    ["GET", `/product/api/wishlist/check/${bad}`, undefined],
    ["DELETE", `/product/api/wishlist/remove/${bad}`, undefined],
    ["POST", "/product/api/cart/add", { productId: bad, quantity: 1 }],
    ["PUT", "/product/api/cart/update", { productId: bad, quantity: 2 }],
    ["POST", "/product/api/wishlist/add", { productId: bad }],
    ["DELETE", `/api/delete-address/${bad}`, {}],
    ["PUT", `/api/edit-address/${bad}`, { label: "Home" }],
    ["PUT", `/api/set-default-address/${bad}`, {}],
  ];
  for (const [m, u, body] of calls) {
    const r = await call(m, u, body === undefined ? { jar: userJar } : { jar: userJar, body });
    expect(r.status === 400, `${m} ${u} returned ${r.status}`);
  }
});

await check("malformed ids get a 400, not a 500, on the admin verification, slider and promote routes", async () => {
  const bad = "not-an-id";
  const calls = [
    ["GET", `/admin/api/verifications/${bad}`, undefined],
    ["POST", `/admin/api/verifications/${bad}/review`, { action: "approve" }],
    ["PUT", `/admin/api/sliders/${bad}`, { title: "x", imageUrl: "y" }],
    ["DELETE", `/admin/api/sliders/${bad}`, {}],
    ["POST", `/admin/api/sellers/${bad}/promote-to-admin`, {}],
  ];
  for (const [m, u, body] of calls) {
    const r = await call(m, u, body === undefined ? { jar: adminJar } : { jar: adminJar, body });
    expect(r.status === 400, `${m} ${u} returned ${r.status}`);
  }
});


await check("malformed ids get a 400, not a 500, on the review routes", async () => {
  const bad = "not-an-id";
  const calls = [
    ["GET", `/product/api/get-user-review/${bad}`, undefined],
    ["POST", "/product/api/create-review", { productId: bad, rating: 5, reviews: "nice" }],
    ["DELETE", "/product/api/delete-review", { reviewId: bad }],
  ];
  for (const [m, u, body] of calls) {
    const r = await call(m, u, body === undefined ? { jar: userJar } : { jar: userJar, body });
    expect(r.status === 400, `${m} ${u} returned ${r.status}`);
  }
});


await check("malformed ids get a 400, not a 500, on the follow and unfollow routes", async () => {
  const bad = "not-an-id";
  const calls = [
    ["POST", "/api/follow-shop", { shopId: bad }],
    ["POST", "/api/unfollow-shop", { shopId: bad }],
    ["POST", "/seller/api/follow-shop", { shopId: bad }],
    ["POST", "/seller/api/unfollow-shop", { shopId: bad }],
  ];
  for (const [m, u, body] of calls) {
    const r = await call(m, u, { jar: userJar, body });
    expect(r.status === 400, `${m} ${u} returned ${r.status}`);
  }
});


// Row 326: the same browser holding a buyer and a seller session. The seller's
// write has to carry the seller's token, not whichever CSRF cookie happens to be
// first in the jar, and the buyer's token has to be refused on it.
await check("a browser holding two sessions sends each route the token for its own role", async () => {
  const shared = new Jar();
  shared.c.seller_access_token = sellerJar.c.seller_access_token;
  shared.c.seller_refresh_token = sellerJar.c.seller_refresh_token;
  shared.c.seller_csrf_token = sellerJar.c.seller_csrf_token;
  // The buyer's cookie is present in the jar too, as a browser that signed in as
  // a buyer before the seller would hold it.
  shared.c.csrf_token = userJar.c.csrf_token;
  const body = { name: `Shared ${run}`, bio: "bio", address: "4 Test St", opening_hours: "9-5", category: ["home"] };

  const asSeller = await call("POST", "/api/create-shop", { jar: shared, csrfRole: "seller", body });
  // 409 is the shop this seller already has: the request got past the guard and
  // the CSRF check and reached the handler, which is what the role's own token
  // buys it.
  expect(asSeller.status === 409, `the seller's own token got ${asSeller.status} instead of the handler's answer`);

  const asBuyer = await call("POST", "/api/create-shop", { jar: shared, csrfToken: userJar.c.csrf_token, body });
  expect(asBuyer.status === 403, `a buyer's token was accepted on a seller route: ${asBuyer.status}`);
  expect(asBuyer.json?.code === "CSRF_TOKEN_MISSING", `code was ${JSON.stringify(asBuyer.json?.code)}`);
});

await check("creating a second shop answers 409, not a 500", async () => {
  const body = { name: `Second ${run}`, bio: "bio", address: "2 Test St", opening_hours: "9-5", category: ["home"] };
  const r = await call("POST", "/api/create-shop", { jar: sellerJar, body });
  expect(r.status === 409, `second create-shop returned ${r.status}`);
});


await check("search with a non-numeric price filter or a huge query answers 200, not a 500", async () => {
  const bad = await call("GET", "/product/api/search-advanced?minPrice=abc&maxPrice=xyz", { jar: userJar });
  expect(bad.status === 200, `non-numeric price filter returned ${bad.status}`);
  const huge = await call("GET", `/product/api/search-products?q=${"a".repeat(5000)}`, { jar: userJar });
  expect(huge.status === 200, `huge query returned ${huge.status}`);
});


await check("a seller cannot delete another shop's product image", async () => {
  const other = await prisma.sellers.create({ data: { name: "Img Seller", email: `img-${run}@bingo.test`, phone_number: sparePhone(99), country: "EG", password: "x" } });
  const otherShop = await prisma.shops.create({ data: { name: `Img Shop ${run}`, slug: `img-shop-${run}`, address: "3 Test St", category: [], socialLinks: [], sellerId: other.id } });
  const otherProduct = await prisma.products.create({
    data: {
      title: `Img Mug ${run}`, slug: `img-mug-${run}`, category: "home", subCategory: "kitchen",
      short_description: "s", detailed_description: "l", stock: 1, regular_price: 10, sale_price: 10,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: otherShop.id,
    },
  });
  await prisma.images.create({ data: { file_id: `fake-file-${run}`, url: "https://example.com/x.webp", productsId: otherProduct.id } });
  const r = await call("DELETE", "/product/api/delete-product-image", { jar: sellerJar, body: { fileId: `fake-file-${run}` } });
  expect(r.status === 403, `deleting another shop's image returned ${r.status}`);
});

await check("two parallel likes on one blog end in one like, and unlikes stay clean", async () => {
  const blog = await prisma.blog.create({ data: { title: `Race ${run}`, content: "body", authorId: state.sellerId, status: "Accepted" } });
  const likes = await Promise.all([
    call("POST", `/blogs/${blog.id}/likes`, { jar: userJar }),
    call("POST", `/blogs/${blog.id}/likes`, { jar: userJar }),
  ]);
  expect(likes.every((r) => r.status < 300), `parallel likes got ${likes.map((r) => r.status)}`);
  const likeCount = await prisma.blogLike.count({ where: { blogId: blog.id, userId: state.userId } });
  // The route is a toggle. Two calls that overlap end with one like; if the second starts
  // after the first finished it removes it, so 0 is also a correct result. What must never
  // happen is a duplicate, which the unique index forbids.
  expect(likeCount <= 1, `like count after parallel likes is ${likeCount}`);
  const unlikes = await Promise.all([
    call("POST", `/blogs/${blog.id}/likes`, { jar: userJar }),
    call("POST", `/blogs/${blog.id}/likes`, { jar: userJar }),
  ]);
  expect(unlikes.every((r) => r.status < 300), `parallel unlikes got ${unlikes.map((r) => r.status)}`);
  const afterCount = await prisma.blogLike.count({ where: { blogId: blog.id, userId: state.userId } });
  // Two toggles that arrive a moment apart can legitimately end liked (unlike, then like),
  // so the check is that nothing errors and no duplicate like is left behind.
  expect(afterCount <= 1, `like count after parallel unlikes is ${afterCount}`);
});

await check("blog comment report with a bad id answers 400, not a 500", async () => {
  const r = await call("POST", "/blogs/comments/not-a-real-id/report", { jar: userJar, body: { reason: "spam" } });
  expect([400, 404].includes(r.status), `bad comment id on report returned ${r.status}`);
  const adminR = await call("PUT", "/blogs/admin/reports/not-a-real-id/review", { jar: adminJar, body: { action: "DISMISSED" } });
  expect([400, 404].includes(adminR.status), `bad report id on review returned ${adminR.status}`);
});

await check("a blog upload that is not an image is refused before ImageKit", async () => {
  const r = await call("POST", "/blogs/upload-image", { jar: sellerJar, body: { file: "aGVsbG8gd29ybGQ=", fileName: "notes.txt", folder: "/blogs" } });
  expectStatus(r, [400], "non-image blog upload");
});

await check("two parallel conversation requests leave the pair with one chat", async () => {
  const s2 = await prisma.sellers.create({ data: { name: `Chat Seller ${run}`, email: `chat-seller-${run}@bingo.test`, phone_number: sparePhone(97), country: "EG", password: "x" } });
  const both = await Promise.all([
    call("POST", "/chatting/api/create-user-conversationGroup", { jar: userJar, body: { sellerId: s2.id } }),
    call("POST", "/chatting/api/create-user-conversationGroup", { jar: userJar, body: { sellerId: s2.id } }),
  ]);
  expect(both.every((r) => r.status < 300), `parallel conversation creates got ${both.map((r) => r.status)}`);
  const groups = await prisma.conversationGroup.count({ where: { isGroup: false, participantIds: { hasEvery: [state.userId, s2.id] } } });
  expect(groups === 1, `conversation groups for the pair: ${groups}`);
});

await check("a slider upload that is not an image is refused before ImageKit", async () => {
  const r = await call("POST", "/admin/api/sliders/upload-image", { jar: adminJar, body: { file: "aGVsbG8gd29ybGQ=", fileName: "notes.txt", folder: "/sliders" } });
  expectStatus(r, [400], "non-image slider upload");
});

await check("deleting a missing notification answers 404, not a 500", async () => {
  const missing = "0123456789abcdef01234567";
  const asUser = await call("DELETE", `/admin/api/user-notifications/${missing}`, { jar: userJar });
  expectStatus(asUser, [404], "user delete missing notification");
  const asAdmin = await call("DELETE", `/admin/api/notifications/${missing}`, { jar: adminJar });
  expectStatus(asAdmin, [404], "admin delete missing notification");
});

await check("shop review with a bad shop id or a bad rating answers 400, not a 500", async () => {
  const badId = await call("POST", "/seller/api/create-review", { jar: userJar, body: { shopId: "not-a-real-id", rating: 5, reviews: "nice" } });
  expectStatus(badId, [400], "review with bad shop id");
  const badRating = await call("POST", "/seller/api/create-review", { jar: userJar, body: { shopId: state.shopId, rating: 7, reviews: "nice" } });
  expectStatus(badRating, [400], "review with rating 7");
  const nanRating = await call("POST", "/seller/api/create-review", { jar: userJar, body: { shopId: state.shopId, rating: "abc", reviews: "nice" } });
  expectStatus(nanRating, [400], "review with text rating");
});

await check("a bad date filter on seller events answers 400, not a 500", async () => {
  const r = await call("GET", `/seller/api/get-seller-events/${state.shopId}?dateFrom=not-a-date`);
  expectStatus(r, [400], "events with bad dateFrom");
});

await check("two parallel reviews of one product leave a single review", async () => {
  const paid = await prisma.orders.findFirst({ where: { userId: state.userId, shopId: state.shopId } });
  const before = { status: paid.status, deliveryStatus: paid.deliveryStatus, deliveryDisputedAt: paid.deliveryDisputedAt, refundStatus: paid.refundStatus };
  // a review needs a paid and delivered order (#262); the null fields are what checkout writes
  await prisma.orders.update({ where: { id: paid.id }, data: { status: "Paid", deliveryStatus: "Delivered", deliveryDisputedAt: null, refundStatus: null } });
  const both = await Promise.all([
    call("POST", "/product/api/create-review", { jar: userJar, body: { productId: state.productA.id, rating: 5, reviews: "great" } }),
    call("POST", "/product/api/create-review", { jar: userJar, body: { productId: state.productA.id, rating: 4, reviews: "good" } }),
  ]);
  expect(both.every((r) => [201, 400].includes(r.status)), `parallel reviews got ${both.map((r) => r.status)}`);
  const count = await prisma.productReviews.count({ where: { userId: state.userId, productsId: state.productA.id } });
  expect(count === 1, `review count is ${count}`);
  // leave the order as it was, a paid order would block the shop-deletion check below
  await prisma.orders.update({ where: { id: paid.id }, data: before });
});

await check("two parallel follows of one shop leave a single follow", async () => {
  const both = await Promise.all([
    call("POST", "/seller/api/follow-shop", { jar: userJar, body: { shopId: state.shopId } }),
    call("POST", "/seller/api/follow-shop", { jar: userJar, body: { shopId: state.shopId } }),
  ]);
  expect(both.every((r) => [200, 201].includes(r.status)), `parallel follows got ${both.map((r) => r.status)}`);
  const count = await prisma.followers.count({ where: { userId: state.userId, shopId: state.shopId } });
  expect(count === 1, `follow count is ${count}`);
  const ghost = await call("POST", "/seller/api/follow-shop", { jar: userJar, body: { shopId: "64a1b2c3d4e5f60718293a4b" } });
  expectStatus(ghost, [404], "following a shop that does not exist");
});

await check("admin user routes answer 400 or 404 instead of 500 for bad ids and bodies", async () => {
  const badId = "not-a-real-id";
  const missingId = "64a1b2c3d4e5f60718293a4b";
  const checks = [
    await call("POST", `/admin/api/users/${badId}/block`, { jar: adminJar, body: { isBlocked: true } }),
    await call("PUT", `/admin/api/users/${badId}`, { jar: adminJar, body: { name: "x" } }),
    await call("PATCH", `/admin/api/users/${badId}/restore`, { jar: adminJar }),
    await call("GET", `/admin/api/users/${badId}/details`, { jar: adminJar }),
  ];
  expect(checks.every((r) => r.status === 400), `bad ids got ${checks.map((r) => r.status)}`);
  const missing = [
    await call("POST", `/admin/api/users/${missingId}/block`, { jar: adminJar, body: { isBlocked: true } }),
    await call("PUT", `/admin/api/users/${missingId}`, { jar: adminJar, body: { name: "x" } }),
    await call("PATCH", `/admin/api/users/${missingId}/restore`, { jar: adminJar }),
  ];
  expect(missing.every((r) => r.status === 404), `unknown ids got ${missing.map((r) => r.status)}`);
  const badRole = await call("PUT", `/admin/api/users/${state.userId}`, { jar: adminJar, body: { role: "superadmin" } });
  expectStatus(badRole, [400], "update with an unknown role");
  const badBlock = await call("POST", `/admin/api/users/${state.userId}/block`, { jar: adminJar, body: { isBlocked: "yes" } });
  expectStatus(badBlock, [400], "block with a non-boolean flag");
});

await check("admin seller and slider routes answer 400 or 404 instead of 500 for bad input", async () => {
  const badId = "not-a-real-id";
  const missingId = "64a1b2c3d4e5f60718293a4b";
  const badPut = await call("PUT", `/admin/api/sellers/${badId}`, { jar: adminJar, body: { name: "x" } });
  const badRestore = await call("PATCH", `/admin/api/sellers/${badId}/restore`, { jar: adminJar });
  expect(badPut.status === 400 && badRestore.status === 400, `bad seller ids got ${badPut.status},${badRestore.status}`);
  const missingPut = await call("PUT", `/admin/api/sellers/${missingId}`, { jar: adminJar, body: { name: "x" } });
  const missingRestore = await call("PATCH", `/admin/api/sellers/${missingId}/restore`, { jar: adminJar });
  expect(missingPut.status === 404 && missingRestore.status === 404, `unknown seller ids got ${missingPut.status},${missingRestore.status}`);
  // The image URL has to be one the storefront can render, or the write path refuses the
  // body before anything looks for the row and the two checks below stop testing what they
  // name. `example.com` was that shape: a host outside the allowlist made the missing-row
  // PUT answer 400 "Image URL must be on a host the storefront can display", so the 404 this
  // flow exists to pin was never reached and the flow went red on a product that was right.
  const renderable = "https://ik.imagekit.io/dummy/a.webp";
  const badDate = await call("POST", "/admin/api/sliders", { jar: adminJar, body: { title: "t", imageUrl: renderable, startDate: "not-a-date" } });
  expectStatus(badDate, [400], "slider with an unreadable startDate");
  // The status alone cannot say which rule answered: this call passed for the wrong reason
  // once already, when the host rule refused the body and the date was never read. So the
  // sentence has to name the field the request was built to break.
  expect(/startDate/i.test(String(badDate.json?.message ?? "")), `the date refusal must name startDate, it read: ${badDate.json?.message}`);
  const missingSlider = await call("PUT", `/admin/api/sliders/${missingId}`, { jar: adminJar, body: { title: "t", imageUrl: renderable } });
  expectStatus(missingSlider, [404], "updating a slider that does not exist");
});

await check("the strict auth limiter answers 429 past 5 attempts a minute from one address", async () => {
  const ip = freshIp();
  const results = [];
  for (let i = 0; i < 7; i++)
    results.push(await call("POST", "/api/login-user", { ip, body: { email: `nobody-${run}@bingo.test`, password: "Passw0rdTest1" } }));
  expect(results.some((r) => r.status === 429), `no 429 among ${results.map((r) => r.status).join(",")}`);
  expect(results.filter((r) => r.status === 429).length <= 2, `more than 2 of 7 limited: ${results.map((r) => r.status).join(",")}`);
});

await check("changing a password to fewer than 8 characters is refused", async () => {
  const short = await call("POST", "/api/change-password", { jar: userJar, body: { currentPassword: PASSWORD, newPassword: "short1", confirmPassword: "short1" } });
  expectStatus(short, [400], "short new password");
  const reset = await call("POST", "/api/reset-password-user", { jar: userJar, body: { email: user.email, newPassword: "short1" } });
  expect(reset.status === 400 || reset.status === 403, `reset with a short password got ${reset.status}`);
});

await check("a shop restore keeps the products the seller deleted on their own", async () => {
  // The product delete route needs a verified seller; set the same state directly.
  await prisma.products.update({
    where: { id: state.productB.id },
    data: { isDeleted: true, deletedAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
  });
  const badDate = await call("DELETE", "/seller/api/delete", { jar: sellerJar, body: { deletionDate: "not-a-date" } });
  expectStatus(badDate, [400], "shop delete with an unreadable date");
  // earlier COD checks leave pending orders on this shop: an open order must
  // refuse the deletion, and it goes through once they are cancelled
  const blocked = await call("DELETE", "/seller/api/delete", { jar: sellerJar, body: {} });
  expectStatus(blocked, [400], "shop delete with an open order");
  await prisma.orders.updateMany({ where: { shopId: state.shopId, status: { in: ["Paid", "Pending"] } }, data: { status: "Cancelled" } });
  const schedule = await call("DELETE", "/seller/api/delete", { jar: sellerJar, body: {} });
  expectStatus(schedule, [200], "schedule shop deletion");
  const during = await prisma.products.findUnique({ where: { id: state.productA.id } });
  expect(during.isDeleted === true, "shop deletion did not take the product down");
  const restore = await call("PUT", "/seller/api/restore", { jar: sellerJar });
  expectStatus(restore, [200], "restore the shop");
  const a = await prisma.products.findUnique({ where: { id: state.productA.id } });
  const b = await prisma.products.findUnique({ where: { id: state.productB.id } });
  expect(a.isDeleted === false, "product a was not restored");
  expect(b.isDeleted === true, "the seller's own delete was resurrected by the shop restore");});

await check("two parallel follows on the auth route leave a single follow", async () => {
  const spareSeller = await prisma.sellers.create({ data: { name: "Follow Seller", email: `follow-${run}@bingo.test`, phone_number: sparePhone(98), country: "EG", password: "x" } });
  const spare = await prisma.shops.create({ data: { name: `Follow Shop ${run}`, slug: `follow-shop-${run}`, address: "4 Test St", category: [], socialLinks: [], sellerId: spareSeller.id } });
  const both = await Promise.all([
    call("POST", "/api/follow-shop", { jar: userJar, body: { shopId: spare.id } }),
    call("POST", "/api/follow-shop", { jar: userJar, body: { shopId: spare.id } }),
  ]);
  expect(both.every((r) => [200, 400].includes(r.status)), `parallel auth follows got ${both.map((r) => r.status)}`);
  const count = await prisma.followers.count({ where: { userId: state.userId, shopId: spare.id } });
  expect(count === 1, `auth follow count is ${count}`);
  const unfollows = await Promise.all([
    call("POST", "/api/unfollow-shop", { jar: userJar, body: { shopId: spare.id } }),
    call("POST", "/api/unfollow-shop", { jar: userJar, body: { shopId: spare.id } }),
  ]);
  expect(unfollows.every((r) => [200, 400].includes(r.status)), `parallel auth unfollows got ${unfollows.map((r) => r.status)}`);
  const left = await prisma.followers.count({ where: { userId: state.userId, shopId: spare.id } });
  expect(left === 0, `auth follow rows left: ${left}`);
});
await check("product update refuses bad prices and dates with a 400, and parallel slug creates leave one product", async () => {
  await prisma.sellers.update({ where: { id: state.sellerId }, data: { isVerified: true } });
  const badPrice = await call("PUT", `/product/api/update-product/${state.productA.id}`, { jar: sellerJar, body: { regular_price: "abc" } });
  expectStatus(badPrice, [400], "update with a non-numeric price");
  const badDate = await call("PUT", `/product/api/update-product/${state.productA.id}`, { jar: sellerJar, body: { starting_date: "not-a-date" } });
  expectStatus(badDate, [400], "update with an unreadable date");
  const slug = `race-${run}`;
  const body = {
    title: `Race ${run}`, short_description: "s", detailed_description: "d", slug,
    tags: ["race"], category: "Electronics", subCategory: "Phones", stock: 5, regular_price: 10,
    images: [{ fileId: `race-${run}`, file_url: "https://example.com/race.webp" }],
  };
  const both = await Promise.all([
    call("POST", "/product/api/create-product", { jar: sellerJar, body }),
    call("POST", "/product/api/create-product", { jar: sellerJar, body }),
  ]);
  expect(both.every((r) => [200, 400].includes(r.status)), `parallel slug creates got ${both.map((r) => r.status)}`);
  const count = await prisma.products.count({ where: { slug } });
  expect(count === 1, `products with the raced slug: ${count}`);
});

await check("today's deals answers a text search instead of erroring", async () => {
  const deal = await prisma.products.create({
    data: {
      title: `Dealmarker ${run}`, slug: `dealmarker-${run}`, category: "home", subCategory: "kitchen",
      short_description: "short", detailed_description: "long", stock: 3, regular_price: 100, sale_price: 80,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId: state.shopId,
    },
  });
  const r = await call("GET", "/product/api/get-todays-deals?search=Dealmarker");
  expect(r.status === 200, `deals search got ${r.status}`);
  expect(JSON.stringify(r.json).includes(deal.id), "the discounted product is missing from the search results");
});

await check("remove-event refuses a malformed product id with a 400", async () => {
  const r = await call("DELETE", "/seller/api/remove-event/not-a-real-id", { jar: sellerJar, body: { productId: "not-a-real-id" } });
  expectStatus(r, [400], "remove-event with a malformed product id");
});
await check("trending products answers a text search, and a new product shows in the shop listing", async () => {
  const trend = await call("GET", `/product/api/get-trending-products?search=Trendprobe${run}`);
  expect(trend.status === 200, `trending search got ${trend.status}: ${JSON.stringify(trend.json).slice(0, 120)}`);
  const listing = await call("GET", "/product/api/get-all-products?limit=100");
  expect(listing.status === 200, `all-products got ${listing.status}`);
  expect(JSON.stringify(listing.json).includes(state.productA.id), "the API-created product is missing from get-all-products");
});

await check("shop and admin product listings show a product without event dates", async () => {
  const shopListing = await call("GET", `/seller/api/get-seller-products/${state.shopId}`);
  expect(shopListing.status === 200, `seller products got ${shopListing.status}`);
  expect(JSON.stringify(shopListing.json).includes(state.productA.id), "product missing from the public shop listing");
  const adminListing = await call("GET", "/admin/api/get-all-products?limit=100", { jar: adminJar });
  expect(adminListing.status === 200, `admin products got ${adminListing.status}`);
  expect(JSON.stringify(adminListing.json).includes(state.productA.id), "product missing from the admin catalog");
  const events = await call("GET", "/product/api/get-all-events?limit=100");
  expect(events.status === 200, `events listing got ${events.status}`);
  expect(!JSON.stringify(events.json).includes(state.productA.id), "a product without dates leaked into the events listing");
});

await check("shop listings filter by country without erroring and hide deleted shops", async () => {
  const byCountry = await call("GET", "/product/api/get-filtered-shops?country=Egypt");
  expect(byCountry.status === 200, `country filter got ${byCountry.status}: ${JSON.stringify(byCountry.json).slice(0, 120)}`);
  await prisma.shops.update({ where: { id: state.shopId }, data: { isDeleted: true } });
  const listed = await call("GET", "/product/api/get-filtered-shops?limit=100");
  expect(listed.status === 200, `filtered shops got ${listed.status}`);
  expect(!JSON.stringify(listed.json).includes(state.shopId), "a deleted shop is still in the filtered listing");
  const brands = await call("GET", `/product/api/brands/showcase?probe=${run}`);
  expect(brands.status === 200, `brands showcase got ${brands.status}`);
  expect(!JSON.stringify(brands.json).includes(state.shopId), "a deleted shop is still in the brands showcase");
  await prisma.shops.update({ where: { id: state.shopId }, data: { isDeleted: false } });
});

await check("parallel discount code creates leave one code", async () => {
  const body = { public_name: `Race ${run}`, discountType: "percentage", discountValue: 10, discountCode: `RACE-${run}` };
  const both = await Promise.all([
    call("POST", "/product/api/create-discount-code", { jar: sellerJar, body }),
    call("POST", "/product/api/create-discount-code", { jar: sellerJar, body }),
  ]);
  expect(both.every((r) => [201, 400].includes(r.status)), `parallel discount creates got ${both.map((r) => r.status)}`);
  const count = await prisma.discount_codes.count({ where: { discountCode: `RACE-${run}` } });
  expect(count === 1, `discount codes with the raced code: ${count}`);
});

await check("the home page slider list respects each slider's schedule window", async () => {
  const future = await prisma.sliders.create({
    data: { title: `Future ${run}`, imageUrl: "https://example.com/f.webp", position: 90, startDate: new Date(Date.now() + 86400000) },
  });
  const live = await prisma.sliders.create({
    data: { title: `Live ${run}`, imageUrl: "https://example.com/l.webp", position: 91 },
  });
  const r = await call("GET", `/admin/api/sliders/active?probe=${run}`);
  expect(r.status === 200, `active sliders got ${r.status}`);
  const body = JSON.stringify(r.json);
  expect(!body.includes(future.id), "a slider scheduled for tomorrow is already showing");
  expect(body.includes(live.id), "an unscheduled active slider is not showing");
  await prisma.sliders.deleteMany({ where: { id: { in: [future.id, live.id] } } });
});

if (MODE === "main") {
await check("backfill-legacy-defaults: absent and null hidden/usedCount become defaults, set values stay", async () => {
  // Real mongod. productReviews has a unique (userId, productsId), so each row gets its own user id.
  const { execFileSync } = await import("child_process");
  const oid = () => ({ $oid: [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join("") });
  const productsId = oid();
  // required Prisma fields, so the rows read back like real ones
  const stamps = () => ({ createdAt: { $date: new Date().toISOString() }, updatedAt: { $date: new Date().toISOString() } });
  const mk = (extra) => ({ userId: oid(), productsId, rating: 4, ...stamps(), ...extra });
  const rows = { absent: mk({}), isNull: mk({ hidden: null }), isFalse: mk({ hidden: false }), isTrue: mk({ hidden: true }) };
  await prisma.$runCommandRaw({ insert: "productReviews", documents: Object.values(rows) });
  const shopRow = { userId: oid(), shopsId: oid(), rating: 4, ...stamps() };
  await prisma.$runCommandRaw({ insert: "shopReviws", documents: [shopRow] });
  const couponAbsent = { discountCode: `LEGACY-A-${run}`, usedCount: undefined, ...stamps() };
  delete couponAbsent.usedCount;
  const couponSet = { discountCode: `LEGACY-S-${run}`, usedCount: 7, ...stamps() };
  await prisma.$runCommandRaw({ insert: "discount_codes", documents: [couponAbsent, couponSet] });
  const idOf = (d) => d.userId.$oid;
  const visible = async () =>
    (await prisma.productReviews.findMany({ where: { productsId: productsId.$oid, hidden: { not: true } }, select: { userId: true } }))
      .map((r) => r.userId).sort();
  const ids = (...names) => names.map((n) => idOf(rows[n])).sort();
  try {
    // before: an absent field is not matched by { not: true }; false and null are
    const before = await visible();
    expect(JSON.stringify(before) === JSON.stringify(ids("isFalse", "isNull")),
      `before the backfill the public filter returned ${before.length} rows, expected only the false and null ones`);
    expect(!before.includes(idOf(rows.absent)), "the absent row was matched before the backfill");

    // dry run writes nothing
    const dry = execFileSync("node", ["scripts/backfill-legacy-defaults.mjs"], { encoding: "utf8" });
    expect(/productReviews: [1-9]\d* rows have hidden absent or null/.test(dry), `dry run output: ${dry}`);
    expect(/shopReviws: [1-9]\d* rows have hidden absent or null/.test(dry), `dry run output: ${dry}`);
    expect(/discount_codes: [1-9]\d* rows have usedCount absent or null/.test(dry), `dry run output: ${dry}`);
    expect(/Dry run/.test(dry), "dry run did not say so");
    expect(JSON.stringify(await visible()) === JSON.stringify(before), "the dry run changed rows");

    // apply, then again: the second run finds nothing
    execFileSync("node", ["scripts/backfill-legacy-defaults.mjs", "--apply"], { encoding: "utf8" });
    const second = execFileSync("node", ["scripts/backfill-legacy-defaults.mjs", "--apply"], { encoding: "utf8" });
    expect(/productReviews: 0 rows/.test(second) && /shopReviws: 0 rows/.test(second) && /discount_codes: 0 rows/.test(second),
      `second run was not a no-op: ${second}`);

    // after: the legacy rows are visible, the hidden one is still hidden
    const after = await visible();
    expect(JSON.stringify(after) === JSON.stringify(ids("absent", "isFalse", "isNull")),
      `after the backfill the public filter returned ${after.length} rows, expected the absent, false and null ones`);
    expect(!after.includes(idOf(rows.isTrue)), "a hidden review became visible");

    const hiddenOf = async (id) => {
      const r = await prisma.$runCommandRaw({ find: "productReviews", filter: { userId: { $oid: id } }, limit: 1 });
      return r.cursor.firstBatch[0].hidden;
    };
    expect((await hiddenOf(idOf(rows.isTrue))) === true, "the hidden:true row was changed");
    const coupons = await prisma.$runCommandRaw({ find: "discount_codes", filter: { discountCode: { $in: [couponAbsent.discountCode, couponSet.discountCode] } } });
    const byCode = Object.fromEntries(coupons.cursor.firstBatch.map((c) => [c.discountCode, c.usedCount]));
    expect(byCode[couponAbsent.discountCode] === 0, `absent usedCount became ${byCode[couponAbsent.discountCode]}`);
    expect(byCode[couponSet.discountCode] === 7, `an existing usedCount changed to ${byCode[couponSet.discountCode]}`);
  } finally {
    await prisma.$runCommandRaw({ delete: "productReviews", deletes: [{ q: { productsId }, limit: 0 }] });
    await prisma.$runCommandRaw({ delete: "shopReviws", deletes: [{ q: { shopsId: shopRow.shopsId }, limit: 0 }] });
    await prisma.$runCommandRaw({ delete: "discount_codes", deletes: [{ q: { discountCode: { $in: [couponAbsent.discountCode, couponSet.discountCode] } }, limit: 0 }] });
  }
});

await check("backfill-product-counters: a stale snapshot cannot put an edited field back", async () => {
  const { recompute, counterWriteStages } = await import("../../scripts/backfill-product-counters.mjs");
  const pid = "64b7f0f0f0f0f0f0f0b0c001";
  const productId = { $oid: pid };
  const now = new Date();
  await prisma.$runCommandRaw({
    insert: "products",
    documents: [{
      _id: productId, title: "counter fixture", sale_price: 100, stock: 5,
      totalSales: 0, isDeleted: false, createdAt: now, updatedAt: now,
    }],
  });
  await prisma.$runCommandRaw({
    insert: "stock_reservations",
    documents: [{ sessionId: "counter-fixture-session", productId, quantity: 3, state: "held", createdAt: now, updatedAt: now }],
  });
  try {
    // the snapshot the script reads, before anything else happens
    const read = await prisma.$runCommandRaw({ aggregate: "products", pipeline: [{ $match: { _id: productId } }, ...recompute], cursor: {} });
    const snapshot = read.cursor.firstBatch[0];
    expect(snapshot && snapshot.reservedStock === 3, `the snapshot did not compute the held units: ${JSON.stringify(snapshot)}`);

    // the edit a live shop makes while the script is between its read and its write
    await prisma.$runCommandRaw({
      update: "products",
      updates: [{ q: { _id: productId }, u: { $set: { sale_price: 250, stock: 9 } } }],
    });

    // the script's own write stages, applied to the stale document
    await prisma.$runCommandRaw({ aggregate: 1, pipeline: [{ $documents: [snapshot] }, ...counterWriteStages], cursor: {} });

    const after = (await prisma.$runCommandRaw({ find: "products", filter: { _id: productId }, limit: 1 })).cursor.firstBatch[0];
    expect(after.reservedStock === 3, `reservedStock is ${after.reservedStock}, expected the recomputed 3`);
    expect(after.sale_price === 250, `the stale snapshot put sale_price back to ${after.sale_price}`);
    expect(after.stock === 9, `the stale snapshot put stock back to ${after.stock}`);
  } finally {
    await prisma.$runCommandRaw({ delete: "products", deletes: [{ q: { _id: productId }, limit: 0 }] });
    await prisma.$runCommandRaw({ delete: "stock_reservations", deletes: [{ q: { sessionId: "counter-fixture-session" }, limit: 0 }] });
  }
});
}

// ---------- a paid session held by a case ----------
// The real handlePaidOrderCannotComplete against the real database, with the
// Stripe stub counting refunds. Own file: see tests/e2e/paid-session-held.mjs.
if (MODE !== "early") {
  const { paidSessionHeldChecks } = await import("./paid-session-held.mjs");
  await paidSessionHeldChecks({ check, expect, stripeStub, run });
}

// ---------- the refund reconcile, end to end ----------
// settlePendingRefund against the real database and provider functions, with the
// Stripe stub answering. Own file: see tests/e2e/refund-reconcile.mjs.
if (MODE !== "early") {
  await refundReconcileChecks({ check, expect, prisma, stripeStub, run, state });
  // The charge.refunded gate: a signed event in, and the row afterwards. Runs after
  // the reconcile checks so a refund this file settles cannot be seen by them.
  await chargeRefundGateChecks({ check, expect, prisma, stripeStub, run, state, gateway: GATEWAY, signStripe, freshIp });
  await couponClaimRaceChecks({ check, expect, run });
  await reconcileJobChecks({ check, expect, prisma, redis, run });
}

// ---------- summary ----------
const failed = results.filter((r) => !r.ok);
// The header is written once, by whichever phase writes first; the footer, which counts passes,
// pinned checks and failures apart, is written here and once only.
const lines = summaryLines(results, { header: !fs.existsSync("e2e-results.md") });
console.log("\n" + lines.join("\n"));
fs.appendFileSync("e2e-results.md", lines.join("\n") + "\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines(results, { header: true }).join("\n") + "\n");
}
await prisma.$disconnect();
redis.disconnect();
process.exit(failed.length ? 1 : 0);
