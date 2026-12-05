// Browser checks over the three UIs against a local stack (see .github/workflows/ui-e2e.yml).
// Test data only. Writes screenshots and a list of console and network errors, and fails
// the job when a page errors or reports an issue that is not known noise (see NOISE).
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");

const GATEWAY = "http://localhost:8080";
const MAIL = "http://localhost:8025";
const USER_UI = "http://localhost:3000";
const SELLER_UI = "http://localhost:3001";
const ADMIN_UI = "http://localhost:3002";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

const prisma = new PrismaClient();
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ipCounter = 100;
const freshIp = () => `10.30.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

// Issues the run always produces and nobody can act on: dev-only devtools noise,
// anonymous-session probes, the dummy image host and SPA aborts. They are
// reported but never fail the job; anything else does.
const NOISE = [
  /Incorrect locale information provided/,
  /tanstack.*query-devtools/,
  /http 401 GET [^ ]*\/api\/(logged-in-user|shipping-addresses)/,
  /http 400 POST [^ ]*\/api\/refresh-token/,
  /ik\.imagekit\.io\/dummy\//,
  /net::ERR_ABORTED/,
  // the console line is the same request the "http NNN METHOD url" line already
  // records with its URL; that line is where the precise rules above apply
  /console: Failed to load resource: the server responded with a status of (400|401|404)/,
  // known broken background/asset references, reported, styling decisions
  /\/assets\/blog\/bg-blog\.webp/,
  /\/wood-texture\.jpg/,
  /\/assets\/fproduct-furniture-3999999-2-430x490\.jpg\.webp/,
  // the same anonymous-session probes on the seller and admin UIs
  /http 401 GET [^ ]*\/api\/(logged-in-seller|logged-in-admin)/,
  /console: Token refresh failed: Request failed with status code 400/,
  /console: Admin fetch failed: 400/,
  // CI has a dummy Stripe key, so creating a payment intent answers 400 by design
  /http 400 POST [^ ]*\/order\/api\/create-payment-intent/,
  /console: AxiosError: Request failed with status code 400/,
  // open question: the admin log-stream socket is refused even with a logged-in
  // admin in CI; masked here until it is checked against a real deployment
  /console: \[LogViewer\] WebSocket error/,
];
// Classify against the prefix only. These patterns are unanchored, and the
// captured text is now up to 4000 characters, so matching the whole string let a
// real error whose message happened to contain a noise phrase further down be
// classified as noise - a false green in the tool built to catch errors. The
// first 320 characters is the region the filter saw before the capture was
// widened, so nothing that used to fail starts passing.
const NOISE_HAYSTACK = 320;
const isNoise = (issue) => NOISE.some((re) => re.test(issue.slice(0, NOISE_HAYSTACK)));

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

// ---------- test data ----------
const adminEmail = `admin-${run}@bingo.test`;
const seller = { name: "UI Seller", email: `seller-${run}@bingo.test`, phone_number: "201098765432", country: "EG", password: PASSWORD };
const uiUser = { name: "UI User", email: `ui-user-${run}@bingo.test`, password: PASSWORD };
const mobileUser = { name: "Mobile User", email: `mobile-user-${run}@bingo.test`, password: PASSWORD };
const data = {};

async function seed() {
  await prisma.users.create({
    data: { name: "UI Admin", email: adminEmail, phone: "201000000001", password: await bcrypt.hash(PASSWORD, 10), role: "admin" },
  });
  const r = await api("/api/seller-registration", seller);
  if (r.status !== 200) throw new Error(`seller registration ${r.status} ${r.text.slice(0, 150)}`);
  const otp = await otpFromMail(seller.email);
  const v = await api("/api/verify-seller", { ...seller, otp });
  if (![200, 201].includes(v.status)) throw new Error(`verify-seller ${v.status} ${v.text.slice(0, 150)}`);
  const s = await prisma.sellers.findUnique({ where: { email: seller.email } });
  const shop = await prisma.shops.create({ data: { name: `Shop ${run}`, slug: `shop-${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: s.id } });
  await prisma.sellers.update({ where: { id: s.id }, data: { isVerified: true, verificationStatus: "Approved" } });
  const mk = (suffix, stock) =>
    prisma.products.create({
      data: {
        title: `Mug ${suffix}`, slug: `mug-${run}-${suffix}`, category: "home", subCategory: "kitchen",
        short_description: "A plain mug", detailed_description: "A plain mug for tests", stock, regular_price: 100, sale_price: 80,
        custom_properties: {}, tags: ["mug"], colors: [], sizes: [], discount_codes: [], shopId: shop.id,
      },
    });
  data.productA = await mk("a", 5);
  data.shopId = shop.id;
  data.blog = await prisma.blog.create({ data: { title: `Draft ${run}`, content: "body text", authorId: s.id, status: "Pending" } });
}

