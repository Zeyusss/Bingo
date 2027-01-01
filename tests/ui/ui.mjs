// Browser checks over the three UIs against a local stack (see .github/workflows/ui-e2e.yml).
// Test data only. Writes screenshots and a list of console and network errors, and fails
// the job when a page errors or reports an issue that is not known noise (see NOISE).
import { createRequire } from "module";
import { seedZones } from "./seed-zones.mjs";
import fs from "fs";
import { totp } from "../e2e/totp.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { geoSummary, stubGeo } = require("./geo.js");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");

// The gateway's address, so the harness can run somewhere 8080 is not free. It could not be run
// outside CI before this: the sandbox it was first tried on has the runtime's own service on 8080,
// so the gateway exited EADDRINUSE, `/gateway-health` answered 404 from the wrong server, and
// seeding died with a 403 no file in this tree produces. The default is the address CI has always
// used, so a run that sets nothing is the run it was.
const GATEWAY = process.env.UI_GATEWAY ?? "http://localhost:8080";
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

// The noise list lives in ./noise.js, which has no imports so a unit test can
// read it: a mask written against one of the two strings an event produces is a
// job that looks fixed while it is not.
const { isNoise, isBlocking, summaryLine } = require("./noise.js");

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
  // The zone table, priced where the fixtures deliver, through the product's own route. This script
  // also reaches a checkout, and it runs in the same job after click-flows - but it is seeded here
  // too rather than inherited, so a run of this file alone is not a checkout with no zone priced.
  const zones = await seedZones({ gateway: GATEWAY, email: adminEmail, password: PASSWORD, ip: freshIp() });
  // The enrolment the seed did is the only one this run gets, and the browser's sign-in below meets
  // the code step because of it. The key is seeded here rather than read off a screen that will not
  // be shown.
  if (zones.secret) adminSecret = zones.secret;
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

// ---------- admin sign-in, which is two steps ----------
// The admin account has a second factor (#2262): the password leaves a challenge, and nothing is
// signed in until a code is accepted. A fresh admin - which is what this script seeds - is shown
// the enrolment screen instead, so the CI database always takes the enrolment path; the code path
// is what a re-run against a database whose admin already enrolled meets, and both are handled
// here the way the page does them. tests/ui/click-flows.mjs does the same, and that is where this
// shape comes from; the other two harnesses that sign in as an admin were taught it in #2262 and
// this one was missed.
let adminSecret = null;

/** What is on screen, for a failure sentence that names the page rather than only the step. */
const screenNow = async (p) => {
  const url = p.url();
  const text = await p
    .evaluate(() => (document.body?.innerText || "").trim())
    .catch(() => "");
  return `the page was at ${url} and showed "${String(text).replace(/\s+/g, " ").slice(0, 200)}"`;
};

/**
 * Complete the factor after the password, or say what was on screen instead.
 *
 * `why` is the half of the sentence that says which wait expired. The point of it: the run that
 * broke on 20 Dec printed "Process completed with exit code 1" and the cause had to be reasoned
 * from the diff, because the 30s wait for /dashboard failed silently.
 */
