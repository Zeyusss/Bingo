// Real browser clicks, and this one fails the job when a flow is broken:
//   1. a customer logs in, adds a product to the cart and orders it with cash on delivery
//   2. a seller logs in and creates a product with the product form
// Test data only. The image upload is answered by the browser here because ImageKit is not
// reachable in CI, everything else goes to the real services.
import { createRequire } from "module";
import { totp } from "../e2e/totp.mjs";
import fs from "fs";
import cookieAttrs from "./cookie-attrs.js";
import { seedZones } from "./seed-zones.mjs";

const { describeCookie } = cookieAttrs;
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { geoSummary, stubGeo } = require("./geo.js");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");

const GATEWAY = "http://localhost:8080";
const MAIL = "http://localhost:8025";
const USER_UI = "http://localhost:3000";
const SELLER_UI = "http://localhost:3001";
const ADMIN_UI = "http://localhost:3002";
// The chat socket the UIs are built with: the gateway's own address and the path
// it upgrades. Derived rather than written out so a run against another gateway
// measures that gateway.
const CHAT_SOCKET = GATEWAY.replace("http", "ws") + "/chatting";
// The admin console's log stream, on the same gateway and its own path.
const LOG_SOCKET = GATEWAY.replace("http", "ws") + "/logs";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