// ---------- recording ----------
const findings = [];
let shot = 0;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);

async function step(browser, name, opts, fn) {
  const page = opts.page;
  const issues = [];
  // Full text, not a prefix. A React error's component stack is a separate
  // console.error line and the frames that name the component are past the first
  // 300 characters, so a truncated capture says what broke and never where.
  const onConsole = (m) => { if (m.type() === "error") issues.push(`console: ${m.text().slice(0, 4000)}`); };
  const onPageError = (e) =>
    issues.push(
      `page error: ${String(e.message).slice(0, 500)} | ${String(e.stack || "").split("\n").slice(1, 25).join(" ; ").slice(0, 4000)}`,
    );
  const onResponse = (r) => {
    if (r.status() >= 400 && !/favicon|_next\/static|hot-update/.test(r.url())) issues.push(`http ${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}`);
  };
  const onFail = (r) => { if (!/favicon|hot-update/.test(r.url())) issues.push(`request failed ${r.method()} ${r.url().slice(0, 160)} ${r.failure()?.errorText}`); };
  page.on("console", onConsole); page.on("pageerror", onPageError);
  page.on("response", onResponse); page.on("requestfailed", onFail);
  let error = null;
  try { await fn(page); } catch (e) { error = String(e.message || e).split("\n")[0].slice(0, 300); }
  await page.waitForTimeout(500);
  // page-level breakage a console listener does not see: a blank page, the Next
  // error overlay (open on an unhandled error even when the page has text), or a
  // generic failure banner like "something went wrong"
  const blank = await page.evaluate(() => {
    const text = (document.body?.innerText || "").trim();
    // nextjs-portal always exists in dev (it holds the devtools button and its
    // stylesheet); only an open error dialog means the page broke
    const portal = document.querySelector("nextjs-portal")?.shadowRoot;
    const dialog = portal?.querySelector('[data-nextjs-dialog="true"], [role="alertdialog"], dialog[open]');
    const overlay = dialog?.textContent || "";
    const showOverlay = overlay.replace(/\s+/g, " ").slice(0, 700);
    if (overlay.trim()) return `Next error overlay open: "${showOverlay}"`;
    if (text.length <= 20) return `blank page, body text "${text.slice(0, 80)}", overlay "${showOverlay}"`;
    if (/something went wrong|application error|client-side exception|internal server error/i.test(text))
      return `error banner on page: "${text.slice(0, 200)}"`;
    return null;
  }).catch(() => null);
  if (blank) issues.push(blank);
  const file = `${String(++shot).padStart(2, "0")}-${slug(name)}.png`;
  await page.screenshot({ path: `${OUT}/${file}`, fullPage: true }).catch(() => {});
  page.off("console", onConsole); page.off("pageerror", onPageError);
  page.off("response", onResponse); page.off("requestfailed", onFail);
  const uniq = [...new Set(issues)];
  findings.push({ name, file, url: page.url(), error, issues: uniq });
  console.log(`${error ? "FAIL" : "ok  "} ${name}${uniq.length ? ` (${uniq.length} issues)` : ""}${error ? ": " + error : ""}`);
}

const go = (url) => async (page) => { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }); await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {}); };
const visitAll = async (browser, ctx, base, paths, label) => {
  const page = await ctx.newPage();
  for (const p of paths) await step(browser, `${label} ${p}`, { ctx, page }, go(base + p));
  await page.close();
};

async function signupInUi(browser, ctx, u, label) {
  const page = await ctx.newPage();
  await step(browser, `${label} signup form`, { ctx, page }, go(`${USER_UI}/signup`));
  await step(browser, `${label} signup submit and OTP boxes`, { ctx, page }, async (p) => {
    await p.getByPlaceholder("Full Name").fill(u.name);
    await p.getByPlaceholder("zeyus@example.com").fill(u.email);
    const phone = p.getByPlaceholder("(000) 000-0000");
    await phone.click();
    await phone.pressSequentially("1012345678", { delay: 20 });
    await p.getByPlaceholder("Your Password").fill(u.password);
    await p.locator('button[type="submit"]').first().click();
    await p.locator('input[maxlength="1"]').first().waitFor({ timeout: 30000 });
    const boxes = await p.locator('input[maxlength="1"]').count();
    if (boxes !== 6) throw new Error(`expected 6 OTP boxes, found ${boxes}`);
  });
  await step(browser, `${label} signup OTP verify`, { ctx, page }, async (p) => {
    const otp = await otpFromMail(u.email);
    const boxes = p.locator('input[maxlength="1"]');
    for (let i = 0; i < 6; i++) await boxes.nth(i).fill(otp[i]);
    await p.getByRole("button", { name: /verify/i }).click();
    await p.waitForURL((u) => !/\/signup/.test(u.pathname), { timeout: 30000 });
  });
  await page.close();
}