const completeAdminFactor = async (p, why) => {
  const enrol = p.getByText("Set up your authenticator", { exact: false });
  const codeStep = p.getByText("One more step", { exact: false });
  await Promise.race([
    p.waitForURL((u) => /\/dashboard/.test(u.pathname), { timeout: 30000 }).catch(() => {}),
    enrol.waitFor({ timeout: 30000 }).catch(() => {}),
    codeStep.waitFor({ timeout: 30000 }).catch(() => {}),
  ]);

  if (await enrol.isVisible().catch(() => false)) {
    const shown = await p.locator("code").first().innerText();
    const secret = shown.replace(/[^A-Za-z2-7]/g, "").toUpperCase();
    if (secret.length < 16) throw new Error(`admin login: ${why}; the enrolment screen showed no usable key: ${JSON.stringify(shown.slice(0, 40))}`);
    adminSecret = secret;
    await p.getByPlaceholder("123456").fill(totp(secret));
    await p.getByRole("button", { name: /turn on the authenticator/i }).click();
    // The ten recovery codes are shown once; the page moves on only after they are acknowledged.
    await p.getByRole("button", { name: /i have saved them/i }).click({ timeout: 30000 });
  } else if (await codeStep.isVisible().catch(() => false)) {
    if (!adminSecret) throw new Error(`admin login: ${why}; the page asked for a code but this run never captured the admin's key, so it cannot compute one; ${await screenNow(p)}`);
    await p.getByPlaceholder("123456").fill(totp(adminSecret));
    await p.getByRole("button", { name: /^continue$/i }).click();
  }

  await p.waitForURL((u) => /\/dashboard/.test(u.pathname), { timeout: 30000 }).catch(() => {});
  if (!/\/dashboard/.test(new URL(p.url()).pathname)) throw new Error(`admin login: ${why}; after the factor the page never reached /dashboard; ${await screenNow(p)}`);
};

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
  await stubGeo(desktop);
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await stubGeo(mobile);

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
    await p.getByRole("button", { name: /cash on delivery/i }).first().click({ timeout: 10000 });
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

  // The withdrawals page at 390, with the payout form open.
  //
  // On master the seller sidebar sat in the flow at w-64, 256px of a 390 viewport, so the payout
  // form measured 170px wide starting at left 329 and 109px of its card was clipped with no way
  // to scroll to it (the UI reviewer's measurement, byte-identical crop at both ends). The drawer
  // takes the sidebar out of the flow below 768 (`fixed ... md:static`), so the main
  // column is the full viewport by construction rather than by a tweak - and this case measures
  // that instead of trusting it.
  //
  // It has never been seen to run. The ui-flows job is red for the Docker Hub outage, so its first
  // real run is the first evidence it works, and nothing should describe it as passing until then.
  const mp = await desktop.newPage();
  await mp.setViewportSize({ width: 390, height: 844 });
  await step(browser, "seller-ui mobile /dashboard/withdrawals", { ctx: desktop, page: mp }, async (p) => {
    await go(`${SELLER_UI}/dashboard/withdrawals`)(p);
    await p.getByRole("button", { name: /add a payout destination|add another destination/i }).click({ timeout: 20000 });
    const field = p.getByRole("combobox", { name: /where the money should go/i });
    await field.waitFor({ timeout: 20000 });
    const box = await field.boundingBox();
    if (!box) throw new Error("the payout form's first field has no box at 390");
    const viewport = await p.evaluate(() => window.innerWidth);
    const viewportHeight = await p.evaluate(() => window.innerHeight);
    if (viewport > 391) throw new Error(`expected a 390px viewport, measured ${viewport}`);
    const right = Math.round(box.x + box.width);
    if (right > viewport + 1) throw new Error(`the payout form runs past the viewport: its first field ends at ${right} in ${viewport}px`);
    if (box.width < 260) throw new Error(`the payout form's first field is ${Math.round(box.width)}px wide in a ${viewport}px viewport, which is the squeeze this case exists to catch`);

    // Opening the form has to put it in front of the seller, and that is measured rather than
    // arranged: the case does not scroll before measuring. On the page as built the form opened
    // at top 1303 of an 844 viewport - below the fold, under a wallet card, a statement and the
    // withdrawals table - so tapping "Add a payout destination" changed nothing a seller could
    // see. A case that scrolled first would have measured a state the seller never reaches.
    const fieldTop = Math.round(box.y);
    if (fieldTop < 0 || fieldTop + Math.round(box.height) > viewportHeight + 1) {
      throw new Error(
        `the payout form opens below the fold: its first field sits at ${fieldTop} in a ${viewportHeight}px viewport, so the tap that opens it shows the seller nothing`
      );
    }

    // The one control that moves money has to be on screen without scrolling the form to its
    // end: the form is taller than the phone, and Save destination sat at top 1045 against a
    // 900 viewport before the actions were made sticky.
    const save = p.getByRole("button", { name: /save destination/i });
    await save.waitFor({ timeout: 20000 });
    const saveBox = await save.boundingBox();
    if (!saveBox) throw new Error("Save destination has no box at 390");
    if (Math.round(saveBox.y + saveBox.height) > viewportHeight + 1) {
      throw new Error(
        `Save destination ends at ${Math.round(saveBox.y + saveBox.height)} in a ${viewportHeight}px viewport, so the button that moves the money is below the fold`
      );
    }

    // The last field has to be reachable with the actions pinned: scrolling the form to its end
    // puts the sticky row back at its own place in the flow, with every field above it. A bar
    // that stayed fixed over the fields would hide the one Save saves.
    // Scrolled to the end of the form, the sticky row comes back to its own place and the last
    // field sits above it. That is the position this asserts, not "wherever the row happens to
    // be": with the row merely in the flow the field is trivially above it, and the assertion
    // would be green while the Save button itself was off screen - which is what A1 is for, so
    // this one only means something with A1 green.
    await save.scrollIntoViewIfNeeded();
    const lastField = p.getByRole("combobox", { name: /where the money should go/i }).last();
    const lastBox = await lastField.boundingBox();
    const saveBox2 = await save.boundingBox();
    if (!saveBox2) throw new Error("Save destination has no box after scrolling at 390");
    const viewportBottom = await p.evaluate(() => window.innerHeight);
    if (Math.round(saveBox2.y + saveBox2.height) > viewportBottom + 1) {
      throw new Error(
        `after scrolling the form to its end, the Save row still ends at ${Math.round(saveBox2.y + saveBox2.height)} in a ${viewportBottom}px viewport`
      );
    }
    if (lastBox && lastBox.y + lastBox.height > saveBox2.y + 1) {
      throw new Error(
        `the form's last field ends at ${Math.round(lastBox.y + lastBox.height)} under a Save row starting at ${Math.round(saveBox2.y)}, so the field the button saves cannot be seen while the button is`
      );
    }

    // The menu control is a bar the width of the screen, not a pill over the page: a pill covers
    // the first characters of whatever line scrolls under it, which is what the balance caveat
    // read as "...se figures are what the platform has recorded". Two things make it a bar: it
    // spans the width, and it is opaque, so what passes under it is hidden rather than half
    // shown through a floating control.
    const barBox = await p.locator('button[aria-controls="seller-nav"]').locator("..").boundingBox();
    if (!barBox) throw new Error("the navigation toggle has no bar around it at 390");
    if (Math.round(barBox.width) < viewport - 1) {
      throw new Error(
        `the navigation control is ${Math.round(barBox.width)}px wide in a ${viewport}px viewport, so it is a control over the page rather than a bar across it`
      );
    }
    const barBackground = await p.evaluate(() => {
      const toggle = document.querySelector('button[aria-controls="seller-nav"]');
      const bar = toggle && toggle.parentElement;
      if (!bar) return { background: "", position: "" };
      const style = getComputedStyle(bar);
      return { background: style.backgroundColor, position: style.position };
    });
    // A bar that scrolls away with the page is a header, not the control: the whole point is
    // that it is there when the page has moved.
    if (barBackground.position !== "fixed") {
      throw new Error(`the navigation bar's position is "${barBackground.position}", so it scrolls away with the page instead of staying over it`);
    }
    if (!barBackground.background || /rgba\(0, 0, 0, 0\)|transparent/.test(barBackground.background)) {
      throw new Error(`the navigation bar's background is "${barBackground.background}", so the page shows through the control that sits over it`);
    }
  });
  await mp.close();

  // The dashboard itself at 390.
  //
  // #1469 made the seller nav a drawer below 768 and made the chart's days fit the card, so on
  // master the aside is fixed and off screen, the content column is the viewport minus
  // --content-padding, and the axis thins its ticks to the width it measures. None of that is
  // visible to this harness: every /dashboard route above is opened at desktop width, so a
  // dashboard that regressed at 390 and one that is fine look identical here - and a report
  // against a build from before #1469 cannot be told from a report against this one. This case
  // is the difference. It measures the three things #1469 claims rather than the classes that
  // carry them, because a class can be right while the page is not.
  const dp = await desktop.newPage();
  await dp.setViewportSize({ width: 390, height: 844 });
  await step(browser, "seller-ui mobile /dashboard", { ctx: desktop, page: dp }, async (p) => {
    await go(`${SELLER_UI}/dashboard`)(p);
    const viewport = await p.evaluate(() => window.innerWidth);
    if (viewport > 391) throw new Error(`expected a 390px viewport, measured ${viewport}`);

    // The nav is a drawer at this width: off screen, and taking no column with it. If it is in
    // the flow, the content column is what is left of the phone - the state #1469 removed.
    const nav = p.locator("#seller-nav");
    await nav.waitFor({ timeout: 20000 });
    const navBox = await nav.boundingBox();
    if (navBox && Math.round(navBox.x + navBox.width) > 0) {
      throw new Error(
        `the seller nav holds ${Math.round(navBox.x + navBox.width)}px of the ${viewport}px viewport at 390; what this measures is a nav in the flow, which is the defect, and a nav that is not rendered at all has no box and passes here`
      );
    }

    // The page itself must not scroll sideways either. A card with a min-width wider than the
    // phone leaves the column at 390 - it does not grow with an overflowing child - so the
    // column check above cannot see it and the phone scrolls 310px of nothing.
    const dashWidth = await p.evaluate(() => ({
      innerWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
    }));
    const dashWidest = Math.max(dashWidth.documentWidth, dashWidth.bodyWidth);
    if (dashWidest > dashWidth.innerWidth + 1) {
      throw new Error(
        `the dashboard is ${dashWidest}px wide in a ${dashWidth.innerWidth}px viewport, so the phone scrolls sideways`
      );
    }

    // The column the page gets, measured rather than inferred from the classes.
    const main = await p.locator("main").first().boundingBox();
    if (!main) throw new Error("the dashboard has no main column at 390");
    if (Math.round(main.width) < viewport - 66) {
      throw new Error(
        `the dashboard column is ${Math.round(main.width)}px of a ${viewport}px viewport; the nav is taking the rest`
      );
    }

    // The Revenue Trends card: the plot has to be wide enough to read, and every label the
    // chart prints has to sit inside the box it is drawn in. Labels printed over each other and
    // an axis clipped at the card edge are the phone defects #1469's width-aware tick step
    // exists to prevent.
    // By attribute, not by the height class: the class can change without the chart changing.
    const chart = p.locator('[data-chart="revenue-trends"]').first();
    await chart.waitFor({ timeout: 30000 });
    const svg = chart.locator("svg").first();
    await svg.waitFor({ timeout: 30000 });
    const svgBox = await svg.boundingBox();
    if (!svgBox) throw new Error("the revenue chart has no box at 390");
    if (svgBox.width < 240) {
      throw new Error(`the revenue chart is ${Math.round(svgBox.width)}px wide in a ${viewport}px viewport`);
    }
    // The chart draws its fallback axis until its ResizeObserver reports the card's width: on a
    // 30-day series that is eight labels where four fit, so the first paint at 390 prints them
    // on top of each other and the next paint is correct. Measuring the first paint would red a
    // chart that is right a frame later; measuring after a fixed delay would pass a chart that
    // never settles. So read the labels until two consecutive reads agree, then assert on that -
    // and a chart whose axis never settles is the failure, named with what it printed.
    // Read in the page, in one call. Asking Playwright for each text's box one at a time takes a
    // round trip per label, and the chart re-renders between the fallback axis and the settled
    // one - so a handle taken before the re-render detaches and boundingBox waits thirty seconds
    // for an element that is gone, which is what red this case at 675adf5b. One evaluate reads
    // the whole axis from the DOM it actually has.
    const readLabels = async () =>
      svg.evaluate((node) => {
        const origin = node.getBoundingClientRect();
        return Array.from(node.querySelectorAll("text"))
          .map((text) => {
            const box = text.getBoundingClientRect();
            return {
              value: (text.textContent || "").trim(),
              left: Math.round(box.x - origin.x),
              right: Math.round(box.x + box.width - origin.x),
              top: Math.round(box.y - origin.y),
              bottom: Math.round(box.y + box.height - origin.y),
            };
          })
          .filter((label) => label.value !== "");
      });
    const signatureOf = (list) => list.map((label) => `${label.value}@${label.left},${label.top}`).join("|");
    const isDayLabel = (value) => /^(?:\d{1,2} [A-Z][a-z]{2}|[A-Z][a-z]{2} \d{1,2})$/.test(value);
    // How many day labels this width allows, by the same arithmetic the chart uses:
    // PX_PER_X_LABEL is 72 in revenue-x-axis.ts, and maxXLabelsFor floors the width by it. At 308
    // that is 4, and a 30-day series then takes one label every 8 points.
    const allowedDayTicks = Math.max(2, Math.min(8, Math.floor(Math.round(svgBox.width) / 72)));
    // Agreement alone is not settling. The chart draws its fallback axis - eight labels whatever
    // the width - until its ResizeObserver reports the card's width, and two reads 150ms apart can
    // both catch that fallback and agree on it, which is what red this case at df2db197 with eight
    // ticks at 308px. So the axis counts as settled only when two reads agree AND it carries no
    // more day labels than the width allows; a chart that never measures fails here by name.
    let labels = await readLabels();
    let settled = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await p.waitForTimeout(150);
      const next = await readLabels();
      const same = signatureOf(next) === signatureOf(labels);
      labels = next;
      if (same && labels.filter((label) => isDayLabel(label.value)).length <= allowedDayTicks) {
        settled = true;
        break;
      }
    }
    if (!settled) {
      throw new Error(
        `the chart's axis did not settle inside what its width allows: ${allowedDayTicks} day label(s) fit in ${Math.round(svgBox.width)}px and it printed ${labels.filter((label) => isDayLabel(label.value)).length} after three seconds - ${labels.map((label) => `"${label.value}" at ${label.left}`).join(", ")} - so it is still the fallback axis or still changing`
      );
    }
    // Two frames, and what each one can actually catch, because two frames read as two defects
    // covered otherwise. The SVG's box is the frame the chart draws in and clips at: a tick
    // wider than the chart overflows it, and that is the check that can fail on position. The
    // card's box is the frame outside it, and at 390 the card is about 25px wider than the SVG,
    // so nothing inside the SVG can reach it today - it is here for the day a card is narrower
    // than the chart it holds. Neither frame can see a label that is inside both and drawn too
    // faint to read, which is why the paint and the tick count are printed below rather than
    // assumed.
    // The white card, not the chart div: `[data-chart]` is the h-80 element the svg fills, so
    // measuring it measures the svg's own box and compares the frame to itself - which is what
    // the first version of this check did. Walk up to the nearest ancestor that paints a white
    // background and use that.
    const cardBox = await chart.evaluate((node) => {
      let element = node.parentElement;
      while (element && !/(^|\s)bg-white(\s|$)/.test(String(element.className || ""))) {
        element = element.parentElement;
      }
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        className: String(element.className || "").slice(0, 80),
      };
    });
    if (!cardBox) throw new Error("the revenue chart has no white card around it at 390");
    // A frame that is the svg's own box cannot fail on position, so it is not a frame. This is
    // the check that the check is measuring something.
    if (Math.round(cardBox.width) === Math.round(svgBox.width) && Math.round(cardBox.x) === Math.round(svgBox.x)) {
      throw new Error(
        `the chart's card frame is the svg's own box (${Math.round(cardBox.width)}px at x=${Math.round(cardBox.x)}), so comparing a label to it compares the frame to itself`
      );
    }
    for (const label of labels) {
      if (label.left < -1 || label.right > Math.round(svgBox.width) + 1 || label.top < -1 || label.bottom > Math.round(svgBox.height) + 1) {
        throw new Error(
          `the chart's "${label.value}" label sits ${label.left}..${label.right} x ${label.top}..${label.bottom} in a ${Math.round(svgBox.width)}x${Math.round(svgBox.height)} chart, so it is clipped by the chart`
        );
      }
      // label.left and label.right are relative to the SVG, so the page position is the SVG's
      // own origin plus them - not the card's origin plus them, which reads a whole card padding
      // narrower than the truth and is looser than the comment above claims.
      const pageLeft = Math.round(svgBox.x + label.left);
      const pageRight = Math.round(svgBox.x + label.right);
      const cardLeft = Math.round(cardBox.x);
      const cardRight = Math.round(cardBox.x + cardBox.width);
      if (pageLeft < cardLeft - 1 || pageRight > cardRight + 1) {
        throw new Error(
          `the chart's "${label.value}" label sits ${pageLeft}..${pageRight} on the page; the svg spans ${Math.round(svgBox.x)}..${Math.round(svgBox.x + svgBox.width)} and the card spans ${cardLeft}..${cardRight} (${Math.round(cardBox.width)}px, "${cardBox.className}"), so the card cuts the label`
        );
      }
    }
    // Printed, not asserted: the boxes and the paint of every text in the settled chart. A label
    // that is inside both frames and still nearly invisible is the one shape these checks cannot
    // catch by geometry, so the run has to say what it painted.
    const paint = await svg.evaluate((node) => {
      const texts = Array.from(node.querySelectorAll("text")).map((text) => {
        const style = getComputedStyle(text);
        return {
          value: (text.textContent || "").trim(),
          fill: style.fill,
          opacity: style.opacity,
          fillOpacity: text.getAttribute("fill-opacity"),
        };
      });
      // The series length, read off the drawn line rather than assumed: curve "monotoneX" emits
      // one C per segment, so a path's segments plus one is its point count. The day ticks are
      // counted the same way the assertion counts them, so the two cannot disagree about what
      // "a day label" means in this run.
      const lines = Array.from(node.querySelectorAll("path"))
        .map((path) => ({
          stroke: path.getAttribute("stroke"),
          segments: ((path.getAttribute("d") || "").match(/[CL]/g) || []).length,
          width: path.getBoundingClientRect().width,
        }))
        .filter((path) => path.stroke && path.stroke !== "none" && path.width > 20);
      const dayTicks = texts.filter((entry) => /^(?:\d{1,2} [A-Z][a-z]{2}|[A-Z][a-z]{2} \d{1,2})$/.test(entry.value)).length;
      return { texts, lines, dayTicks, textCount: texts.length };
    });
    // The series the chart was fed, read from the endpoint the card reads rather than inferred
    // from what it drew: a fixture with a different point count exercises a different axis, and
    // the UI lane's 30 points is not the run's series. First and last labels plus the length are
    // what say whether a label at the axis's end is a tick or something else.
    const series = await p.evaluate(async () => {
      const response = await fetch("/seller/api/dashboard/revenue?period=30d", { credentials: "include" });
      if (!response.ok) return { status: response.status };
      const body = await response.json();
      const points = Array.isArray(body?.[0]?.data) ? body[0].data : [];
      return {
        status: response.status,
        count: points.length,
        first: points[0]?.x ?? null,
        last: points[points.length - 1]?.x ?? null,
      };
    });
    console.log(
      `[series] status ${series.status} points ${series.count} first "${series.first}" last "${series.last}"`
    );
    console.log(
      `[chart] svg ${Math.round(svgBox.width)}x${Math.round(svgBox.height)} card ${Math.round(cardBox.width)} ` +
        `texts ${paint.textCount} dayTicks ${paint.dayTicks} series ${paint.lines.map((line) => `${line.segments + 1}pt`).join("+") || "no line"} | ` +
        labels.map((label) => `"${label.value}" ${label.left}..${label.right}@${label.top}`).join(" | ") +
        ` || paint ${paint.texts.map((entry) => `"${entry.value}" fill=${entry.fill} opacity=${entry.opacity} fill-opacity=${entry.fillOpacity}`).join(" | ")}`
    );
    if (labels.length === 0) {
      throw new Error("the revenue chart printed no axis labels at 390, so its axis cannot be read");
    }
    // One row at a time: two labels on the same line that overlap are one unreadable label.
    // Grouped by the exact top edge, not by a bucket: two labels four pixels apart landed in
    // different buckets and were never compared.
    const rows = new Map();
    for (const label of labels) {
      const key = label.top;
      rows.set(key, [...(rows.get(key) || []), label]);
    }
    for (const row of rows.values()) {
      row.sort((a, b) => a.left - b.left);
      for (let i = 1; i < row.length; i += 1) {
        if (row[i].left < row[i - 1].right - 1) {
          throw new Error(
            `the chart prints "${row[i - 1].value}" and "${row[i].value}" over each other on one line at 390: ${row[i - 1].left}..${row[i - 1].right} and ${row[i].left}..${row[i].right}`
          );
        }
      }
    }

    // The days have to be on the axis and the line has to be in the plot. Neither is implied by
    // the checks above: the y axis and the two axis titles satisfy "there are labels", and
    // hiding every series path leaves the axes drawn with nothing under them. The seller needs
    // to know which day a dip happened, so the days are the point of the card.
    // By the format the axis actually prints, not by which half of the chart the label is in:
    // the y axis prints its lower ticks in the bottom band too - "0 EGP", "200 EGP", "400 EGP"
    // - so a band test counted three day labels on a card with no date on it. formatDayShort
    // renders "11 Nov".
    // Both forms, because the axis prints whichever the series carries: an ISO day comes back
    // from formatDayShort as "13 Nov", and a label string that is not an ISO date is returned as
    // it came - this card's 30-day series carries "Nov 13" - so a check for one order only would
    // count zero days on a chart that prints four.
    const dayLabels = labels.filter((label) => isDayLabel(label.value));
    if (dayLabels.length < 2) {
      throw new Error(
        `the chart prints ${dayLabels.length} day label(s) at 390, so a seller cannot tell which day a dip happened`
      );
    }
    // Two of the same day is one day: "Nov 13" printed twice satisfies a count of two, and two
    // copies spaced apart would not trip the overlap check either. The card is supposed to say
    // which days the line moved through, so the labels have to be different days.
    const distinctDays = new Set(dayLabels.map((label) => label.value));
    if (distinctDays.size < 2) {
      throw new Error(
        `the chart's day labels are all "${[...distinctDays][0]}", printed ${dayLabels.length} time(s), so the axis names one day at 390`
      );
    }
    // The line, not the area fill under it: the fill is a path wider than 20px too, so a count
    // of any path passed with the stroked line hidden and nothing but a filled block on screen.
    // In the page as well, for the same reason: a per-path round trip races the chart's own
    // re-render.
    const stroked = await svg.evaluate((node) =>
      Array.from(node.querySelectorAll("path")).filter((path) => {
        const stroke = path.getAttribute("stroke");
        return Boolean(stroke) && stroke !== "none" && path.getBoundingClientRect().width > 20;
      }).length
    );
    if (stroked === 0) {
      throw new Error("the chart draws no series line inside its plot at 390: the axes are there and the line is not");
    }
  });
  // The storefront policy pages at 390.
  //
  // On 11 December nine of the twelve measured wider than the phone with a real horizontal
  // scrollbar - 577 to 646 in a 390 viewport - every one of them carrying the same fixed
  // w-[21%] contents rail with no breakpoint. #1469's subject says the policy contents became
  // one rail, and the code agrees: the rail is `hidden lg:block` and the body offset is
  // `ml-0 lg:ml-[21%]`, so below 1024 neither exists. This measures it on the built page for
  // every route rather than for the one index page the mobile sweep visits.
  //
  // A policy page is measured as the visitor it is for, in a context that carries no session.
  // The shared desktop context has a seller logged in by the time this step runs, and
  // /api/logged-in-user answers 403 to a seller's cookie: the storefront handles that (the header
  // renders anonymously) but logs a console error, because its code treats anything that is not
  // 401 or 400 as unexpected. That is a real scenario - a seller browsing the shop on the same
  // domain - and it is a row of its own, not something this case should either mask or measure.
  // With no session the request is a 401 the app handles silently, and the page is the page an
  // anonymous reader gets.
  const anonContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await stubGeo(anonContext);
  const anonPage = await anonContext.newPage();
  await step(browser, "user-ui mobile /policies/*", { ctx: anonContext, page: anonPage }, async (p) => {
    const routes = [
      "buyer-policy", "cases", "commuinty", "content-policy", "discrimination", "handmade",
      "intellectual", "off-platform", "prohibites", "seller-policy",
    ];
    for (const route of routes) {
      // go() swallows the response, and a route that moved answers 404 with a not-found page
      // that is narrow: every assertion below would pass on it and keep passing forever. The
      // status is read here, and the policy body has to be on the page before it is measured.
      const response = await p.goto(`${USER_UI}/policies/${route}`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await p.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
      if (!response) throw new Error(`/policies/${route} returned no response`);
      if (response.status() >= 400) {
        throw new Error(`/policies/${route} answered ${response.status()}, so this measured a not-found page rather than the policy`);
      }
      // Not h1: /policies/off-platform heads its sections with an h2 and has no h1 at all, so
      // waiting for one times out on a page that is correct. Two of the eleven carry no
      // `#section1` anchor either (off-platform and discrimination), so the wait is for the
      // first heading or the first section, whichever the page uses.
      await p.locator("h1, h2, #section1").first().waitFor({ timeout: 15000 });
      // The rail is `hidden lg:block` and fixed at 21%: un-hidden at 390 it sits over the body -
      // 82px at x=0 with a transparent background, printing the Contents labels over every line
      // - while the document stays 390 wide, so the width check below cannot see it.
      // The storefront asks who the visitor is on every page. With no session the answer is a
      // 401 the app turns into the anonymous header rather than an error; asserted here rather
      // than left to the console, because "the page handled the rejection" is the claim, and the
      // login link is what a handled rejection looks like. It is rendered only when the user is
      // null, in both header variants, so its presence is the anonymous branch and not a class.
      // By selector, not by role: at 390 the header that carries the login link is `hidden
      // lg:flex`, so it is display:none and out of the accessibility tree - and the mobile header
      // and drawer carry no login affordance at all. The claim here is which branch the storefront
      // settled on after the rejected user request, not where the link sits on a phone, and the
      // link is rendered only when the user is null.
      const loginLink = p.locator('a[href="/login"]');
      if ((await loginLink.count()) === 0) {
        throw new Error(
          `/policies/${route} rendered no login link in its DOM, so the storefront did not settle on an anonymous visitor - either a session leaked into this context or the rejected user request was not handled`
        );
      }
      const rail = p.locator('nav[aria-label="Contents"]');
      const railBox = (await rail.count()) > 0 ? await rail.first().boundingBox() : null;
      if (railBox && railBox.width > 0) {
        throw new Error(
          `/policies/${route} renders the fixed Contents rail at 390: ${Math.round(railBox.width)}px wide at x=${Math.round(railBox.x)}, over a body that is the full width below 1024`
        );
      }
      const metrics = await p.evaluate(() => ({
        innerWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
      }));
      if (metrics.innerWidth > 391) {
        throw new Error(`expected a 390px viewport on /policies/${route}, measured ${metrics.innerWidth}`);
      }
      const widest = Math.max(metrics.documentWidth, metrics.bodyWidth);
      if (widest > metrics.innerWidth + 1) {
        throw new Error(
          `/policies/${route} is ${widest}px wide in a ${metrics.innerWidth}px viewport, so the phone scrolls sideways`
        );
      }
    }
  });
  await anonPage.close();
  await anonContext.close();
  await dp.close();
  await sp.close();

  // admin-ui
  const ap = await desktop.newPage();
  await step(browser, "admin login", { ctx: desktop, page: ap }, async (p) => {
    await go(`${ADMIN_UI}/`)(p);
    await p.getByPlaceholder("Support@bingo.com").fill(adminEmail);
    await p.getByPlaceholder("***********").fill(PASSWORD);
    await p.locator('button[type="submit"]').first().click();
    // The password is the first of two steps. This used to wait for /dashboard straight after it,
    // which cannot happen once the account has a factor: the page shows a code step, or the
    // enrolment screen for the fresh admin this script seeds.
    await completeAdminFactor(p, "after the password");
  });
  for (const path of [
    "/dashboard", "/dashboard/products", "/dashboard/orders", "/dashboard/users", "/dashboard/abandoned-carts",
    "/dashboard/loggers", "/dashboard/blog", "/dashboard/events", "/dashboard/payments", "/dashboard/withdraw",
    "/dashboard/verifications", "/dashboard/notifications", "/dashboard/customization", "/dashboard/cron-jobs",
  ]) await step(browser, `admin-ui ${path}`, { ctx: desktop, page: ap }, go(ADMIN_UI + path));
  await ap.close();

  await browser.close();
  await prisma.$disconnect();

  // The summary says what the gate below decides, not how many steps spoke: see summaryLine,
  // where the old count and what it cost are written down. Both the sentence and the exit apply
  // `isBlocking`, one predicate with two readers - the sentence used to carry its own copy of the
  // expression, so this gate could be edited back to counting noise and no case would red.
  const blocking = findings.filter(isBlocking);
  let md = `# UI run\n\n${summaryLine(findings)}\n\n`;
  for (const f of findings) {
    md += `## ${f.error ? "FAIL" : f.issues.length ? "ISSUES" : "ok"}: ${f.name}\n- screenshot: ${f.file}\n- url: ${f.url}\n`;
    if (f.error) md += `- error: ${f.error}\n`;
    for (const i of f.issues.slice(0, 12)) md += `- ${i}\n`;
    md += "\n";
  }
  fs.writeFileSync(`${OUT}/ui-results.md`, md);
  fs.writeFileSync(`${OUT}/ui-results.json`, JSON.stringify(findings, null, 2));
  console.log(md.split("\n")[2]);

  for (const f of blocking) {
    console.log(`BLOCKING: ${f.name}${f.error ? ": " + f.error : ""}`);
    for (const i of f.issues.filter((x) => !isNoise(x))) console.log(`  ${i}`);
  }
  // Beside the step count, because a zero here and a green run together are the only evidence
  // the stub met the request: a geo lookup that succeeds writes nothing to the issue list.
  console.log(geoSummary());
  if (blocking.length) {
    console.log(`${blocking.length} of ${findings.length} steps have errors or non-noise issues`);
    process.exit(1);
  }
  console.log(`${findings.length} steps clean apart from known noise`);
}

main().catch((e) => { console.error(e); process.exit(1); });
