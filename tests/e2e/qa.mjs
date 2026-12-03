// QA probe: edge cases, permissions between roles, bad input, stock, data checks.
// Test data only. It does not fail the job, it prints a list of findings.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");
const Redis = require("ioredis");

const GATEWAY = "http://localhost:8080";
const MAIL = "http://localhost:8025";
const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_DATABASE_URL);
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
let ipCounter = 40000;
const freshIp = () => `10.60.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
}

const serverErrors = [];
const findings = [];
const note = (severity, area, title, detail = "") => {
  findings.push({ severity, area, title, detail: String(detail).slice(0, 300) });
  console.log(`FINDING [${severity}] ${area}: ${title} ${String(detail).slice(0, 200)}`);
};

const rq = async (method, path, { jar, body, raw, headers = {}, label } = {}) => {
  let res, text = "", json = null;
  try {
    res = await fetch(GATEWAY + path, {
      method,
      headers: {
        ...(raw === undefined ? { "content-type": "application/json" } : { "content-type": "application/json" }),
        "x-forwarded-for": freshIp(),
        ...(jar ? { cookie: jar.header() } : {}),
        ...headers,
      },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    jar?.absorb(res);
    text = await res.text();
    try { json = JSON.parse(text); } catch { json = null; }
  } catch (e) {
    return { status: 0, json: null, text: String(e) };
  }
  if (res.status >= 500) serverErrors.push(`${res.status} ${method} ${path} ${(label || "")} ${text.slice(0, 120)}`);
  return { status: res.status, json, text };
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

// ---------- accounts ----------
const mkUser = async (tag, role = "user") => {
  const email = `${tag}-${run}@bingo.test`;
  const u = await prisma.users.create({ data: { name: `QA ${tag}`, email, phone: "201011111111", password: await bcrypt.hash(PASSWORD, 10), role } });
  const jar = new Jar();
  const path = role === "admin" ? "/api/login-admin" : "/api/login-user";
  const r = await rq("POST", path, { jar, body: { email, password: PASSWORD } });
  if (r.status !== 200) throw new Error(`login ${tag} ${r.status} ${r.text.slice(0, 100)}`);
  return { u, jar, email };
};
const mkSeller = async (tag) => {
  const seller = { name: `QA ${tag}`, email: `${tag}-${run}@bingo.test`, phone_number: "201098765432", country: "EG", password: PASSWORD };
  let r = await rq("POST", "/api/seller-registration", { body: seller });
  if (r.status !== 200) throw new Error(`seller reg ${r.status} ${r.text.slice(0, 100)}`);
  const otp = await otpFromMail(seller.email);
  r = await rq("POST", "/api/verify-seller", { body: { ...seller, otp } });
  if (![200, 201].includes(r.status)) throw new Error(`verify seller ${r.status}`);
  const s = await prisma.sellers.findUnique({ where: { email: seller.email } });
  const shop = await prisma.shops.create({ data: { name: `QA Shop ${tag} ${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: s.id } });
  await prisma.sellers.update({ where: { id: s.id }, data: { isVerified: true, verificationStatus: "Approved" } });
  const jar = new Jar();
  r = await rq("POST", "/api/login-seller", { jar, body: { email: seller.email, password: PASSWORD } });
  if (r.status !== 200) throw new Error(`login seller ${r.status}`);
  return { s, shop, jar, email: seller.email };
};
const mkProduct = (shopId, suffix, stock = 5, extra = {}) =>
  prisma.products.create({
    data: {
      title: `QA ${suffix}`, slug: `qa-${run}-${suffix}`, category: "home", subCategory: "kitchen",
      short_description: "short", detailed_description: "long", stock, regular_price: 100, sale_price: 80,
      custom_properties: {}, tags: [], colors: [], sizes: [], discount_codes: [], shopId, ...extra,
    },
  });

const BAD_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const section = async (name, fn) => {
  try { await fn(); console.log(`done: ${name}`); }
  catch (e) { note("setup", name, "section crashed", e.stack || e.message); }
};

