// Screenshot states the UI review asks for, captured against the real stack the
// same way ui.mjs runs (see .github/workflows/ui-e2e.yml). Test data only.
//
// It drives: a variant product into the cart, a quantity change, a refusal the
// server makes after the page already moved the number, the totals after the
// change, the seller dashboard and product card, the admin abandoned-carts
// search, and the admin withdrawals switch - the one money control on that
// dashboard that decides whether every seller's money can leave, which no screen
// had shown while it was an environment variable. Each state is written to
// tests/ui/out/screens-*.png with what the page said around it in
// screens-results.md.
import { createRequire } from "module";
import { adminSignIn } from "../e2e/admin-factor.mjs";
import fs from "fs";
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
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });

const prisma = new PrismaClient();
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ipCounter = 300;
const freshIp = () => `10.31.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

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
let shot = 0;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);

const capture = async (page, name, note) => {
  const file = `screens-${String(++shot).padStart(2, "0")}-${slug(name)}.png`;
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${file}`, fullPage: true }).catch(() => {});
  const text = await page.locator("body").innerText().catch(() => "");
  results.push({ name, file, url: page.url(), note: note || null, text: text.slice(0, 4000) });
  console.log(`shot ${file}  ${note ? "(" + note + ")" : ""}`);
  return file;
};