const prisma = new PrismaClient();
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ipCounter = 500;
const freshIp = () => `10.40.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

const api = async (path, body) => {
  const res = await fetch(GATEWAY + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
};
const otpFromMail = async (to) => {
  for (let i = 0; i < 40; i++) {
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

const results = [];

// The read that says whether a page is signed in, at module scope because two things read it: the
// flow's response listener, and `failureBlock`, which prints its answer. It lived inside `flow` and
// `failureBlock` still read it - so on 1 January a failing flow threw
// `ReferenceError: SESSION_READ_PATH is not defined` while building its own report, and took the FAIL
// line, the annotation, the artifact and every flow after it with it. A constant of the stack belongs
// at the top of the file, where the block that prints it can see it.
const SESSION_READ_PATH = "/api/logged-in-user";

// A failure block a reader can act on without the job log.
//
// The run that broke on 20 Dec carried one annotation, "Process completed with exit code 1", and the
// log needs admin: the flow that died could not be named from outside. So each failure now emits a
// `::error::` annotation - which is what the run page shows without the log - and appends the same
// block to tests/ui/out/click-failures.txt, which the job already uploads as an artifact. The error's
// own text carries Playwright's call log, which names the locator it was waiting on; the first line
// alone (what this used to keep) throws that away.
const failureBlock = ({ index, name, error, page, lastSaid, consoleTail = [], sockets = [], responses = [], droppedResponses = 0, cookies = [], sessionReads = [], pageStore = null, probe = null, screenshot }) => {
  const blockAt = Date.now();
  const text = String(error?.message || error);
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const waiting = lines.find((line) => /waiting for|locator\(|getBy|selector/i.test(line)) ?? lines[0] ?? "(no error text)";
  const said = lastSaid || "(the page logged nothing)";
  return [
    `flow ${index} "${name}" failed`,
    `  step: ${lines[0] ?? "(no error text)"}`,
    `  waiting on: ${waiting}`.slice(0, 500),
    `  page said: ${said}`.slice(0, 500),
    // The last console line alone could not tell a refused upgrade from a socket the flow never
    // saw: a red that says "the page opened no log socket" beside a console line naming one sends
    // the reader to the gateway when the capture is what missed it. Bounded, because a flow that
    // runs in a 25-run window must not bury the assertion it is explaining.
    `  console tail (last ${consoleTail.length}): ${consoleTail.length ? consoleTail.join(" | ") : "(nothing logged)"}`.slice(0, 900),
    `  websocket events the flow saw (last ${sockets.length}): ${sockets.length ? sockets.join(", ") : "(none)"}`.slice(0, 600),
    // A failed flow that cannot name the request it died on reports a shape without the fact: the
    // run that broke on the cart button carried one bare "Failed to load resource: 400" and cost an
    // hour of reading. Only failures are kept, with the method, the URL and the body where there is
    // one, because a wall of 200s buries them.
    `  failed requests (last ${responses.length}${droppedResponses ? `, and ${droppedResponses} earlier 4xx not shown` : ""}): ${responses.length ? responses.join(" | ") : "(none)"}`.slice(0, 1200),
    // Which cookies this context held at the failure, with every attribute that decides whether a
    // request carried a session - and never a value. A cookie value is a session token, an
    // annotation is published and an artifact is kept, so a diagnostic that printed one would leak a
    // credential to explain a red.
    `  cookies the context held (${cookies.length}): ${cookies.length ? cookies.join(" | ") : "(none)"} - values withheld deliberately`.slice(0, 1200),
    // The session read's own answer, which is what separates the two gates a page can share. The
    // header renders its login link whenever `user` is falsy, and `user` is falsy while the read is
    // still pending, so "no owner" and "a read that has not answered" printed identically until this
    // line: a 200 says the read answered and the gate hiding the button is elsewhere, a 401 says the
    // page was told it is not signed in, and no entry says nothing came back at all.
    `  session read (${SESSION_READ_PATH}): ${
      sessionReads.length === 0
        ? "no response in this flow - the read never completed (pending) or never fired"
        : sessionReads
            .map((entry) => `${entry.status} at ${Math.max(0, Math.round((blockAt - entry.at) / 1000))}s before the failure`)
            .join(" | ")
    }`.slice(0, 400),
    // Which of the cart button's gates was shut, which nothing above can say: requests, cookies,
    // sockets and console describe the page's traffic, not its component state, so a missing button
    // reads the same whether the page had no session, was still loading one, or held an empty cart.
    // `cart lines` and `cartOwnerId` come from the store the page persists; the sign-in link is the
    // header's own `user ? profile : login` branch, so its presence is the page's answer to whether
    // this render thinks it has a session. Read at the failure, so it describes the page then.
    `  page store at the failure: ${
      pageStore === null
        ? "(not read)"
        : pageStore.error
          ? `the read failed: ${pageStore.error}`
          : `cart lines ${pageStore.cartLines} (the store's own cart, which the button only counts for the owner it knows), cartOwnerId ${pageStore.cartOwnerId ?? "none"}, isLoadingCart ${pageStore.isLoadingCart}, a sign-in link on screen: ${pageStore.signInLink ? "yes" : "no"}`
    }`.slice(0, 500),
    // Only a flow that asks for one, and only on failure: a measured answer to the question the dump
    // cannot answer, bounded by the probe's own timeout rather than by this line.
    ...(probe === null ? [] : [`  probe: ${String(probe).slice(0, 400)}`]),
    `  url: ${page.url()}`,
    `  screenshot: ${screenshot}`,
  ].join("\n");
};

// Reporting must not be the reason there is nothing to report on: a closed stdout throws EPIPE, and
// a throw in here would reject the flow and take the remaining ones down with it.
const say = (line) => {
  try {
    console.log(line);
  } catch {
    /* a reader with no stdout still has the artifact */
  }
};

/**
 * GitHub's workflow-command escaping, in the order the runner decodes it: the percent first,
 * because a later `%0A` would otherwise be re-escaped into `%250A`. Without the CR rule a carriage
 * return in an error message ends the annotation at that point and the rest falls back to the log.
 */
const escapeAnnotation = (text) =>
  String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

const flow = async (name, browser, fn, onFailure = null) => {
  const index = results.length + 1;
  say(`--- flow ${index}: ${name}`);
  // The locale is set here rather than left to the runner, because the runner's is not a locale:
  // the workflow pins LANG/LC_ALL to C.UTF-8 so the shell and the CLIs agree on UTF-8, Chromium
  // takes its default locale from LANG, and "C" is not a valid ICU locale - so every default-locale
  // Intl call in the admin bundle throws "Incorrect locale information provided". That error lands
  // during render, the page re-renders, and the log viewer's sockets arrive after a flow's window
  // has closed: one flow failed this way in seven master runs, and the probe added to that flow is
  // what showed the page error behind it. Setting it on the context means Intl never consults the
  // runner at all, and the LANG pin stays as it is.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  await stubGeo(ctx);
  const page = await ctx.newPage();
  // The last thing the page said: a console error or an uncaught exception, whichever came last.
  // Kept on the flow so a failure block can quote it instead of describing the silence.
  let lastSaid = null;
  // What the page said and what sockets it opened, kept to a bounded tail. `lastSaid` is unchanged -
  // it is the last error, which is what the block has always quoted - and these two are the history
  // behind it, printed only when the flow fails.
  const SAID_KEEP = 12;
  const SOCKETS_KEEP = 12;
  const said = [];
  const sockets = [];
  page.on("console", (m) => {
    if (m.type() === "error") lastSaid = `console: ${m.text().slice(0, 300)}`;
    said.push(`${m.type()}: ${m.text().slice(0, 200)}`);
    if (said.length > SAID_KEEP) said.shift();
  });
  page.on("pageerror", (e) => {
    lastSaid = `page error: ${String(e.message).slice(0, 300)}`;
    said.push(`page error: ${String(e.message).slice(0, 200)}`);
    if (said.length > SAID_KEEP) said.shift();
  });
  page.on("websocket", (ws) => {
    sockets.push(ws.url());
    if (sockets.length > SOCKETS_KEEP) sockets.shift();
  });
  // The last twelve responses the page got with a status of 400 or worse, with the method, the URL
  // and the body where one can be read. A tail, not a list: a flow that dies on a button two steps
  // after the request that broke it keeps the twelve nearest the failure, and `dropped` counts the
  // ones the tail pushed out, so the block can say what it did not show instead of implying it saw
  // everything.
  const RESPONSES_KEEP = 12;
  // The session read's own answer, kept apart from the failed-request tail. The tail keeps failures
  // only, so a 200 on this path left no trace at all - and a 200, a 401 and no answer at all are the
  // three states that decide whether the page is still waiting on the read or has been told it is
  // not signed in. Two of them printed the same thing before this line existed.
  const SESSION_READS_KEEP = 4;
  const sessionReads = [];
  const responses = [];
  let droppedResponses = 0;
  page.on("response", (res) => {
    // A diagnostic must not be able to change how the run dies. Everything is inside the guard,
    // including the synchronous reads: `res.request()` can throw when the response's request is not
    // retrievable, and a throw inside a `page.on` callback surfaces on the page's event emitter and
    // takes the process down differently from the failure it was written to explain. The body read
    // is its own promise with its own catch, never awaited by the flow.
    try {
      // Recorded before the failure filter, because a success is the fact that was missing.
      if (res.url().includes(SESSION_READ_PATH)) {
        sessionReads.push({ at: Date.now(), status: res.status() });
        if (sessionReads.length > SESSION_READS_KEEP) sessionReads.shift();
      }
      if (res.status() < 400) return;
      const request = res.request();
      // Where the request came from and of what kind. The cart-button red of 22 Dec held three valid
      // cookies and still sent none, which is either a server-side fetch during the Next render (the
      // browser's jar is not there to send) or a client request on a path that does not carry
      // credentials - two different bugs in two different files, and the block could not say which.
      // The fallback is unexercised: no case drives a response whose request has no
      // `resourceType`. It is visible when it happens rather than silent - every line would read
      // `[unknown, ...]` beside a status that named the failure - so a reader sees that the method
      // was absent instead of reading an empty field as "the page made no such request".
      const kind = typeof request.resourceType === "function" ? request.resourceType() : "unknown";
      const from = res.frame() === page.mainFrame() ? "main frame" : "not the main frame";
      // Whether the request carried a session at all, as a presence and never a value: a cookie is a
      // session token, an annotation is published and an artifact is kept. A same-origin request
      // sends cookies whether or not `withCredentials` is set, so "the browser attached one" and "the
      // service received one" are different facts - the first sends the reader to the rewrite or the
      // proxy between them, the second to a call site that left the origin.
      const carried = (() => {
        try {
          return request.headers()["cookie"] ? "cookie sent: yes" : "cookie sent: no";
        } catch {
          return "cookie sent: unknown";
        }
      })();
      const line = `${res.status()} ${request.method()} ${res.url()} [${kind}, ${from}, ${carried}]`;
      responses.push(line);
      if (responses.length > RESPONSES_KEEP) {
        responses.shift();
        droppedResponses += 1;
      }
      res
        .text()
        .then((body) => {
          const short = String(body ?? "").replace(/\s+/g, " ").slice(0, 200);
          if (!short) return;
          const at = responses.lastIndexOf(line);
          if (at !== -1) responses[at] = `${line} - ${short}`;
        })
        .catch(() => {});
    } catch {
      /* a response that cannot be read is not a reason to lose the flow */
    }
  });
  try {
    await fn(page);
    results.push({ name, ok: true });
    say(`PASS ${name}`);
  } catch (e) {
    const why = String(e.message || e).split("\n")[0].slice(0, 300);
    const screenshot = `${OUT}/click-fail-${name.replace(/\W+/g, "-")}.png`;
    results.push({ name, ok: false, why });
    await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
    // A flow may ask for one measurement the dump cannot make - whether the service behind a socket
    // answers at this moment. It runs here, only on failure, inside its own guard: a probe that threw
    // would replace the report with its own error, and the flow is already in a catch, so the
    // diagnostics it just collected would go with it. Bounded by the probe's own timeout.
    let probe = null;
    if (onFailure) {
      try {
        probe = await onFailure(page);
      } catch (probeError) {
        probe = `the probe itself failed: ${String(probeError?.message || probeError).slice(0, 200)}`;
      }
    }
    // Names and attributes only. `expires` -1 is a session cookie; the rest is what decides
    // whether the failing request could have carried a session at all.
    let cookies = [];
    try {
      // `describeCookie` is a module so the formatting can be driven by a case; `click-flows.mjs`
      // runs its flows when imported, so nothing here can be tested from outside.
      cookies = (await page.context().cookies()).map(describeCookie);
    } catch {
      /* a context that cannot be read is not a reason to lose the report */
    }
    // The page's own store, read at the failure. The cart button renders on three gates and none of
    // the lines above can see one of them. This answers two from the store the page persists and the
    // third from the header's own sign-in branch - without the app carrying a diagnostic for a test,
    // and without a flow asserting on state it does not own. Guarded like the probe: a page that has
    // already crashed must not take the report down with it.
    let pageStore = null;
    try {
      pageStore = await page.evaluate(() => {
        const raw = window.localStorage.getItem("store-storage");
        const state = raw ? JSON.parse(raw).state ?? null : null;
        return {
          cartLines: Array.isArray(state?.cart) ? state.cart.length : null,
          cartOwnerId: state?.cartOwnerId ?? null,
          isLoadingCart: typeof state?.isLoadingCart === "boolean" ? state.isLoadingCart : null,
          // The header's own link, by its own copy. A document-wide query matched the side cart's
          // "Sign In" as well, so it was true on a page whose header was not signed out at all.
          signInLink: [...document.querySelectorAll('a[href="/login"]')].some((link) =>
            /Login\s*\/\s*Register/i.test(link.textContent || ""),
          ),
        };
      });
    } catch (storeError) {
      pageStore = { error: String(storeError?.message || storeError).slice(0, 200) };
    }
    // The flow's own failure is said first, and the block is built inside a guard: a report that
    // throws must not be able to take the FAIL line, the annotation, the artifact or the flows after
    // it with it. That is what happened on 1 January - `failureBlock` read a constant declared in
    // this function's body, so it threw while describing the first failure and the step ended with a
    // ReferenceError instead of a named flow.
    say(`FAIL ${name}: ${why} (url ${page.url()})`);
    let block;
    try {
      block = failureBlock({ index, name, error: e, page, lastSaid, consoleTail: said, sockets, responses, droppedResponses, cookies, sessionReads, pageStore, probe, screenshot });
    } catch (reporterError) {
      block =
        `flow ${index} "${name}" failed and the failure block could not be built: ${String(reporterError?.message || reporterError).slice(0, 300)}` +
        `\n  the flow said: ${why}`;
    }
    say(block);
    // The annotation and the artifact, in their own guard: a closed stdout or a full disk here
    // must not skip the flows that have not run yet.
    try {
      say(`::error::${escapeAnnotation(block)}`);
      fs.appendFileSync(`${OUT}/click-failures.txt`, `${block}\n\n`);
    } catch (reportingError) {
      say(`(the failure block could not be reported: ${String(reportingError?.message || reportingError)})`);
    }
  }
  await ctx.close();
};
// next dev compiles a page on first visit; clicking before it is ready submits nothing, so open every page once first
// The query devtools launcher is a fixed button in the bottom-right corner of all three UIs, and it
// takes the pointer from whatever sits under it. It is mounted in a development build, and the e2e
// stack serves every UI with `next dev` - so it was mounted in CI, it intercepted the floating cart
// button's click until the 15s timeout, and 41 master heads were red for an overlay rather than for
// a missing button. A page that mounts it is a page these flows cannot measure, so it is refused
// here rather than clicked through: a flow that clicks through an overlay is measuring the overlay.
const assertNoDevtoolsOverlay = async (p, url) => {
  const mounted = await p
    .evaluate(() => Boolean(document.querySelector(".tsqd-parent-container")))
    .catch(() => false);
  if (mounted) {
    throw new Error(
      `the TanStack Query devtools launcher is mounted on ${url}, and it sits over the bottom-right corner ` +
        "where the floating cart button is. Leave NEXT_PUBLIC_QUERY_DEVTOOLS unset for the e2e stack: it is " +
        "what mounts the launcher, and this run cannot measure a button the launcher covers",
    );
  }
};

const open = async (p, url) => {
  await p.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await p.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await p.waitForTimeout(1000);
  await assertNoDevtoolsOverlay(p, url);
};
const warmUp = async (browser, urls) => {
  // The same locale as `flow()`: this is the warm-up context, and a page that throws on Intl here
  // leaves a worse first visit behind than no warm-up at all.
  const ctx = await browser.newContext({ locale: "en-US" });
  await stubGeo(ctx);
  const p = await ctx.newPage();
  for (const u of urls) await open(p, u).catch(() => {});
  await ctx.close();
};
const login = async (p, url, emailPh, passPh, email, password) => {
  for (let i = 0; i < 3; i++) {
    await open(p, url);
    await p.getByPlaceholder(emailPh).fill(email);
    await p.getByPlaceholder(passPh).fill(password);
    await p.locator('button[type="submit"]').first().click();
    try { await p.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 20000 }); return; } catch {}
  }
  throw new Error("login did not leave the login page after 3 tries");
};
// The admin console answers a failed sign-in by sending the browser back to its
// own root, so "we left /login" is not proof of a session. This waits for the
// orders page itself and retries the sign-in once. If it still never renders, the
// error carries the page's own text and URL, so the next failure says what was on
// screen instead of only that a locator was missing.
// The admin account has a second factor, so the password is one step of two. A fresh admin is
// shown the key once and enrols; a later sign-in enters a code. Both are done here the way the
// page does them - the key is read off the screen, the code computed from it, and the form
// submitted - rather than by calling the API behind the UI, because this harness exists to
// drive what a person drives.
const completeAdminFactor = async (p) => {
  const enrol = p.getByText("Set up your authenticator", { exact: false });
  const codeStep = p.getByText("One more step", { exact: false });
  await Promise.race([
    p.waitForURL((u) => /\/dashboard/.test(u.pathname), { timeout: 20000 }).catch(() => {}),
    enrol.waitFor({ timeout: 20000 }).catch(() => {}),
    codeStep.waitFor({ timeout: 20000 }).catch(() => {}),
  ]);

  if (await enrol.isVisible().catch(() => false)) {
    const shown = await p.locator("code").first().innerText();
    const secret = shown.replace(/[^A-Za-z2-7]/g, "").toUpperCase();
    expect(secret.length >= 16, `the enrolment screen showed no usable key: ${JSON.stringify(shown.slice(0, 40))}`);
    data.admin.secret = secret;
    await p.getByPlaceholder("123456").fill(totp(secret));
    await p.getByRole("button", { name: /turn on the authenticator/i }).click();
    // The ten recovery codes are shown once; the page moves on only after they are acknowledged.
    await p.getByRole("button", { name: /i have saved them/i }).click({ timeout: 20000 });
    await p.waitForURL((u) => /\/dashboard/.test(u.pathname), { timeout: 20000 }).catch(() => {});
    return;
  }

  if (await codeStep.isVisible().catch(() => false)) {
    expect(data.admin.secret, "the admin's authenticator key was never captured in this run");
    await p.getByPlaceholder("123456").fill(totp(data.admin.secret));
    await p.getByRole("button", { name: /^continue$/i }).click();
    await p.waitForURL((u) => /\/dashboard/.test(u.pathname), { timeout: 20000 }).catch(() => {});
  }
};

const loginAdmin = async (p) => {
  for (let attempt = 1; attempt <= 2; attempt++) {
    await open(p, `${ADMIN_UI}/`);
    await p.getByPlaceholder("Support@bingo.com").fill(data.admin.email);
    await p.getByPlaceholder("***********").fill(data.admin.password);
    await p.locator('button[type="submit"]').first().click();
    // The password step does not sign anyone in: it leaves a challenge, and the page then asks
    // for a code (or for enrolment). Only a /dashboard URL means a session exists.
    await completeAdminFactor(p);
    await open(p, `${ADMIN_UI}/dashboard/orders`);
    try {
      await p.getByPlaceholder(/search by full order id/i).waitFor({ timeout: 20000 });
      return;
    } catch (error) {
      if (attempt === 2) {
        const body = await p.locator("body").innerText().catch(() => "(no text)");
        throw new Error(
          `the admin orders page never rendered its search box (url ${p.url()}): ${body.replace(/\s+/g, " ").slice(0, 300)}`,
          { cause: error },
        );
      }
      // Admin sign-in is rate limited per address and route, and the other admin
      // flows spend part of that budget. A minute of waiting lets the window roll
      // over instead of failing on a limiter that clears itself.
      await p.waitForTimeout(65000);
    }
  }
};

const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

// ---------- test data ----------
const seller = { name: "Click Seller", email: `click-seller-${run}@bingo.test`, phone_number: "201098765433", country: "EG", password: PASSWORD };
const customer = { name: "Click User", email: `click-user-${run}@bingo.test`, password: PASSWORD };
const data = {};

async function seed() {
  if (!(await prisma.site_config.findFirst())) {
    await prisma.site_config.create({ data: { categories: ["home"], subCategories: { home: ["kitchen"] } } });
  }
  const r = await api("/api/seller-registration", seller);
  if (r.status !== 200) throw new Error(`seller registration ${r.status} ${r.text.slice(0, 150)}`);
  const otp = await otpFromMail(seller.email);
  const v = await api("/api/verify-seller", { ...seller, otp });
  if (![200, 201].includes(v.status)) throw new Error(`verify-seller ${v.status} ${v.text.slice(0, 150)}`);
  data.seller = await prisma.sellers.findUnique({ where: { email: seller.email } });
  data.shop = await prisma.shops.create({ data: { name: `Click Shop ${run}`, slug: `click-shop-${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: data.seller.id } });
  await prisma.sellers.update({ where: { id: data.seller.id }, data: { isVerified: true, verificationStatus: "Approved" } });
  data.product = await prisma.products.create({
    data: {
      title: `Click Mug ${run}`, slug: `click-mug-${run}`, category: "home", subCategory: "kitchen",
      short_description: "A plain mug", detailed_description: "A plain mug for tests", stock: 5, regular_price: 100, sale_price: 80,
      custom_properties: {}, tags: ["mug"], colors: [], sizes: [], discount_codes: [], shopId: data.shop.id,
    },
  });
  data.customer = await prisma.users.create({
    data: { name: customer.name, email: customer.email, phone: "201012345679", password: await bcrypt.hash(PASSWORD, 10), role: "user" },
  });
  await prisma.address.create({ data: { userId: data.customer.id, label: "Home", name: "Click User", phone: "201012345679", street: "1 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  data.admin = { email: `click-admin-${run}@bingo.test`, password: PASSWORD };
  await prisma.users.create({ data: { name: "Click Admin", email: data.admin.email, phone: "201000000021", password: await bcrypt.hash(PASSWORD, 10), role: "admin" } });
  // A checkout cannot be placed until a zone covering the fixture address carries a price, and this
  // environment starts with none. Seeded here, before any flow, through the product's own route - the
  // same seed #3267 gave the e2e flows, which the browser harness never had.
  const zones = await seedZones({ gateway: GATEWAY, email: data.admin.email, password: data.admin.password, ip: freshIp() });
  // Same reason as ui.mjs: the seed enrolled the admin, so the browser's sign-in meets the code step
  // and the key has to come from the enrolment that already happened.
  if (zones.secret) data.admin.secret = zones.secret;
  data.freshUser = { email: `click-fresh-${run}@bingo.test`, password: PASSWORD };
  await prisma.users.create({ data: { name: "Fresh User", email: data.freshUser.email, phone: "201000000022", password: await bcrypt.hash(PASSWORD, 10), role: "user" } });
  // An order for the order-page flows to open. It carries a real item row and a
  // total that matches it, because a bare order row is a shape the product never
  // writes (orders are created with their items in one write) and any read of
  // "this buyer's cash on delivery order" would otherwise find a fixture that
  // looks like an order holding nothing.
  data.order = await prisma.orders.create({
    data: {
      shopId: data.shop.id,
      userId: data.customer.id,
      products: [data.product.id],
      total: 80,
      status: "Pending",
      paymentMethod: "Cash on Delivery",
      deliveryStatus: "Ordered",
      items: { create: [{ productId: data.product.id, quantity: 1, price: 80 }] },
    },
  });
  data.product2 = await prisma.products.create({
    data: {
      title: `Click Vase ${run}`, slug: `click-vase-${run}`, category: "home", subCategory: "kitchen",
      short_description: "A plain vase", detailed_description: "A plain vase for tests", stock: 2, regular_price: 50, sale_price: 40,
      custom_properties: {}, tags: ["vase"], colors: [], sizes: [], discount_codes: [], shopId: data.shop.id,
    },
  });
}

// a 1x1 png, the form converts it to webp in the browser
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

// The seller product form, filled the same way in both flows that drive it: one
// that creates a product and one that proves a failed create is not retried.
const fillProductForm = async (p, slugValue, title) => {
  await p.getByPlaceholder("Enter product title").fill(title);
  await p.getByPlaceholder("Enter a short product description").fill("A mug made from the form");
  await p.getByPlaceholder("e.g. Modern, Organic").fill("mug,form");
  await p.getByPlaceholder("1 Year / No Warranty").fill("1 Year");
  await p.getByPlaceholder("product-title-slug").fill(slugValue);
  const catSelect = p.locator("select").filter({ has: p.locator("option", { hasText: "Select Category" }) });
  await catSelect.waitFor({ timeout: 20000 });
  await catSelect.selectOption({ index: 1 });
  await p.locator("select").filter({ has: p.locator("option", { hasText: "Select Subcategory" }) }).selectOption({ index: 1 });
  const editor = p.locator('[contenteditable="true"]').first();
  await editor.click();
  await p.keyboard.insertText(`<b>x</b> ${words(110)}`);
  await p.getByPlaceholder("e.g., 20").fill("100");
  await p.getByPlaceholder("e.g., 15").fill("80");
  await p.getByPlaceholder("e.g., 100").fill("7");
  await p.locator("#image-upload-0").setInputFiles({ name: "mug.png", mimeType: "image/png", buffer: PNG });
  await p.waitForTimeout(2500);
};

async function main() {
  await seed();
  const browser = await chromium.launch();
  await warmUp(browser, [`${USER_UI}/login`, `${USER_UI}/product/${data.product.slug}`, `${USER_UI}/product/${data.product2.slug}`, `${USER_UI}/cart`, `${ADMIN_UI}/`, `${USER_UI}/cart`, `${USER_UI}/checkout`, `${SELLER_UI}/login`, `${SELLER_UI}/dashboard`, `${SELLER_UI}/dashboard/create-product`]);

  await flow("customer: login, add to cart, order with cash on delivery", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);

    let inCart = false;
    for (let i = 0; i < 3 && !inCart; i++) {
      await open(p, `${USER_UI}/product/${data.product.slug}`);
      await p.getByText(/add to cart/i).first().click();
      await p.waitForTimeout(2000);
      await open(p, `${USER_UI}/cart`);
      inCart = await p.getByText(/\b1 items? in your cart/i).first().isVisible().catch(() => false);
    }
    expect(inCart, "the cart is still empty after clicking add to cart");
    await p.getByRole("button", { name: /proceed to checkout/i }).click({ timeout: 15000 });
    await p.waitForURL(/checkout/, { timeout: 30000 });

    await p.getByText(/cash on delivery/i).first().waitFor({ timeout: 15000 });
    // This run has no publishable key, so the card form cannot mount and the page
    // has to say so. The COD heading above satisfies its own wait whether or not
    // that sentence is there, so without this line the flow would stay green on a
    // checkout that quietly lost the card state it is meant to show.
    await p.getByText(/card payment is not available/i).first().waitFor({ timeout: 15000 });
    await p.getByRole("button", { name: /cash on delivery/i }).first().click({ timeout: 15000 });

    // Pin the read to THIS checkout. The seed also creates a Pending cash on
    // delivery order for the same buyer, for the order-page flows below, and an
    // unpinned read found that one first: the flow then reported the cart's
    // order as holding nothing, which is what it did on every run until the
    // session was named here.
    const sessionId = new URL(p.url()).searchParams.get("sessionId");
    expect(sessionId, `the checkout url carries no session id: ${p.url()}`);
    let order = null;
    for (let i = 0; i < 20 && !order; i++) {
      // the order exists as pending_payment once checkout opens, wait for the one the click creates
      order = await prisma.orders.findFirst({
        where: { userId: data.customer.id, sessionId, paymentMethod: { not: null } },
        orderBy: { createdAt: "desc" },
      });
      if (!order) await sleep(1000);
    }
    expect(order, `no order for session ${sessionId} after clicking pay cash on delivery, page is ${p.url()}`);
    expect(/cash on delivery|cod/i.test(order.paymentMethod ?? ""), `payment method is ${order.paymentMethod}`);
    expect(order.status === "Pending", `order status is ${order.status}`);
    const item = await prisma.order_items.findFirst({ where: { orderId: order.id } });
    expect(item && item.productId === data.product.id, "the order does not hold the product from the cart");
    const after = await prisma.products.findUnique({ where: { id: data.product.id } });
    expect(after.stock === 4, `stock is ${after.stock}, expected 4`);
  });

  // The page's own overflow has to survive an overlay, and the page has to come back unlocked when
  // that overlay closes. Four components used to write `document.body.style.overflow` themselves and
  // three cleared it to "unset" - a value nobody had set - so a page that had its own overflow lost
  // it on the first overlay that closed. The two overlays are not open at the same time through
  // clicks here: the sheet's scrim is above the cart's floating button and the cart's scrim is above
  // the sheet's trigger, so this measures each of them handing the page back, and the case for two
  // at once lives where both can be mounted, in tests/unit/body-scroll-lock.spec.tsx.
  await flow("customer: the cart and the filters sheet each hand the page back unlocked", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);

    let inCart = false;
    for (let i = 0; i < 3 && !inCart; i++) {
      await open(p, `${USER_UI}/product/${data.product.slug}`);
      await p.getByText(/add to cart/i).first().click();
      await p.waitForTimeout(2000);
      await open(p, `${USER_UI}/cart`);
      inCart = await p.getByText(/\b1 items? in your cart/i).first().isVisible().catch(() => false);
    }
    expect(inCart, "the cart is still empty, so the floating cart button the flow opens is not rendered");

    await open(p, `${USER_UI}/search`);
    await p.getByTestId("page-filters-button").waitFor({ timeout: 30000 });
    const overflow = () => p.evaluate(() => document.body.style.overflow);
    // What the page had before any overlay. The search page sets nothing, so this is "" - read
    // rather than assumed, because a page that locks on load would make every check below pass.
    const before = await overflow();
    expect(before !== "hidden", `the search page is locked before any overlay opens: body overflow is "${before}"`);

    await p.getByTestId("page-filters-button").click({ timeout: 15000 });
    await p.getByLabel("Close filters").waitFor({ timeout: 15000 });
    const sheetLocked = await overflow();
    expect(sheetLocked === "hidden", `the filters sheet did not lock the page: body overflow is "${sheetLocked}"`);

    await p.getByLabel("Close filters").click({ timeout: 15000 });
    await p.getByLabel("Close filters").waitFor({ state: "detached", timeout: 15000 });
    const afterSheet = await overflow();
    expect(afterSheet === before, `after the sheet closed the page has "${afterSheet}" instead of "${before}"`);

    await p.getByLabel("Open shopping cart").click({ timeout: 15000 });
    const cartLocked = await overflow();
    expect(cartLocked === "hidden", `the cart did not lock the page: body overflow is "${cartLocked}"`);

    // The panel is 28rem wide on the right of a 1280 viewport, so this lands on the cart's scrim.
    await p.mouse.click(40, 400);
    await p.waitForFunction((v) => document.body.style.overflow === v, before, { timeout: 15000 }).catch(() => {});
    const afterCart = await overflow();
    expect(afterCart === before, `after the cart closed the page has "${afterCart}" instead of "${before}"`);
  });

  // The chat socket a build opens has to arrive at the gateway, because that is
  // the only address DEPLOY.md publishes and the gateway is what turns the
  // upgrade into a connection to the chatting service. Both UIs used to be built
  // with that service's own port, so this browser proved a shape the deployment
  // cannot produce: the socket worked only where nothing else did. Two things are
  // measured here - the app's own socket points at the gateway, and a handshake
  // through the gateway opens and stays open, which a refused upgrade never does
  // and a rejected session loses within a moment (the service closes 4001).
  await flow("customer: the chat socket opens through the gateway and stays open", browser, async (p) => {
    const appSocket = p.waitForEvent("websocket", {
      predicate: (ws) => {
        const url = new URL(ws.url());
        return /^\/chatting\/?$/.test(url.pathname) && url.port === new URL(GATEWAY).port;
      },
      timeout: 60000,
    }).catch(() => null);
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);
    const opened = await appSocket;
    expect(opened, `the app opened no chat socket at ${CHAT_SOCKET} after login`);

    // The event above fires when the browser sends the request, not when the
    // socket opens, so on its own it would pass for an app socket that was
    // requested and then died - which is the defect this cut exists for. So the
    // app's own socket is watched: a refused upgrade never opens and a rejected
    // session is closed 4001 within a moment, so "still not closed after five
    // seconds" is the state a working socket is in. `close` on a Playwright
    // WebSocket arrived in 1.48 and the run pins 1.49.1.
    let appSocketClosed = null;
    opened.on("close", () => { appSocketClosed = "closed"; });
    await p.waitForTimeout(5000);
    expect(!appSocketClosed, `the app's chat socket closed within 5s of opening: ${opened.url()}`);

    const outcome = await p.evaluate((url) => new Promise((resolve) => {
      const ws = new WebSocket(url);
      const events = [];
      ws.onopen = () => events.push("open");
      ws.onerror = () => events.push("error");
      ws.onclose = (e) => { events.push(`close:${e.code}`); resolve(events.join(",")); };
      setTimeout(() => resolve(events.join(",") || "no event"), 6000);
    }), CHAT_SOCKET);
    expect(outcome === "open", `the chat socket through the gateway reported ${outcome}`);
  });

  await flow("seller: login and create a product with the form", browser, async (p) => {
    await p.route("**/product/api/upload-product-image", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ fileId: `fake-${run}`, file_url: `https://ik.imagekit.io/dummy/click-${run}.webp` }) }),
    );
    await login(p, `${SELLER_UI}/login`, "Enter your email", "Enter your password", seller.email, seller.password);

    await open(p, `${SELLER_UI}/dashboard/create-product`);
    const slugValue = `form-mug-${run}`;
    await fillProductForm(p, slugValue, `Form Mug ${run}`);
    await p.getByRole("button", { name: /create product/i }).click();
    await p.waitForURL(/all-products/, { timeout: 30000 });

    const row = await prisma.products.findFirst({ where: { slug: slugValue } });
    expect(row, "no product row after clicking Create Product");
    expect(row.shopId === data.shop.id, "the product belongs to another shop");
    expect(row.title === `Form Mug ${run}`, `title is ${row.title}`);
    expect(row.stock === 7, `stock is ${row.stock}`);
  });

  await flow("customer: double-clicking pay creates one order", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);
    let inCart = false;
    for (let i = 0; i < 3 && !inCart; i++) {
      await open(p, `${USER_UI}/product/${data.product2.slug}`);
      await p.getByText(/add to cart/i).first().click();
      await p.waitForTimeout(2000);
      await open(p, `${USER_UI}/cart`);
      inCart = await p.getByText(/[1-9]\d* items? in your cart/i).first().isVisible().catch(() => false);
    }
    expect(inCart, "the cart is still empty after clicking add to cart");
    await p.getByRole("button", { name: /proceed to checkout/i }).click({ timeout: 15000 });
    await p.waitForURL(/checkout/, { timeout: 30000 });
    const payBtn = p.getByRole("button", { name: /cash on delivery/i }).first();
    await payBtn.waitFor({ timeout: 15000 });
    await payBtn.click({ clickCount: 2, timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(5000);
    const orders = await prisma.orders.count({ where: { userId: data.customer.id, paymentMethod: { not: null }, items: { some: { productId: data.product2.id } } } });
    expect(orders === 1, `double click created ${orders} orders`);
    const after = await prisma.products.findUnique({ where: { id: data.product2.id } });
    expect(after.stock === 1, `stock is ${after.stock}, expected 1`);
  });

  await flow("customer: refresh mid-checkout keeps the order payable", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);
    let inCart = false;
    for (let i = 0; i < 3 && !inCart; i++) {
      await open(p, `${USER_UI}/product/${data.product.slug}`);
      await p.getByText(/add to cart/i).first().click();
      await p.waitForTimeout(2000);
      await open(p, `${USER_UI}/cart`);
      inCart = await p.getByText(/[1-9]\d* items? in your cart/i).first().isVisible().catch(() => false);
    }
    expect(inCart, "the cart is still empty after clicking add to cart");
    await p.getByRole("button", { name: /proceed to checkout/i }).click({ timeout: 15000 });
    await p.waitForURL(/checkout/, { timeout: 30000 });
    await p.reload({ waitUntil: "domcontentloaded" });
    await p.waitForTimeout(2000);
    const payBtn = p.getByRole("button", { name: /cash on delivery/i }).first();
    await payBtn.waitFor({ timeout: 15000 });
    // Watch the confirm call as well as the click. A refusal and a request that
    // never left the page both end with no order, and the session id alone
    // cannot tell them apart; the status and the body can.
    const codResponse = p
      .waitForResponse((r) => /confirm-cod-order/.test(r.url()), { timeout: 20000 })
      .catch(() => null);
    await payBtn.click({ timeout: 15000 });
    const cod = await codResponse;
    let codWhy = "the confirm-cod-order request never left the page";
    if (cod) {
      const text = await cod.text().catch(() => "(no body)");
      codWhy = `confirm-cod-order answered ${cod.status()}: ${String(text).replace(/\s+/g, " ").slice(0, 300)}`;
    }
    // Named by its session, like the flow above: the seeded fixture order also
    // holds this product, and a time window is a guess where the session id is
    // the fact.
    const sessionId = new URL(p.url()).searchParams.get("sessionId");
    expect(sessionId, `the checkout url carries no session id: ${p.url()}`);
    let order = null;
    for (let i = 0; i < 20 && !order; i++) {
      order = await prisma.orders.findFirst({ where: { userId: data.customer.id, sessionId, paymentMethod: { not: null } }, orderBy: { createdAt: "desc" } });
      if (!order) await sleep(1000);
    }
    expect(order, `no order for session ${sessionId} after paying from a refreshed checkout (${codWhy})`);
  });

  await flow("customer: a fresh account sees an empty cart, not an error", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", data.freshUser.email, data.freshUser.password);
    await open(p, `${USER_UI}/cart`);
    const empty = await p.getByText(/0 items? in your cart/i).first().isVisible().catch(() => false);
    expect(empty, `empty cart not shown, page is ${p.url()}`);
  });

  // A fetch that fails is not the same as a thing that does not exist. Each of
  // these three used to land on one "Order not found" line: a signed-out buyer,
  // a buyer opening someone else's order, and a server error.
  await flow("order page: a signed-out link asks for sign in, not 'not found'", browser, async (p) => {
    await open(p, `${USER_UI}/order/${data.order.id}`);
    // On a timeout, say what the buyer actually sees. Which panel renders for a
    // signed-out buyer is a claim about the interceptor as much as the page, and
    // a bare "timeout waiting for sign in" cannot tell the two apart.
    try {
      await p.getByText(/sign in to see this order/i).first().waitFor({ timeout: 30000 });
    } catch (error) {
      const shown = await p.locator("body").innerText().catch(() => "(no text)");
      throw new Error(`a signed-out buyer saw: ${shown.replace(/\s+/g, " ").slice(0, 300)}`, {
        cause: error,
      });
    }
    expect(!(await p.getByText(/order not found/i).first().isVisible().catch(() => false)), "a signed-out buyer was told the order does not exist");
    await p.getByRole("link", { name: /sign in/i }).first().click();
    await p.waitForURL((u) => /\/login/.test(u.pathname), { timeout: 30000 });
  });

  await flow("order page: another buyer's order is refused, not reported missing", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", data.freshUser.email, data.freshUser.password);
    await open(p, `${USER_UI}/order/${data.order.id}`);
    await p.getByText(/not on your account/i).first().waitFor({ timeout: 30000 });
    expect(!(await p.getByText(/order not found/i).first().isVisible().catch(() => false)), "another buyer's order was reported as missing");
  });

  await flow("order page: a failed fetch offers a retry, and the retry loads the order", browser, async (p) => {
    await login(p, `${USER_UI}/login`, "zeyus@example.com", "Your Password", customer.email, customer.password);
    await open(p, `${USER_UI}/order/${data.order.id}`);
    await p.getByText(/order #/i).first().waitFor({ timeout: 30000 });
    await p.route("**/order/api/get-order-details/*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) }),
    );
    await p.reload({ waitUntil: "domcontentloaded" });
    const retry = p.getByRole("button", { name: /try again/i }).first();
    await retry.waitFor({ timeout: 30000 });
    expect(!(await p.getByText(/order not found/i).first().isVisible().catch(() => false)), "a server error said the order does not exist");
    // Two phases, both deterministic. In dev React runs the page's effect twice,
    // so a second fetch is already in flight when the stub comes off; if it lands
    // first the button unmounts and a click on it times out for 30s while the
    // order is on screen. That is the flake this flow used to have.
    let retryRequests = 0;
    const countRetry = (request) => {
      if (/order\/api\/get-order-details\//.test(request.url())) retryRequests += 1;
    };
    p.on("request", countRetry);

    // Phase one, with the stub still failing: the button must send a request and
    // the panel must stay, so a dead button fails here instead of passing later.
    const answered = p.waitForResponse((r) => /order\/api\/get-order-details\//.test(r.url()), {
      timeout: 20000,
    });
    await retry.click();
    const firstAnswer = await answered;
    expect(retryRequests >= 1, "the retry button sent no request at all");
    expect(firstAnswer.status() === 500, `the retry answered ${firstAnswer.status()} while the stub was up`);
    expect(
      await retry.isVisible().catch(() => false),
      "the retry button vanished while its request was still failing",
    );

    // Phase two: the stub comes off and the order has to arrive. The click is
    // repeated only if the button is still there, because the page may already
    // have recovered from its own second fetch.
    await p.unroute("**/order/api/get-order-details/*");
    p.off("request", countRetry);
    if (await retry.isVisible().catch(() => false)) await retry.click().catch(() => {});
    await p.getByText(/order #/i).first().waitFor({ timeout: 30000 });
  });

  // An unpublished product comes back as a 404 from the product service. The
  // page used to throw that into the error boundary, which says the page broke.
  await flow("product page: an unpublished product says it is gone, not 'something went wrong'", browser, async (p) => {
    await prisma.products.update({ where: { id: data.product2.id }, data: { status: "Draft" } });
    try {
      await open(p, `${USER_UI}/product/${data.product2.slug}`);
      await p.getByText(/no longer available/i).first().waitFor({ timeout: 30000 });
      expect(!(await p.getByText(/something went wrong|application error/i).first().isVisible().catch(() => false)), "a removed product showed the error page");
    } finally {
      await prisma.products.update({ where: { id: data.product2.id }, data: { status: "Active" } });
    }
  });

  await flow("admin: login opens the dashboard", browser, async (p) => {
    await open(p, `${ADMIN_UI}/`);
    await p.getByPlaceholder("Support@bingo.com").fill(data.admin.email);
    await p.getByPlaceholder("***********").fill(data.admin.password);
    await p.locator('button[type="submit"]').first().click();
    // The password is the first of two steps; the code (or the enrolment) is the second.
    await completeAdminFactor(p);
    // First hit compiles the admin dashboard on demand; under CI load that
    // alone used to eat the whole 30s URL wait and flake the run. Give the
    // redirect more room, then anchor on the rendered sidebar nav instead of
    // the URL alone, so a slow compile fails only when the page truly never
    // comes up.
    await p.waitForURL(/dashboard/, { timeout: 90000 });
    await p.locator("nav").first().waitFor({ state: "visible", timeout: 60000 });
    await p.waitForLoadState("networkidle", { timeout: 60000 }).catch(() => {});
    const broken = await p.getByText(/something went wrong|application error/i).first().isVisible().catch(() => false);
    expect(!broken, "the dashboard shows an error page");
  });

  // The two consoles are where refunds, cancels and resends are clicked, and
  // their request managers retried a failed POST until #439. These flows drive
  // the real consoles: a failed read must still be retried, a failed write must
  // never be, and no toast may promise a retry that does not happen.
  // One sign-in covers both halves. The admin sign-in is rate limited per address
  // and route, and a sign-in per flow is what pushed the third one into the
  // limiter, so the two assertions share a session rather than each buying one.
  await flow("admin: a failed read retries, and a failed write does not", browser, async (p) => {
    await loginAdmin(p);

    let reads = 0;
    await p.route("**/order/api/get-admin-orders*", async (route) => {
      reads += 1;
      if (reads <= 2) {
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) });
      }
      return route.continue();
    });
    await open(p, `${ADMIN_UI}/dashboard/orders`);
    // Either retry layer satisfies the count: the console's request manager, or
    // React Query, which retries a failed query on its own. That is why this
    // asserts the count and then the visible result rather than claiming one
    // layer: what the admin must end up seeing is the data, not an empty table.
    for (let i = 0; i < 25 && reads < 3; i++) await p.waitForTimeout(1000);
    expect(reads >= 3, `the read was attempted ${reads} time(s); a 5xx on a read is retried`);
    await p.unroute("**/order/api/get-admin-orders*");
    // The third attempt went through to the real service. The seeded order's
    // shop name is what proves the page recovered instead of settling empty.
    await p.getByText(`Click Shop ${run}`).first().waitFor({ timeout: 30000 });
    const tableText = await p.locator("body").innerText();
    expect(!/no orders found/i.test(tableText), "the admin table stayed empty after the read succeeded on retry");

    let writes = 0;
    await p.route("**/order/api/admin-resend-confirmation/*", async (route) => {
      writes += 1;
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) });
    });
    await open(p, `${ADMIN_UI}/dashboard/orders`);
    // The table is one page of ten, newest first, and the other flows create
    // orders, so the seeded row is not reliably on page one. The search is the
    // server's own (full order id, shop or buyer), so searching for this order's
    // id puts its row on screen regardless of how many orders exist by now.
    await p.getByPlaceholder(/search by full order id/i).fill(data.order.id);
    const resend = p.getByRole("button", { name: /resend confirmation/i }).first();
    await resend.waitFor({ timeout: 30000 });
    await resend.click();
    // Ten seconds, because the old backoff was 1s, 2s, 4s: the third retry lands
    // between 7.0s and 7.7s, so a shorter window would leave under a second of
    // margin. A retry here would show up as a second POST.
    let promised = false;
    for (let i = 0; i < 10; i++) {
      await p.waitForTimeout(1000);
      const body = await p.locator("body").innerText().catch(() => "");
      // Matches the exact word the old toast used. A differently worded promise
      // ("will try again", "attempting again") would not be caught here.
      if (/retrying/i.test(body)) promised = true;
    }
    expect(writes === 1, `the write was attempted ${writes} time(s); a failed write must never be retried`);
    expect(!promised, "the console promised a retry it does not do for a write");
    await p.unroute("**/order/api/admin-resend-confirmation/*");
  });

  await flow("seller: a failed write is not retried", browser, async (p) => {
    await p.route("**/product/api/upload-product-image", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ fileId: `fake-${run}`, file_url: `https://ik.imagekit.io/dummy/click-${run}.webp` }) }),
    );
    let writes = 0;
    await p.route("**/product/api/create-product", async (route) => {
      writes += 1;
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) });
    });
    await login(p, `${SELLER_UI}/login`, "Enter your email", "Enter your password", seller.email, seller.password);
    await open(p, `${SELLER_UI}/dashboard/create-product`);
    await fillProductForm(p, `no-retry-mug-${run}`, `No Retry Mug ${run}`);
    await p.getByRole("button", { name: /create product/i }).click();
    // Same ten-second window as the admin write flow: the old backoff's third
    // retry lands between 7.0s and 7.7s, so a shorter window leaves no margin.
    for (let i = 0; i < 10; i++) await p.waitForTimeout(1000);
    expect(writes === 1, `the create was attempted ${writes} time(s); a failed write must never be retried`);
    await p.unroute("**/product/api/create-product");
  });

  // Signed out, and a blocked/demoted account (403), must still land on login: the
  // retry state is only for failures a retry could fix.
  await flow("signed out: seller dashboard lands on login, admin dashboard lands on the admin login", browser, async (p) => {
    await p.goto(`${SELLER_UI}/dashboard`, { waitUntil: "domcontentloaded", timeout: 90000 });
    await p.waitForURL((u) => /\/login/.test(u.pathname), { timeout: 60000 });
    await p.goto(`${ADMIN_UI}/dashboard`, { waitUntil: "domcontentloaded", timeout: 90000 });
    await p.waitForURL((u) => u.pathname === "/", { timeout: 60000 });
    expect(!(await p.getByRole("button", { name: /try again/i }).first().isVisible().catch(() => false)), "a signed-out admin got a retry button");
  });

  await flow("a 403 on the session check (blocked seller, demoted admin) goes to login, not a retry", browser, async (p) => {
    const forbidden = (route) => route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ message: "forbidden" }) });
    await p.route("**/api/logged-in-seller*", forbidden);
    await p.goto(`${SELLER_UI}/dashboard`, { waitUntil: "domcontentloaded", timeout: 90000 });
    await p.waitForURL((u) => /\/login/.test(u.pathname), { timeout: 60000 });
    await p.unroute("**/api/logged-in-seller*");
    await p.route("**/api/logged-in-admin*", forbidden);
    await p.goto(`${ADMIN_UI}/dashboard`, { waitUntil: "domcontentloaded", timeout: 90000 });
    await p.waitForURL((u) => u.pathname === "/", { timeout: 60000 });
  });

  await flow("seller: a failing session check shows a retry, not the login page", browser, async (p) => {
    await login(p, `${SELLER_UI}/login`, "Enter your email", "Enter your password", seller.email, seller.password);
    await open(p, `${SELLER_UI}/dashboard`);
    await p.route("**/api/logged-in-seller*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) }),
    );
    await p.reload({ waitUntil: "domcontentloaded" });
    const retry = p.getByRole("button", { name: /try again/i }).first();
    await retry.waitFor({ timeout: 30000 });
    expect(!/\/login/.test(new URL(p.url()).pathname), `a 500 sent the seller to ${p.url()}`);
    await p.unroute("**/api/logged-in-seller*");
    await retry.click();
    await p.waitForFunction(() => !document.querySelector('[role="alert"]'), null, { timeout: 30000 });
    expect(!/\/login/.test(new URL(p.url()).pathname), `retry ended on ${p.url()}`);
  });

  await flow("admin: a failing session check shows a retry, a failing chat list shows an error", browser, async (p) => {
    await open(p, `${ADMIN_UI}/`);
    await p.getByPlaceholder("Support@bingo.com").fill(data.admin.email);
    await p.getByPlaceholder("***********").fill(data.admin.password);
    await p.locator('button[type="submit"]').first().click();
    await completeAdminFactor(p);
    await p.waitForURL(/dashboard/, { timeout: 90000 });
    await p.locator("nav").first().waitFor({ state: "visible", timeout: 60000 });
    await p.route("**/admin/api/chats?*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) }),
    );
    await open(p, `${ADMIN_UI}/dashboard/chats`);
    await p.getByText(/could not load chats/i).first().waitFor({ timeout: 30000 });
    expect(!(await p.getByText(/no chats found/i).first().isVisible().catch(() => false)), "a failed chat list says there are no chats");
    await p.unroute("**/admin/api/chats?*");
    await p.route("**/api/logged-in-admin*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "boom" }) }),
    );
    await p.reload({ waitUntil: "domcontentloaded" });
    await p.getByRole("button", { name: /try again/i }).first().waitFor({ timeout: 30000 });
    expect(/dashboard/.test(p.url()), `a 500 on the session check sent the admin to ${p.url()}`);
  });

  // The second socket that cannot reach its service directly. The admin console
  // builds its log socket from NEXT_PUBLIC_SOCKET_URI, and that used to be
  // logger-service on 6008 - a port DEPLOY.md says must not be published, so on
  // a real deployment the log viewer had no stream at all. Same two measurements
  // as the chat flow: the console's own socket goes to the gateway, and a
  // handshake through the gateway opens and stays open.
  await flow("admin: the log socket opens through the gateway and stays open", browser, async (p) => {
    // The sign-in comes first, and the waiter is created after it, on purpose. `loginAdmin` retries
    // a rate-limited sign-in after a 65-second wait, and this is the last admin flow, so it spends
    // whatever is left of the per-address budget the flows before it used. Created before the
    // sign-in, the 90-second window measured that wait plus two page loads, and on a limited run it
    // expired before this page was opened at all - which is why the sockets the failure block now
    // prints arrived just after it. The window measures the page and its socket, and nothing else.
    await loginAdmin(p);
    const appSocket = p.waitForEvent("websocket", {
      predicate: (ws) => {
        const url = new URL(ws.url());
        return /^\/logs\/?$/.test(url.pathname) && url.port === new URL(GATEWAY).port;
      },
      timeout: 90000,
    }).catch(() => null);
    await open(p, `${ADMIN_UI}/dashboard/loggers`);
    const opened = await appSocket;
    // What this establishes is what the flow saw, not what the gateway did: the two have disagreed
    // twice, with this sentence saying no socket opened beside a console line naming one at this
    // exact URL. The block below the failure carries every socket the flow saw and the console tail,
    // so the next occurrence says which of the two readings it is.
    expect(opened, `the flow saw no websocket event for ${LOG_SOCKET} within 90s - that is what the flow observed, not a claim about the gateway`);

    // As with the chat socket: the event fires when the request is sent, so the
    // console's own socket is watched for five seconds. logger-service
    // authenticates the upgrade before it accepts it, so a refusal arrives as a
    // close, not as a socket that was never opened.
    let appSocketClosed = null;
    opened.on("close", () => { appSocketClosed = "closed"; });
    await p.waitForTimeout(5000);
    expect(!appSocketClosed, `the admin log socket closed within 5s of opening: ${opened.url()}`);

    const outcome = await p.evaluate((url) => new Promise((resolve) => {
      const ws = new WebSocket(url);
      const events = [];
      ws.onopen = () => events.push("open");
      ws.onerror = () => events.push("error");
      ws.onclose = (e) => { events.push(`close:${e.code}`); resolve(events.join(",")); };
      setTimeout(() => resolve(events.join(",") || "no event"), 6000);
    }), LOG_SOCKET);
    expect(outcome === "open", `the admin log socket through the gateway reported ${outcome}`);
  }, async (p) => {
    // On failure only. One handshake through the gateway to the URL the page builds, so the report
    // carries what the gateway answered rather than only what the flow saw. It answers "does the
    // gateway serve this path now" - refused upgrade or capture miss - and it does not answer
    // whether this is the same socket the page built, which is a different question.
    const answer = await p.evaluate((url) => new Promise((resolve) => {
      const ws = new WebSocket(url);
      const events = [];
      ws.onopen = () => { events.push("open"); resolve("open"); };
      ws.onerror = () => events.push("error");
      ws.onclose = (e) => { events.push(`close:${e.code}`); resolve(events.join(",")); };
      setTimeout(() => resolve(events.join(",") || "no event"), 6000);
    }), LOG_SOCKET);
    return `handshake to ${LOG_SOCKET} at failure time: ${answer}`;
  });

  await browser.close();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.ok);
  const md = ["| Browser click flow | Result |", "| --- | --- |", ...results.map((r) => `| ${r.name} | ${r.ok ? "pass" : "FAIL: " + String(r.why).replace(/\|/g, "/")} |`)].join("\n") + "\n";
  fs.writeFileSync(`${OUT}/click-results.md`, md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log("\n" + md);
  console.log(geoSummary());
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