const A = {}; // actors
await section("setup", async () => {
  A.admin = await mkUser("admin", "admin");
  A.userA = await mkUser("usera");
  A.userB = await mkUser("userb");
  A.sellerA = await mkSeller("sellera");
  A.sellerB = await mkSeller("sellerb");
  A.prodA = await mkProduct(A.sellerA.shop.id, "a", 20);
  A.prodB = await mkProduct(A.sellerB.shop.id, "b", 20);
  A.addrA = await prisma.address.create({ data: { userId: A.userA.u.id, label: "Home", name: "A", phone: "201012345678", street: "1 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  A.addrB = await prisma.address.create({ data: { userId: A.userB.u.id, label: "Home", name: "B", phone: "201012345679", street: "2 Test St", city: "Cairo", zip: "11511", country: "EG", isDefault: true } });
  A.blogA = await prisma.blog.create({ data: { title: `QA blog ${run}`, content: "body", authorId: A.sellerA.s.id, status: "Accepted" } });
});

const jarOf = { anon: undefined, user: A.userA?.jar, seller: A.sellerA?.jar, admin: A.admin?.jar };

// ---------- 1. every route as every role ----------
await section("route sweep", async () => {
  const routes = JSON.parse(fs.readFileSync("tests/e2e/qa-routes.json", "utf8"));
  const skip = /logout|\/delete$|^\/seller\/api\/delete|restore|upload|stripe|logger|track-visitor/;
  const publicMutations = /registration|verify-user|verify-seller|login|forget-password|reset-password|verify-password|refresh-token|webhook|create-order|track|search/;
  let n = 0;
  for (const [method, path] of routes) {
    if (skip.test(path)) continue;
    const p = path.replace(/:\w+/g, (m) => (/slug/.test(m) ? "nothing-here" : BAD_ID));
    for (const role of ["anon", "user", "seller", "admin"]) {
      const jar = jarOf[role];
      const body = method === "GET" ? undefined : {};
      const r = await rq(method, p, { jar, body, label: `as ${role}` });
      n++;
      if (role !== "admin" && /^\/admin\//.test(p) && r.status >= 200 && r.status < 300 && !/\/sliders$|\/active$/.test(p) && method !== "GET") {
        note("high", "permissions", `${role} got ${r.status} on ${method} ${p}`, r.text);
      }
      if (role !== "admin" && /^\/admin\//.test(p) && method === "GET" && r.status >= 200 && r.status < 300 && !/sliders|active|config/.test(p)) {
        note("high", "permissions", `${role} got ${r.status} on admin GET ${p}`, r.text);
      }
      if (role === "anon" && method !== "GET" && r.status >= 200 && r.status < 300 && !publicMutations.test(p)) {
        note("medium", "permissions", `anonymous got ${r.status} on ${method} ${p}`, r.text);
      }
    }
  }
  console.log(`swept ${n} calls`);
});

// ---------- 2. cross-user access ----------
await section("cross user", async () => {
  // orders
  const o = await prisma.orders.create({
    data: {
      shopId: A.sellerA.shop.id, userId: A.userA.u.id, products: [A.prodA.id], total: 80, status: "Pending", paymentMethod: "Cash on Delivery", sessionId: `s-${run}-x`,
      shippingAddressId: A.addrA.id, shippingAddressSnapshot: { name: "A", street: "1", city: "Cairo", country: "Egypt", zip: "1" },
      items: { create: [{ productId: A.prodA.id, quantity: 1, price: 80, selectedOptions: {} }] },
    },
  });
  let r = await rq("GET", `/order/api/get-order-details/${o.id}`, { jar: A.userB.jar });
  if (r.status === 200) note("high", "data access", "user B can read user A order details", r.text);
  r = await rq("GET", `/order/api/get-order-details/${o.id}`, { jar: A.sellerB.jar });
  if (r.status === 200) note("high", "data access", "seller B (other shop) can read an order of another shop", r.text);
  r = await rq("GET", `/order/api/get-order-details/${o.id}`, { jar: A.userA.jar });
  if (r.status !== 200) note("medium", "orders", `owner cannot read own order details (${r.status})`, r.text);
  r = await rq("PUT", `/order/api/cancel-order/${o.id}`, { jar: A.userB.jar });
  if (r.status === 200) note("high", "data access", "user B cancelled user A order", r.text);
  r = await rq("GET", `/order/api/whatsapp-link/${o.id}`, { jar: A.userB.jar });
  if (r.status === 200) note("medium", "data access", "user B can get the whatsapp link of user A order", r.text);
  // seller updating order delivery status of another shop
  r = await rq("PUT", `/order/api/update-status/${o.id}`, { jar: A.sellerB.jar, body: { deliveryStatus: "Delivered" } });
  if (r.status === 200) note("high", "data access", "seller B changed delivery status of another shop order", r.text);
  // addresses
  r = await rq("PUT", `/api/edit-address/${A.addrA.id}`, { jar: A.userB.jar, body: { label: "hacked", name: "x", phone: "201012345678", street: "x", city: "x", zip: "1", country: "EG" } });
  if (r.status === 200) note("high", "data access", "user B edited user A address", r.text);
  r = await rq("PUT", `/api/set-default-address/${A.addrA.id}`, { jar: A.userB.jar });
  if (r.status === 200) note("medium", "data access", "user B set default on user A address", r.text);
  r = await rq("DELETE", `/api/delete-address/${A.addrA.id}`, { jar: A.userB.jar });
  const still = await prisma.address.findUnique({ where: { id: A.addrA.id } });
  if (!still) note("high", "data access", "user B deleted user A address", r.text);
  // products / events of another seller
  r = await rq("PUT", `/seller/api/update-event/${A.prodA.id}`, { jar: A.sellerB.jar, body: { starting_date: new Date(Date.now() + 1e8).toISOString(), ending_date: new Date(Date.now() + 2e8).toISOString() } });
  if (r.status === 200) note("high", "data access", "seller B updated an event of seller A product", r.text);
  r = await rq("DELETE", `/seller/api/remove-event/${A.prodA.id}`, { jar: A.sellerB.jar });
  if (r.status === 200) note("high", "data access", "seller B removed an event of seller A product", r.text);
  r = await rq("PUT", `/seller/api/edit-profile`, { jar: A.sellerB.jar, body: { name: "x" } });
  // blogs
  r = await rq("PUT", `/blogs/${A.blogA.id}`, { jar: A.sellerB.jar, body: { title: "hijack", content: "<p>hijack</p>" } });
  if (r.status === 200) note("high", "data access", "seller B edited seller A blog", r.text);
  r = await rq("DELETE", `/blogs/${A.blogA.id}`, { jar: A.sellerB.jar });
  const blog = await prisma.blog.findUnique({ where: { id: A.blogA.id } });
  if (!blog || blog.isDeleted) note("high", "data access", "seller B deleted seller A blog", r.text);
  r = await rq("GET", `/blogs/my-blogs/${A.blogA.id}`, { jar: A.sellerB.jar });
  if (r.status === 200) note("medium", "data access", "seller B can open seller A my-blogs entry", r.text);
  // comments
  const c = await rq("POST", `/blogs/${A.blogA.id}/comments`, { jar: A.userA.jar, body: { content: `<img src=x onerror=alert(1)> hi ${run}` } });
  if (c.status >= 400) note("low", "blogs", `comment on an accepted blog failed (${c.status})`, c.text);
  const comment = await prisma.comment?.findFirst?.({ where: { blogId: A.blogA.id } }).catch(() => null);
  if (comment) {
    if (/onerror/.test(comment.content ?? "")) note("medium", "xss", "blog comments are stored with raw HTML (onerror kept)", comment.content);
    r = await rq("PUT", `/blogs/comments/${comment.id}`, { jar: A.userB.jar, body: { content: "edited by B" } });
    if (r.status === 200) note("high", "data access", "user B edited user A comment", r.text);
    r = await rq("DELETE", `/blogs/comments/${comment.id}`, { jar: A.userB.jar });
    const left = await prisma.comment.findUnique({ where: { id: comment.id } });
    if (!left) note("high", "data access", "user B deleted user A comment", r.text);
  }
  // reviews: delete someone else review
  // admin user details leaks
  r = await rq("GET", `/admin/api/users/${A.userA.u.id}/details`, { jar: A.userB.jar });
  if (r.status === 200) note("high", "permissions", "plain user can read admin user details", r.text);
});

// ---------- 3. auth inputs ----------
await section("auth input", async () => {
  const ok = { name: "Q", email: `dup-${run}@bingo.test`, phone: "201012345670", password: PASSWORD };
  let r = await rq("POST", "/api/login-user", { body: { email: { $ne: null }, password: { $ne: null } } });
  if (r.status === 200) note("critical", "auth", "NoSQL operator login bypass worked", r.text);
  r = await rq("POST", "/api/login-user", { body: { email: A.userA.email, password: { $ne: "x" } } });
  if (r.status === 200) note("critical", "auth", "password operator login worked", r.text);
  r = await rq("POST", "/api/login-user", { raw: "{not json" });
  if (r.status >= 500) note("medium", "errors", "malformed JSON gives 5xx on login", r.text);
  r = await rq("POST", "/api/login-user", { body: {} });
  if (r.status >= 500) note("medium", "errors", "empty login body gives 5xx", r.text);
  r = await rq("POST", "/api/user-registration", { body: { ...ok, email: "not-an-email" } });
  if (r.status === 200) note("medium", "validation", "registration accepts a malformed email", r.text);
  r = await rq("POST", "/api/user-registration", { body: { ...ok, password: "1" } });
  if (r.status === 200) note("medium", "validation", "registration accepts a 1 character password", r.text);
  r = await rq("POST", "/api/user-registration", { body: { ...ok, name: "x".repeat(200000) } });
  if (r.status === 200) note("low", "validation", "registration accepts a 200000 character name", `status ${r.status}`);
  r = await rq("POST", "/api/user-registration", { body: { ...ok, email: A.userA.email } });
  if (r.status === 200) note("medium", "validation", "registration for an email that already has an account says OK", r.text);
  r = await rq("POST", "/api/verify-user", { body: { ...ok, otp: ["1"] } });
  if (r.status >= 500) note("medium", "errors", "verify-user with array otp gives 5xx", r.text);
  r = await rq("POST", "/api/forget-password-user", { body: { email: { $ne: null } } });
  if (r.status === 200) note("high", "auth", "forgot password accepts an operator object as email", r.text);
  r = await rq("POST", "/api/change-password", { jar: A.userA.jar, body: { currentPassword: "wrong", newPassword: "Newpass1234", confirmPassword: "Newpass1234" } });
  if (r.status === 200) note("critical", "auth", "change-password worked with a wrong current password", r.text);
  r = await rq("PUT", "/api/update-profile-phone", { jar: A.userA.jar, body: { phone: "abc" } });
  if (r.status === 200) note("low", "validation", "profile phone accepts non digits", r.text);
  r = await rq("PUT", "/api/update-user-profile", { jar: A.userA.jar, body: { name: "<script>alert(1)</script>", role: "admin" } });
  const after = await prisma.users.findUnique({ where: { id: A.userA.u.id } });
  if (after.role !== "user") note("critical", "auth", "a user set their own role through update-user-profile", `role is ${after.role}`);
  if (/<script>/.test(after.name ?? "")) note("low", "xss", "profile name stored with script tag", after.name);
  // wrong role cookies on logged-in routes
  r = await rq("GET", "/api/logged-in-admin", { jar: A.userA.jar });
  if (r.status === 200) note("critical", "auth", "user cookie accepted on logged-in-admin", r.text);
  r = await rq("GET", "/api/logged-in-seller", { jar: A.userA.jar });
  if (r.status === 200) note("high", "auth", "user cookie accepted on logged-in-seller", r.text);
  // blocked user can still use token?
  const blocked = await mkUser("blocked");
  await prisma.users.update({ where: { id: blocked.u.id }, data: { isBlocked: true } });
  r = await rq("GET", "/api/logged-in-user", { jar: blocked.jar });
  if (r.status === 200) note("medium", "auth", "a blocked user's existing session still works", r.text);
  const l = await rq("POST", "/api/login-user", { body: { email: blocked.email, password: PASSWORD } });
  if (l.status === 200) note("high", "auth", "a blocked user can log in", l.text);
  const deleted = await mkUser("deleted");
  await prisma.users.update({ where: { id: deleted.u.id }, data: { isDeleted: true } });
  const l2 = await rq("POST", "/api/login-user", { body: { email: deleted.email, password: PASSWORD } });
  if (l2.status === 200) note("high", "auth", "a deleted user can log in", l2.text);
});

// ---------- 4. orders ----------
await section("orders", async () => {
  const sess = (cart, extra = {}) => rq("POST", "/order/api/create-payment-session", { jar: A.userA.jar, body: { cart, selectedAddressId: A.addrA.id, ...extra } });
  const line = (id, quantity, extra = {}) => ({ id, quantity, selectedOptions: {}, ...extra });
  for (const [label, q] of [["zero", 0], ["negative", -3], ["fraction", 1.5], ["huge", 1e9], ["string", "abc"], ["null", null], ["infinity", "Infinity"], ["more than stock", 999]]) {
    const r = await sess([line(A.prodA.id, q)]);
    if (r.status >= 200 && r.status < 300) {
      const sid = r.json?.sessionId;
      const ord = sid ? await prisma.orders.findFirst({ where: { sessionId: sid }, include: { items: true } }) : null;
      note("high", "orders", `payment session created for quantity ${label} (${JSON.stringify(q)})`, ord ? `total ${ord.total} items ${JSON.stringify(ord.items.map((i) => i.quantity))}` : r.text);
    }
  }
  let r = await sess([line(A.prodA.id, 1, { price: 1, sale_price: 1, regular_price: 1 })]);
  if (r.status === 201 || r.status === 200) {
    const ord = await prisma.orders.findFirst({ where: { sessionId: r.json?.sessionId } });
    if (ord && ord.total < 80) note("critical", "orders", "client price is trusted", `total ${ord.total}`);
  }
  r = await sess([line(A.prodA.id, 1), line(A.prodA.id, 1)]);
  if (r.status >= 200 && r.status < 300) note("low", "orders", "same product twice in one cart is accepted", r.text);
  r = await sess([line(BAD_ID, 1)]);
  if (r.status >= 500) note("medium", "errors", "unknown product in cart gives 5xx", r.text);
  r = await sess([line("not-an-id", 1)]);
  if (r.status >= 500) note("medium", "errors", "invalid product id in cart gives 5xx", r.text);
  r = await rq("POST", "/order/api/create-payment-session", { jar: A.userA.jar, body: { cart: [line(A.prodA.id, 1)], selectedAddressId: A.addrB.id } });
  if (r.status >= 200 && r.status < 300) note("high", "orders", "an order can use another user's address", r.text);
  r = await rq("POST", "/order/api/create-payment-session", { jar: A.userA.jar, body: { cart: [line(A.prodA.id, 1)] } });
  if (r.status >= 200 && r.status < 300) note("medium", "orders", "payment session created without an address", r.text);
  // draft / inactive product
  const inactive = await mkProduct(A.sellerA.shop.id, "inactive", 5, { status: "Draft" }).catch(() => null);
  if (inactive) {
    r = await sess([line(inactive.id, 1)]);
    if (r.status >= 200 && r.status < 300) note("high", "orders", "a non-active product can be ordered", r.text);
  }
  const deletedP = await mkProduct(A.sellerA.shop.id, "deleted", 5, { isDeleted: true });
  r = await sess([line(deletedP.id, 1)]);
  if (r.status >= 200 && r.status < 300) note("high", "orders", "a deleted product can be ordered", r.text);
  const zero = await mkProduct(A.sellerA.shop.id, "zero", 0);
  r = await sess([line(zero.id, 1)]);
  if (r.status >= 200 && r.status < 300) {
    const c = await rq("POST", "/order/api/confirm-cod-order", { jar: A.userA.jar, body: { sessionId: r.json?.sessionId } });
    if (c.status === 201) note("critical", "orders", "COD order confirmed for a product with 0 stock", c.text);
  }
  // another user confirms my session
  r = await sess([line(A.prodA.id, 1)]);
  const sid = r.json?.sessionId;
  if (sid) {
    const bad = await rq("POST", "/order/api/confirm-cod-order", { jar: A.userB.jar, body: { sessionId: sid } });
    if (bad.status === 201) note("critical", "orders", "user B confirmed user A session", bad.text);
    // coupon
    const before = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
    const ok = await rq("POST", "/order/api/confirm-cod-order", { jar: A.userA.jar, body: { sessionId: sid } });
    const after = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
    if (ok.status !== 201) note("high", "orders", `normal COD confirm failed (${ok.status})`, ok.text);
    else if (before - after !== 1) note("high", "orders", `stock changed by ${before - after} for 1 item`, "");
    // double confirm in parallel
    const s2 = (await sess([line(A.prodA.id, 1)])).json?.sessionId;
    if (s2) {
      const b2 = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
      const rs = await Promise.all([1, 2, 3, 4, 5].map(() => rq("POST", "/order/api/confirm-cod-order", { jar: A.userA.jar, body: { sessionId: s2 } })));
      const wins = rs.filter((x) => x.status === 201).length;
      const a2 = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
      if (wins !== 1 || b2 - a2 !== 1) note("critical", "orders", `5 parallel confirms of one session: ${wins} won, stock moved ${b2 - a2}`, "");
    }
  }
  // coupon edge cases
  for (const body of [{ couponCode: "NOPE", cart: [] }, { couponCode: { $ne: 1 }, cart: [line(A.prodA.id, 1)] }, {}, { couponCode: "x".repeat(10000), cart: "nope" }]) {
    const c = await rq("PUT", "/order/api/verify-coupon", { jar: A.userA.jar, body });
    if (c.status >= 500) note("medium", "errors", "verify-coupon gives 5xx", JSON.stringify(body).slice(0, 80));
  }
  // cancel twice, stock back only once
  const o = await prisma.orders.create({
    data: {
      shopId: A.sellerA.shop.id, userId: A.userA.u.id, products: [A.prodA.id], total: 80, status: "Pending", paymentMethod: "Cash on Delivery", sessionId: `s-${run}-c`,
      shippingAddressId: A.addrA.id, shippingAddressSnapshot: { name: "A", street: "1", city: "Cairo", country: "Egypt", zip: "1" },
      items: { create: [{ productId: A.prodA.id, quantity: 1, price: 80, selectedOptions: {} }] },
    },
  });
  const sb = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
  const cr = await Promise.all([1, 2, 3].map(() => rq("PUT", `/order/api/cancel-order/${o.id}`, { jar: A.userA.jar })));
  const sa = (await prisma.products.findUnique({ where: { id: A.prodA.id } })).stock;
  if (sa - sb !== 1) note("critical", "orders", `3 parallel cancels returned stock ${sa - sb} times`, cr.map((x) => x.status).join(","));
  // seller status updates
  const o2 = await prisma.orders.findFirst({ where: { userId: A.userA.u.id, status: "Pending" } });
  if (o2) {
    for (const st of ["Nonsense", "", null, { $ne: 1 }]) {
      const u = await rq("PUT", `/order/api/update-status/${o2.id}`, { jar: A.sellerA.jar, body: { deliveryStatus: st } });
      if (u.status === 200) note("medium", "orders", `seller set delivery status to ${JSON.stringify(st)}`, u.text);
    }
  }
});

// ---------- 5. products, search, filters, bad ids ----------
await section("catalog input", async () => {
  const qs = [
    "/product/api/search-advanced?query=%28%28%28&page=1&limit=20",
    "/product/api/search-advanced?query[$ne]=x",
    "/product/api/search-advanced?query=mug&page=-1&limit=20",
    "/product/api/search-advanced?query=mug&page=abc&limit=xyz",
    "/product/api/search-advanced?query=mug&page=1&limit=100000",
    "/product/api/search-advanced?query=" + "a".repeat(5000),
    "/product/api/get-filtered-products?priceRange=a,b&page=0",
    "/product/api/get-filtered-products?categories[$ne]=x",
    "/product/api/get-filtered-products?colors=%22&sizes=%27",
    "/product/api/get-filtered-offers?page=-5&limit=0",
    "/product/api/get-filtered-shops?categories=%5B%5B&countries=%24",
    "/product/api/search-suggestions?q=%27%22%5C",
    "/product/api/get-product/%00",
    "/product/api/get-reviews/not-an-id",
    "/product/api/get-user-review/not-an-id",
    "/seller/api/get-seller/not-an-id",
    "/seller/api/get-seller-products/not-an-id",
    "/seller/api/get-seller-events/not-an-id",
    "/blogs/not-an-id",
    "/blogs?page=-1&limit=999999",
    "/blogs?search[$ne]=x",
    "/order/api/get-order-details/not-an-id",
    "/product/api/get-shop-products?page=-1",
  ];
  for (const q of qs) {
    const r = await rq("GET", q, { jar: A.userA.jar });
    if (r.status >= 500) note("medium", "errors", `5xx on GET ${q.slice(0, 90)}`, r.text);
  }
  let r = await rq("GET", "/product/api/search-advanced?query=mug&page=1&limit=100000");
  if (r.status === 200 && Array.isArray(r.json?.products) && r.json.products.length > 200) note("low", "performance", "search lets a client ask for 100000 rows", `${r.json.products.length} returned`);
  r = await rq("POST", "/api/user-registration", { raw: JSON.stringify({ a: "x".repeat(6 * 1024 * 1024) }) });
  if (r.status >= 500 || r.status === 0) note("low", "errors", "body over the limit gives 5xx or a dropped connection", `status ${r.status}`);
  r = await rq("GET", "/this/route/does/not/exist");
  if (r.status >= 500) note("low", "errors", "unknown route gives 5xx", r.text);
});

// ---------- 6. seller product / shop edge ----------
await section("seller input", async () => {
  const base = { title: "T", short_description: "s", detailed_description: "<p>d</p>", tags: ["a"], warranty: "1", slug: `qa-slug-${run}`, category: "home", subCategory: "kitchen", regular_price: 10, sale_price: 5, stock: 3, images: [{ fileId: "f", file_url: "https://x/y.webp" }], colors: [], sizes: [], customProperties: {}, cash_on_delivery: "yes" };
  const tries = {
    "negative price": { ...base, slug: `qa-n-${run}`, regular_price: -10 },
    "sale above regular": { ...base, slug: `qa-s-${run}`, sale_price: 50 },
    "negative stock": { ...base, slug: `qa-ns-${run}`, stock: -4 },
    "non numeric price": { ...base, slug: `qa-p-${run}`, regular_price: "abc" },
    "duplicate slug": { ...base, slug: A.prodA.slug },
    "no images": { ...base, slug: `qa-ni-${run}`, images: [] },
    "script in title": { ...base, slug: `qa-x-${run}`, title: "<script>alert(1)</script>" },
    "operator in fields": { ...base, slug: `qa-o-${run}`, stock: { $gt: 1 } },
  };
  for (const [name, body] of Object.entries(tries)) {
    const r = await rq("POST", "/product/api/create-product", { jar: A.sellerA.jar, body });
    if (r.status >= 500) note("medium", "errors", `create-product ${name} gives 5xx`, r.text);
    if (r.status >= 200 && r.status < 300 && /negative|non numeric|sale above|operator|duplicate/.test(name)) note("medium", "validation", `create-product accepts: ${name}`, r.text);
  }
  const hacked = await prisma.products.findFirst({ where: { title: "<script>alert(1)</script>" } });
  if (hacked) note("low", "xss", "product title stored with raw script tag", hacked.title);
  // user (not seller) creating a product
  const r = await rq("POST", "/product/api/create-product", { jar: A.userA.jar, body: { ...base, slug: `qa-u-${run}` } });
  if (r.status >= 200 && r.status < 300) note("critical", "permissions", "a plain user created a product", r.text);
  // seller B editing/deleting seller A product
  for (const [m, p] of [["PUT", `/product/api/update-product/${A.prodA.id}`], ["DELETE", `/product/api/delete-product/${A.prodA.id}`], ["PUT", `/product/api/restore-product/${A.prodA.id}`]]) {
    const x = await rq(m, p, { jar: A.sellerB.jar, body: m === "PUT" ? { title: "hijacked" } : undefined });
    const row = await prisma.products.findUnique({ where: { id: A.prodA.id } });
    if (row.title === "hijacked" || row.isDeleted) note("critical", "data access", `seller B changed seller A product with ${m} ${p}`, x.text);
    if (x.status >= 500) note("medium", "errors", `${m} ${p} gives 5xx`, x.text);
  }
});

// ---------- 7. data integrity ----------
await section("data integrity", async () => {
  const neg = await prisma.products.count({ where: { stock: { lt: 0 } } });
  if (neg) note("high", "data", `${neg} products have negative stock`, "");
  const users = await prisma.users.findMany({ select: { email: true } });
  const seen = new Set();
  for (const u of users) { const k = u.email.toLowerCase(); if (seen.has(k)) note("medium", "data", "duplicate email with different case", k); seen.add(k); }
  const items = await prisma.order_items.findMany({ select: { productId: true, orderId: true } });
  const pids = new Set((await prisma.products.findMany({ select: { id: true } })).map((p) => p.id));
  const oids = new Set((await prisma.orders.findMany({ select: { id: true } })).map((o) => o.id));
  const orphanItems = items.filter((i) => !pids.has(i.productId) || !oids.has(i.orderId)).length;
  if (orphanItems) note("medium", "data", `${orphanItems} order items point to a missing product or order`, "");
  const sellers = await prisma.sellers.findMany({ select: { email: true } });
  const sEmails = new Set(sellers.map((s) => s.email.toLowerCase()));
  for (const u of users) if (sEmails.has(u.email.toLowerCase())) note("low", "data", "the same email exists as user and seller", u.email);
  const pend = await prisma.orders.count({ where: { status: "pending_payment" } });
  console.log(`pending_payment orders left: ${pend}`);
});

// ---------- report ----------
console.log("\n===== SERVER ERRORS (5xx) =====");
const uniq = [...new Set(serverErrors)];
for (const e of uniq) console.log(e);
console.log(`\n===== FINDINGS (${findings.length}) =====`);
const md = ["# QA probe", "", `5xx responses: ${uniq.length}`, "", ...uniq.map((e) => `- ${e}`), "", `Findings: ${findings.length}`, "", ...findings.map((f) => `- [${f.severity}] ${f.area}: ${f.title} ${f.detail ? "(" + f.detail.replace(/\s+/g, " ") + ")" : ""}`)].join("\n");
console.log(md);
fs.writeFileSync("qa-results.md", md);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
await prisma.$disconnect();
redis.disconnect();
process.exit(0);