// What the cart says about a line: quantity, line price, subtotal, the strip.
const cartSnapshot = async (page) => {
  const body = await page.locator("body").innerText().catch(() => "");
  const line = (re) => (re.exec(body) || [null])[0];
  return {
    quantity: line(/(?:^|\n)\s*(\d{1,3})\s*(?:\n|$)/) || null,
    inStock: line(/\d+ in stock/),
    subtotal: line(/Subtotal\s*\n?\s*[^\n]*/i),
    total: line(/Total\s*\n?\s*[^\n]*EGP/i),
    strip: line(/Free shipping at[^\n]*/i),
    toGo: line(/[^\n]*to go[^\n]*/i),
    perItem: line(/[^\n]*per item[^\n]*/i),
    lineTotal: line(/Line total\s*\n?\s*[^\n]*/i),
    anyError: line(/(?:could not|cannot|can't|not enough|out of stock|only \d+ (?:left|in stock)|something went wrong)[^\n]*/i),
  };
};

async function seed() {
  const adminEmail = `screens-admin-${run}@bingo.test`;
  await prisma.users.create({
    data: { name: "Screens Admin", email: adminEmail, phone: "201000000009", password: await bcrypt.hash(PASSWORD, 10), role: "admin" },
  });
  const buyer = { name: `Screens Buyer ${run}`, email: `screens-buyer-${run}@bingo.test`, phone: "201098765499", password: PASSWORD };
  const buyerRow = await prisma.users.create({
    data: { name: buyer.name, email: buyer.email, phone: buyer.phone, password: await bcrypt.hash(PASSWORD, 10), role: "user" },
  });
  await prisma.address.create({
    data: { userId: buyerRow.id, label: "Home", name: buyer.name, phone: "201012345678", street: "1 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true },
  });

  const seller = { name: "Screens Seller", email: `screens-seller-${run}@bingo.test`, phone_number: "201098765498", country: "EG", password: PASSWORD };
  const r = await api("/api/seller-registration", seller);
  if (r.status !== 200) throw new Error(`seller registration ${r.status} ${r.text.slice(0, 150)}`);
  const otp = await otpFromMail(seller.email);
  const v = await api("/api/verify-seller", { ...seller, otp });
  if (![200, 201].includes(v.status)) throw new Error(`verify-seller ${v.status} ${v.text.slice(0, 150)}`);
  const s = await prisma.sellers.findUnique({ where: { email: seller.email } });
  const shop = await prisma.shops.create({
    data: { name: `Screens Shop ${run}`, slug: `screens-shop-${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: s.id },
  });
  await prisma.sellers.update({ where: { id: s.id }, data: { isVerified: true, verificationStatus: "Approved" } });

  // A product with one colour and one size, so the cart line is a variant line.
  const variantProduct = await prisma.products.create({
    data: {
      title: `Variant Tee ${run}`, slug: `variant-tee-${run}`, category: "fashion", subCategory: "shirts",
      short_description: "A tee with a colour and a size", detailed_description: "For the cart screenshots",
      stock: 5, regular_price: 120, sale_price: 100,
      custom_properties: {}, tags: ["tee"], colors: ["Red"], sizes: ["M"], discount_codes: [], shopId: shop.id,
    },
  });
  return { adminEmail, buyer, buyerRow, seller, shop, variantProduct };
}

// Log in through the API and hand the cookies to the browser, rather than typing
// into the login form. The form is covered by ui.mjs and click-flows.mjs; what
// this script needs is a signed-in browser, and driving it this way does not
// depend on a redirect that a first compile can outlast.
async function loginViaApi(ctx, path, email) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login ${path} answered ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const lines = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const cookies = lines
    .map((line) => {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), domain: "localhost", path: "/" };
    })
    .filter((cookie) => cookie.name && cookie.value);
  if (!cookies.length) throw new Error(`login ${path} set no cookies`);
  await ctx.addCookies(cookies);
  return cookies.length;
}

async function main() {
  const data = await seed();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubGeo(ctx);
  const page = await ctx.newPage();

  // 1. A variant line into the cart
  const cookieCount = await loginViaApi(ctx, "/api/login-user", data.buyer.email);
  console.log(`buyer signed in with ${cookieCount} cookies`);
  await page.goto(`${USER_UI}/product/${data.variantProduct.slug}`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await capture(page, "product page with a colour and a size", "before choosing the variant");
  for (const option of ["Red", "M"]) {
    const pick = page.getByText(option, { exact: true }).first();
    if (await pick.isVisible().catch(() => false)) await pick.click().catch(() => {});
  }
  await page.getByText(/add to cart/i).first().click();
  await page.waitForTimeout(2000);

  // 2. Cart before the change
  await page.goto(`${USER_UI}/cart`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  const before = await cartSnapshot(page);
  await capture(page, "cart with a variant line, quantity before the change", JSON.stringify(before));

  // 3. Quantity up, and the totals after it
  const plus = page.locator("button", { hasText: /^\+$/ }).first();
  await plus.click({ timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const afterUp = await cartSnapshot(page);
  await capture(page, "cart after increasing the quantity", JSON.stringify(afterUp));

  // 4. A refusal the page cannot see coming: the stock drops under the page, so
  // the plus button stays enabled on stale data and the server says no.
  await prisma.products.update({ where: { id: data.variantProduct.id }, data: { stock: 1 } });
  const plusAgain = page.locator("button", { hasText: /^\+$/ }).first();
  const stillEnabled = await plusAgain.isEnabled().catch(() => false);
  await plusAgain.click({ timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const afterRefusal = await cartSnapshot(page);
  await capture(page, "cart after the server refused the quantity change", JSON.stringify({ stillEnabled, ...afterRefusal }));

  // 4b. The same cart at the two widths the review measured. 390 is a phone:
  // the five-column table could not hold the title, the price, the quantity and
  // the line total at once, so the numbers a buyer is meant to add up were the
  // ones pushed off the screen. Each width gets its own screenshot and its own
  // reading of what the page says.
  for (const width of [390, 1366]) {
    const widthCtx = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 900 },
    });
    await stubGeo(widthCtx);
    await loginViaApi(widthCtx, "/api/login-user", data.buyer.email);
    const widthPage = await widthCtx.newPage();
    await widthPage.goto(`${USER_UI}/cart`, { waitUntil: "domcontentloaded" });
    await widthPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    await capture(widthPage, `cart at ${width}px wide`, JSON.stringify(await cartSnapshot(widthPage)));
    await widthCtx.close();
  }

  // 5. Seller dashboard and the product card
  const sellerCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubGeo(sellerCtx);
  await loginViaApi(sellerCtx, "/api/login-seller", data.seller.email);
  const sellerPage = await sellerCtx.newPage();
  await sellerPage.goto(`${SELLER_UI}/dashboard`, { waitUntil: "domcontentloaded" });
  await sellerPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await capture(sellerPage, "seller dashboard", "prices must not be in dollars");
  await sellerPage.goto(`${SELLER_UI}/dashboard/all-products`, { waitUntil: "domcontentloaded" });
  await sellerPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await capture(sellerPage, "seller product list", "prices must not be in dollars");

  // 6. An abandoned cart for the buyer, older than the admin page's window.
  // The buyer's own cart flow above already put this product and variant in the
  // cart, and cart_items is unique on (userId, productId, variantKey), so a
  // plain create hits that constraint. Reuse the row when it is there.
  const variantKey = "color=Red|size=M";
  const existing = await prisma.cart_items.findFirst({
    where: { userId: data.buyerRow.id, productId: data.variantProduct.id, variantKey },
  });
  const cartItem = existing
    ? await prisma.cart_items.update({ where: { id: existing.id }, data: { quantity: 2 } })
    : await prisma.cart_items.create({
        data: { userId: data.buyerRow.id, productId: data.variantProduct.id, quantity: 2, variantKey },
      });
  const old = new Date(Date.now() - 12 * 60 * 1000).toISOString();
  await prisma.$runCommandRaw({
    update: "cart_items",
    updates: [{ q: { _id: { $oid: cartItem.id } }, u: { $set: { updatedAt: { $date: old } } } }],
  });

  // 7. The admin search
  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubGeo(adminCtx);
  // The admin sign-in is two steps now: the password leaves a challenge, and a fresh admin
  // enrols before a session exists. The helper does both and hands the cookies over.
  const adminSession = await adminSignIn({
    gateway: GATEWAY,
    email: data.adminEmail,
    password: PASSWORD,
    ip: freshIp(),
  });
  await adminCtx.addCookies(adminSession.cookies);
  const adminPage = await adminCtx.newPage();
  await adminPage.goto(`${ADMIN_UI}/dashboard/abandoned-carts`, { waitUntil: "domcontentloaded" });
  await adminPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await capture(adminPage, "admin abandoned carts, no search", "the list before searching");
  // The sidebar's account email is one unbroken token and the longest string in
  // the sidebar. It must stay inside the sidebar: with min-width: auto on the
  // flex item around it, the line kept its full width and ran out over the
  // heading below. The element's own scrollWidth is meant to exceed its
  // clientWidth here - that is what truncate does - so the measurement is the
  // element's right edge against the sidebar's, and the sidebar's own overflow.
  const sidebarFit = await adminPage.evaluate((email) => {
    const line = [...document.querySelectorAll("p")].find((el) => (el.textContent || "").includes(email));
    if (!line) return { found: false };
    const sidebar = line.closest("div.w-64") || line.closest("aside");
    if (!sidebar) return { found: true, sidebar: false };
    const text = line.getBoundingClientRect();
    const box = sidebar.getBoundingClientRect();
    return {
      found: true,
      sidebar: true,
      textRight: Math.round(text.right),
      sidebarRight: Math.round(box.right),
      clipped: line.scrollWidth > line.clientWidth,
      sidebarOverflow: sidebar.scrollWidth - sidebar.clientWidth,
    };
  }, data.adminEmail);
  if (!sidebarFit.found) throw new Error("the admin sidebar did not render the account email");
  if (!sidebarFit.sidebar) throw new Error("the account email is not inside the sidebar");
  if (sidebarFit.textRight > sidebarFit.sidebarRight) {
    throw new Error(
      `the sidebar email runs ${sidebarFit.textRight - sidebarFit.sidebarRight}px past the sidebar ` +
        `(text right ${sidebarFit.textRight}, sidebar right ${sidebarFit.sidebarRight})`,
    );
  }
  if (sidebarFit.sidebarOverflow > 0) {
    throw new Error(`the admin sidebar overflows its own width by ${sidebarFit.sidebarOverflow}px`);
  }
  console.log(`sidebar email fits: right ${sidebarFit.textRight} <= ${sidebarFit.sidebarRight}, truncated ${sidebarFit.clipped}`);

  const box = adminPage.getByPlaceholder("Search by user email or name...");
  await box.fill(data.buyer.email);
  await adminPage.waitForTimeout(3000);
  const searched = await adminPage.locator("body").innerText().catch(() => "");
  await capture(adminPage, "admin abandoned carts after searching the buyer email", `found the buyer: ${searched.includes(data.buyer.email)}`);

  // 7b. The withdrawals switch, which is the one money control on the admin dashboard that
  // decides whether every seller's money can leave: it was an environment variable until this
  // row, so no screen had ever shown it and nobody had ever seen it rendered. The state here is
  // the fresh one - a database nobody has flipped - and the card has to say that rather than
  // looking like a closed door somebody chose. The three things this asserts are the ones a
  // screenshot alone would not: the card is on the page, it says which of the four states it is
  // in, and both controls are reachable.
  await adminPage.goto(`${ADMIN_UI}/dashboard/withdrawals`, { waitUntil: "domcontentloaded" });
  await adminPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await capture(adminPage, "admin withdrawals switch, never set", "the card that opens and closes every payout");
  const switchState = await adminPage.getByTestId("withdrawals-open-state").innerText().catch(() => "");
  if (!/Nobody has opened withdrawals/i.test(switchState)) {
    throw new Error(`the withdrawals card did not say the switch has never been set: ${switchState.slice(0, 200)}`);
  }
  const openButton = adminPage.getByRole("button", { name: "Open withdrawals" });
  const closeButton = adminPage.getByRole("button", { name: "Close withdrawals" });
  if (!(await openButton.isVisible().catch(() => false)) || !(await closeButton.isVisible().catch(() => false))) {
    throw new Error("the withdrawals card rendered without both of its controls");
  }

  // 8. The forms the buyer actually uses: signup with the OTP boxes, then a
  // signed-out password login. loginViaApi above proves the API answers; this
  // proves the pages do, and when the password form fails it reports the POST's
  // status and body rather than a bare navigation timeout.
  const browserUser = {
    name: `Screens Browser ${run}`,
    email: `screens-browser-${run}@bingo.test`,
    phone: "1012345699",
    password: PASSWORD,
  };
  const formCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await stubGeo(formCtx);
  const formPage = await formCtx.newPage();
  const loginCalls = [];
  formPage.on("response", (res) => {
    if (!/\/api\/login-user/.test(res.url())) return;
    // Record synchronously: the entry has to exist before the app can navigate
    // away, or a healthy login races its own body read and reads as a failure.
    const entry = { url: res.url(), method: res.request().method(), status: res.status(), body: "" };
    loginCalls.push(entry);
    res
      .text()
      .then((text) => {
        entry.body = text.slice(0, 600);
      })
      .catch(() => {});
  });

  await formPage.goto(`${USER_UI}/signup`, { waitUntil: "domcontentloaded" });
  await formPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await formPage.getByPlaceholder("Full Name").fill(browserUser.name);
  await formPage.getByPlaceholder("zeyus@example.com").fill(browserUser.email);
  const phoneBox = formPage.getByPlaceholder("(000) 000-0000");
  await phoneBox.click();
  await phoneBox.pressSequentially(browserUser.phone, { delay: 20 });
  await formPage.getByPlaceholder("Your Password").fill(browserUser.password);
  await capture(formPage, "signup form filled by the browser login check", browserUser.email);
  await formPage.locator('button[type="submit"]').first().click();
  await formPage.locator('input[maxlength="1"]').first().waitFor({ timeout: 30000 });
  const boxCount = await formPage.locator('input[maxlength="1"]').count();
  if (boxCount !== 6) throw new Error(`signup showed ${boxCount} OTP boxes, expected 6`);
  await capture(formPage, "signup OTP boxes from the browser login check", "6 boxes");

  const browserOtp = await otpFromMail(browserUser.email);
  const otpBoxes = formPage.locator('input[maxlength="1"]');
  for (let i = 0; i < 6; i++) await otpBoxes.nth(i).fill(browserOtp[i]);
  await formPage.getByRole("button", { name: /verify/i }).click();
  await formPage.waitForURL((u) => !/\/signup/.test(u.pathname), { timeout: 30000 });
  await capture(formPage, "signed in by the signup form", formPage.url());

  // Signed out again, so the password form is the only thing that can sign in.
  await formCtx.clearCookies();
  await formPage.goto(`${USER_UI}/login`, { waitUntil: "domcontentloaded" });
  await formPage.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await formPage.getByPlaceholder("zeyus@example.com").fill(browserUser.email);
  await formPage.getByPlaceholder("Your Password").fill(browserUser.password);
  await formPage.locator('button[type="submit"]').first().click();
  let signedIn = true;
  try {
    await formPage.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30000 });
  } catch {
    signedIn = false;
  }
  const loginBody = await formPage.locator("body").innerText().catch(() => "");
  await capture(
    formPage,
    "password login from the browser",
    signedIn
      ? `signed in, POST ${JSON.stringify(loginCalls)}`
      : `did not leave /login; POST ${JSON.stringify(loginCalls)}; page says ${loginBody.slice(0, 400)}`
  );
  if (!signedIn) {
    const last = loginCalls[loginCalls.length - 1];
    throw new Error(
      `the password form did not sign the buyer in: ${last ? `POST ${last.status} ${last.body}` : "no POST to /api/login-user was made"}`
    );
  }
  const okLogin = loginCalls.find((c) => c.method === "POST" && c.status === 200);
  if (!okLogin) {
    throw new Error(
      `the password form signed in without a 200 from a POST to /api/login-user: ${JSON.stringify(loginCalls)}`
    );
  }
  await formCtx.close();

  await browser.close();
  await prisma.$disconnect();

  let md = `# Screenshot states\n\n${results.length} shots.\n\n`;
  for (const r of results) {
    md += `## ${r.name}\n- screenshot: ${r.file}\n- url: ${r.url}\n`;
    if (r.note) md += `- note: ${r.note}\n`;
    md += `\n<details><summary>page text</summary>\n\n\`\`\`\n${r.text}\n\`\`\`\n\n</details>\n\n`;
  }
  fs.writeFileSync(`${OUT}/screens-results.md`, md);
  fs.writeFileSync(`${OUT}/screens-results.json`, JSON.stringify(results, null, 2));
  console.log(`${results.length} shots written to ${OUT}`);
  console.log(geoSummary());
}

main().catch((e) => { console.error(e); process.exit(1); });