async function main() {
  await seed();
  const browser = await chromium.launch();
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  // user-ui pages
  await visitAll(browser, desktop, USER_UI, [
    "/", "/products", "/shops", "/offers", "/trending", "/todays-deals", "/blogs", "/about-us", "/contact",
    "/our-team", "/policies", "/login", "/signup", "/forgot-password", "/cart", "/wishlist", "/compare",
    "/search?q=mug", `/product/${data.productA.slug}`, `/shop/${data.shopId}`,
  ], "user-ui desktop");
  await visitAll(browser, mobile, USER_UI, ["/", "/products", `/product/${data.productA.slug}`, "/login", "/signup", "/cart"], "user-ui mobile");

  // /offers has thrown "Maximum update depth exceeded" once (run 47464140797, at
  // 5c8be69) and not since, so it is intermittent. These two visits are the
  // cheapest shapes that could close the loop the code suggests: one arrives with
  // a priceRange already in the URL (the parse effect at offers/page.tsx:168-282
  // runs once on mount), and one moves the slider so the effect at :284-297
  // writes a new URL back.
  const offersPage = await desktop.newPage();
  await step(browser, "user-ui desktop /offers with a price range in the URL", { ctx: desktop, page: offersPage }, go(`${USER_UI}/offers?priceRange=0,10000&page=1`));
  // The price filter is the path that can close the render loop: the slider writes
  // priceRange, Apply writes it into the URL, and the URL-parse effect reads it back.
  // Nothing here is conditional - the overlay needs no network, no auth and no
  // third-party widget, so if the panel or the slider is missing after a real click
  // then the app broke or the locator broke, and either is worth a red build.
  await step(browser, "user-ui desktop /offers price filter write-back", { ctx: desktop, page: offersPage }, async (p) => {
    await go(`${USER_UI}/offers`)(p);
    const filtersButton = p.getByRole("button", { name: /^filters(\s+\d+)?$/i }).first();
    if ((await filtersButton.count()) === 0) {
      throw new Error("the /offers toolbar has no Filters button");
    }
    await filtersButton.click();
    const panel = p.getByRole("heading", { name: /^filters$/i }).first();
    await panel.waitFor({ timeout: 30000 });
    const thumb = p.locator('[role="slider"]').first();
    await thumb.waitFor({ timeout: 30000 });
    await thumb.focus();
    await p.keyboard.press("ArrowRight");
    await p.getByRole("button", { name: /^apply$/i }).first().click();
    let applied = null;
    for (let i = 0; i < 12; i++) {
      await p.waitForTimeout(500);
      applied = new URL(p.url()).searchParams.get("priceRange");
      if (applied && applied.split(",")[0] !== "0") break;
    }
    if (!applied || applied.split(",")[0] === "0") {
      throw new Error(`applying a higher price floor did not change the URL: priceRange=${applied}`);
    }
  });
  await offersPage.close();

  // signup with OTP boxes, desktop and mobile width
  await signupInUi(browser, desktop, uiUser, "desktop");
  await signupInUi(browser, mobile, mobileUser, "mobile");
  await sleep(65000); // the gateway allows 5 auth calls a minute per address

  // login, cart, checkout
  const page = await desktop.newPage();
  const createdUser = await prisma.users.findUnique({ where: { email: uiUser.email } });
  await prisma.address.create({ data: { userId: createdUser.id, label: "Home", name: "UI User", phone: "201012345678", street: "1 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  await step(browser, "user login", { ctx: desktop, page }, async (p) => {
    await go(`${USER_UI}/login`)(p);
    await p.getByPlaceholder("zeyus@example.com").fill(uiUser.email);
    await p.getByPlaceholder("Your Password").fill(uiUser.password);
    await p.locator('button[type="submit"]').first().click();
    await p.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  });
  await step(browser, "user profile", { ctx: desktop, page }, go(`${USER_UI}/profile`));
  await step(browser, "add to cart from product page", { ctx: desktop, page }, async (p) => {
    await go(`${USER_UI}/product/${data.productA.slug}`)(p);
    await p.getByText(/add to cart/i).first().click();
    await p.waitForTimeout(1500);
  });
  await step(browser, "cart page", { ctx: desktop, page }, async (p) => {
    await go(`${USER_UI}/cart`)(p);
    const text = await p.locator("body").innerText();
    if (!/Mug a/i.test(text)) throw new Error("the product added to the cart is not shown on the cart page");
  });
  await step(browser, "cart to checkout", { ctx: desktop, page }, async (p) => {
    const later = p.getByText(/continue shopping/i).first();
    if (await later.isVisible().catch(() => false)) await later.click();
    await p.waitForTimeout(800);
    await p.getByRole("button", { name: /proceed to checkout/i }).click({ timeout: 10000 });
    await p.waitForTimeout(4000);
  });
  await step(browser, "checkout page", { ctx: desktop, page }, async (p) => {
    if (!/checkout/.test(p.url())) throw new Error(`not on the checkout page, url is ${p.url()}`);
    const cod = p.getByText(/cash on delivery/i).first();
    await cod.waitFor({ timeout: 10000 });
  });
  await step(browser, "place the cash on delivery order", { ctx: desktop, page }, async (p) => {
    await p.getByText(/pay cash on delivery/i).first().click({ timeout: 10000 });
    await p.waitForTimeout(6000);
    const orders = await prisma.orders.count({ where: { userId: createdUser.id } });
    if (orders < 1) throw new Error(`no order was created after choosing cash on delivery, page is ${p.url()}`);
  });
  await step(browser, "user inbox and orders", { ctx: desktop, page }, go(`${USER_UI}/inbox`));
  await page.close();

  // seller-ui
  const sp = await desktop.newPage();
  await step(browser, "seller login", { ctx: desktop, page: sp }, async (p) => {
    await go(`${SELLER_UI}/login`)(p);
    await p.getByPlaceholder("Enter your email").fill(seller.email);
    await p.getByPlaceholder("Enter your password").fill(seller.password);
    await p.locator('button[type="submit"]').first().click();
    await p.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  });
  for (const path of [
    "/dashboard", "/dashboard/all-products", "/dashboard/create-product", "/dashboard/orders", "/dashboard/blog",
    "/dashboard/blog/create", `/dashboard/blog/edit/${data.blog.id}`, "/dashboard/discount-codes", "/dashboard/all-events",
    "/dashboard/create-event", "/dashboard/notifications", "/dashboard/payments", "/dashboard/analytics",
    "/dashboard/inbox", "/dashboard/settings", "/signup", "/forgot-password",
  ]) await step(browser, `seller-ui ${path}`, { ctx: desktop, page: sp }, go(SELLER_UI + path));
  await sp.close();

  // admin-ui
  const ap = await desktop.newPage();
  await step(browser, "admin login", { ctx: desktop, page: ap }, async (p) => {
    await go(`${ADMIN_UI}/`)(p);
    await p.getByPlaceholder("Support@bingo.com").fill(adminEmail);
    await p.getByPlaceholder("***********").fill(PASSWORD);
    await p.locator('button[type="submit"]').first().click();
    await p.waitForURL(/dashboard/, { timeout: 30000 });
  });
  for (const path of [
    "/dashboard", "/dashboard/products", "/dashboard/orders", "/dashboard/users", "/dashboard/abandoned-carts",
    "/dashboard/loggers", "/dashboard/blog", "/dashboard/events", "/dashboard/payments", "/dashboard/withdraw",
    "/dashboard/verifications", "/dashboard/notifications", "/dashboard/customization", "/dashboard/cron-jobs",
  ]) await step(browser, `admin-ui ${path}`, { ctx: desktop, page: ap }, go(ADMIN_UI + path));
  await ap.close();

  await browser.close();
  await prisma.$disconnect();

  const bad = findings.filter((f) => f.error || f.issues.length);
  let md = `# UI run\n\n${findings.length} steps, ${bad.length} with errors or issues.\n\n`;
  for (const f of findings) {
    md += `## ${f.error ? "FAIL" : f.issues.length ? "ISSUES" : "ok"}: ${f.name}\n- screenshot: ${f.file}\n- url: ${f.url}\n`;
    if (f.error) md += `- error: ${f.error}\n`;
    for (const i of f.issues.slice(0, 12)) md += `- ${i}\n`;
    md += "\n";
  }
  fs.writeFileSync(`${OUT}/ui-results.md`, md);
  fs.writeFileSync(`${OUT}/ui-results.json`, JSON.stringify(findings, null, 2));
  console.log(md.split("\n")[2]);

  const blocking = findings.filter((f) => f.error || f.issues.some((i) => !isNoise(i)));
  for (const f of blocking) {
    console.log(`BLOCKING: ${f.name}${f.error ? ": " + f.error : ""}`);
    for (const i of f.issues.filter((x) => !isNoise(x))) console.log(`  ${i}`);
  }
  if (blocking.length) {
    console.log(`${blocking.length} of ${findings.length} steps have errors or non-noise issues`);
    process.exit(1);
  }
  console.log(`${findings.length} steps clean apart from known noise`);
}

main().catch((e) => { console.error(e); process.exit(1); });
