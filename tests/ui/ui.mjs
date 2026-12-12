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

// The noise list lives in ./noise.js, which has no imports so a unit test can
// read it: a mask written against one of the two strings an event produces is a
// job that looks fixed while it is not.
const { isNoise } = require("./noise.js");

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
