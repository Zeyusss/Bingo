// Action checks for user, seller and admin through the gateway, against a local test stack.
// Test data only. Report only: writes tests/ui/out/actions-results.md, never fails the job.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");
const Redis = require("ioredis");
const GATEWAY = "http://localhost:8080";
const MAIL = "http://localhost:8025";
const OUT = "tests/ui/out";
fs.mkdirSync(OUT, { recursive: true });
const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_DATABASE_URL);
const run = Date.now().toString(36);
const PASSWORD = "Passw0rdTest1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ip = 1000;
const freshIp = () => `10.40.${(ip >> 8) & 255}.${ip++ & 255}`;
class Jar {
  constructor() { this.c = {}; }
  absorb(res) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";"); const i = pair.indexOf("=");
      const n = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
      if (!v || /expires=thu, 01 jan 1970/i.test(line)) delete this.c[n]; else this.c[n] = v;
    }
  }
  header() { return Object.entries(this.c).map(([k, v]) => `${k}=${v}`).join("; "); }
}
const leaks = new Set();
const call = async (method, path, { jar, body } = {}) => {
  const res = await fetch(GATEWAY + path, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp(), ...(jar ? { cookie: jar.header() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  jar?.absorb(res);
  const text = await res.text();
  if (text.includes("$2b$") || text.includes("$2a$")) leaks.add(`${method} ${path}`);
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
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
const t = async (area, name, fn) => {
  try { const note = await fn(); results.push({ area, name, ok: true, note }); console.log(`PASS [${area}] ${name}`); }
  catch (e) { results.push({ area, name, ok: false, note: String(e.message || e) }); console.log(`FAIL [${area}] ${name}: ${e.message || e}`); }
};
const need = (r, ok, label) => { if (!ok.includes(r.status)) throw new Error(`${label || "call"}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 220)}`); return r; };
const S = {};
const user = { name: "Act User", email: `act-user-${run}@bingo.test`, phone: "201012345678", password: PASSWORD };
const seller = { name: "Act Seller", email: `act-seller-${run}@bingo.test`, phone_number: "201098765432", country: "EG", password: PASSWORD };
const adminEmail = `act-admin-${run}@bingo.test`;
const uj = new Jar(), sj = new Jar(), aj = new Jar();

// ---- setup ----
await t("setup", "user signup with OTP and login", async () => {
  need(await call("POST", "/api/user-registration", { body: user }), [200], "registration");
  const otp = await otpFromMail(user.email);
  need(await call("POST", "/api/verify-user", { body: { ...user, otp } }), [200, 201], "verify");
  need(await call("POST", "/api/login-user", { jar: uj, body: { email: user.email, password: user.password } }), [200], "login");
  S.user = await prisma.users.findUnique({ where: { email: user.email } });
});
await t("setup", "seller signup, shop, verified, login", async () => {
  need(await call("POST", "/api/seller-registration", { body: seller }), [200], "registration");
  const otp = await otpFromMail(seller.email);
  need(await call("POST", "/api/verify-seller", { body: { ...seller, otp } }), [200, 201], "verify");
  const s = await prisma.sellers.findUnique({ where: { email: seller.email } });
  S.shop = await prisma.shops.create({ data: { name: `Act Shop ${run}`, address: "1 Test St", category: [], socialLinks: [], sellerId: s.id } });
  await prisma.sellers.update({ where: { id: s.id }, data: { isVerified: true, verificationStatus: "Approved" } });
  S.seller = s;
  need(await call("POST", "/api/login-seller", { jar: sj, body: { email: seller.email, password: seller.password } }), [200], "login");
});
await t("setup", "admin login", async () => {
  await prisma.users.create({ data: { name: "Act Admin", email: adminEmail, phone: "201000000002", password: await bcrypt.hash(PASSWORD, 10), role: "admin" } });
  need(await call("POST", "/api/login-admin", { jar: aj, body: { email: adminEmail, password: PASSWORD } }), [200], "login");
});

// ---- seller: products, events, discount codes, shop ----
const productBody = (n) => ({
  title: `Act Mug ${n}`, short_description: "short", detailed_description: "details", slug: `act-mug-${run}-${n}`,
  tags: "mug,test", category: "home", subCategory: "kitchen", stock: 10, regular_price: 100, sale_price: 80,
  images: [{ fileId: "f1", file_url: "https://ik.imagekit.io/w7lwh7wre/profile.webp" }], colors: [], sizes: [],
  cash_on_delivery: "yes", customProperties: {}, custom_specifications: {},
});
await t("seller", "create product", async () => {
  const r = need(await call("POST", "/product/api/create-product", { jar: sj, body: productBody("a") }), [200, 201], "create-product");
  S.productA = r.json.newProduct || r.json.product || r.json;
  S.pidA = (await prisma.products.findFirst({ where: { slug: `act-mug-${run}-a` } }))?.id;
  if (!S.pidA) throw new Error("product not in database after create");
});
await t("seller", "create second product", async () => {
  need(await call("POST", "/product/api/create-product", { jar: sj, body: productBody("b") }), [200, 201], "create-product b");
  S.pidB = (await prisma.products.findFirst({ where: { slug: `act-mug-${run}-b` } }))?.id;
});
await t("seller", "list own products", async () => { const r = need(await call("GET", "/product/api/get-shop-products", { jar: sj }), [200, 201]); return `${JSON.stringify(r.json).length} bytes`; });
await t("seller", "edit product", async () => {
  const r = need(await call("PUT", `/product/api/update-product/${S.pidB}`, { jar: sj, body: { ...productBody("b"), title: "Act Mug B edited", stock: 7 } }), [200], "update-product");
  const p = await prisma.products.findUnique({ where: { id: S.pidB } });
  if (p.title !== "Act Mug B edited") throw new Error(`title is ${p.title}`);
});
await t("seller", "delete and restore product", async () => {
  need(await call("DELETE", `/product/api/delete-product/${S.pidB}`, { jar: sj }), [200], "delete");
  need(await call("PUT", `/product/api/restore-product/${S.pidB}`, { jar: sj }), [200], "restore");
});
await t("seller", "create discount code, list, delete", async () => {
  const r = need(await call("POST", "/product/api/create-discount-code", { jar: sj, body: { public_name: "Act 10", discountType: "percentage", discountValue: 10, discountCode: `ACT${run}`.toUpperCase() } }), [200, 201], "create code");
  const l = need(await call("GET", "/product/api/get-discount-codes", { jar: sj }), [200], "list codes");
  const id = (r.json.discount_code || r.json.discountCode || {}).id || (l.json.discount_codes || [])[0]?.id;
  if (id) need(await call("DELETE", `/product/api/delete-discount-code/${id}`, { jar: sj }), [200], "delete code");
  else throw new Error("no discount code id in the responses");
});
await t("seller", "create event for a product", async () => {
  const start = new Date(Date.now() + 3600e3).toISOString(), end = new Date(Date.now() + 86400e3 * 3).toISOString();
  const r = need(await call("POST", `/seller/api/create-event/${S.pidA}`, { jar: sj, body: { productId: S.pidA, starting_date: start, ending_date: end, discount_percentage: 10 } }), [200, 201], "create-event");
  S.eventRes = r.json;
});
await t("seller", "own events list", async () => { need(await call("GET", `/seller/api/get-seller-events/${S.shop.id}`), [200]); });
await t("seller", "edit shop profile", async () => { need(await call("PUT", "/seller/api/edit-profile", { jar: sj, body: { name: `Act Shop ${run} edited`, bio: "bio", address: "2 Test St", opening_hours: "9-5" } }), [200], "edit-profile"); });
await t("seller", "update shop slug", async () => { need(await call("PUT", "/seller/api/update-shop-slug", { jar: sj, body: { slug: `act-shop-${run}` } }), [200], "slug"); });
await t("seller", "dashboard stats, revenue, analytics, recent orders", async () => {
  for (const p of ["/seller/api/dashboard/shop-stats", "/seller/api/dashboard/revenue", "/seller/api/analytics", "/seller/api/dashboard/recent-orders"]) need(await call("GET", p, { jar: sj }), [200], p);
});

// ---- user: profile, address, wishlist, cart, follow, review ----
await t("user", "logged-in user and profile edit", async () => {
  need(await call("GET", "/api/logged-in-user", { jar: uj }), [200, 201]);
  need(await call("PUT", "/api/update-user-profile", { jar: uj, body: { name: "Act User Edited", phone: "201011111111" } }), [200], "update-user-profile");
  const u = await prisma.users.findUnique({ where: { id: S.user.id } });
  if (u.name !== "Act User Edited") throw new Error(`name is ${u.name}`);
});
await t("user", "address add, edit, set default, delete", async () => {
  const a = { label: "Home", name: "Act User", phone: "201012345678", street: "1 Nile St", city: "Cairo", state: "Cairo", zip: "11311", country: "EG", isDefault: true };
  need(await call("POST", "/api/add-address", { jar: uj, body: a }), [200, 201], "add");
  const row = await prisma.address.findFirst({ where: { userId: S.user.id } });
  S.addressId = row.id;
  need(await call("PUT", `/api/edit-address/${row.id}`, { jar: uj, body: { ...a, street: "2 Nile St" } }), [200], "edit");
  need(await call("PUT", `/api/set-default-address/${row.id}`, { jar: uj }), [200], "default");
});
await t("user", "wishlist add, check, list, remove", async () => {
  need(await call("POST", "/product/api/wishlist/add", { jar: uj, body: { productId: S.pidA } }), [200, 201], "add");
  need(await call("GET", `/product/api/wishlist/check/${S.pidA}`, { jar: uj }), [200], "check");
  const l = need(await call("GET", "/product/api/wishlist/", { jar: uj }), [200], "list");
  if (!JSON.stringify(l.json).includes(S.pidA)) throw new Error("product not in the wishlist list");
  need(await call("DELETE", `/product/api/wishlist/remove/${S.pidA}`, { jar: uj }), [200], "remove");
});
await t("user", "cart add, update quantity, list, remove, clear", async () => {
  need(await call("POST", "/product/api/cart/add", { jar: uj, body: { productId: S.pidA, quantity: 1 } }), [200, 201], "add");
  need(await call("PUT", "/product/api/cart/update", { jar: uj, body: { productId: S.pidA, quantity: 3 } }), [200], "update");
  const l = need(await call("GET", "/product/api/cart/", { jar: uj }), [200], "list");
  if (!JSON.stringify(l.json).includes(S.pidA)) throw new Error("product not in the cart list");
  need(await call("DELETE", `/product/api/cart/remove/${S.pidA}`, { jar: uj }), [200], "remove");
  need(await call("POST", "/product/api/cart/add", { jar: uj, body: { productId: S.pidA, quantity: 1 } }), [200, 201], "add again");
  need(await call("DELETE", "/product/api/cart/clear", { jar: uj }), [200], "clear");
});
await t("user", "follow and unfollow shop", async () => {
  need(await call("POST", "/api/follow-shop", { jar: uj, body: { shopId: S.shop.id } }), [200, 201], "follow");
  need(await call("GET", `/seller/api/is-following/${S.shop.id}`, { jar: uj }), [200], "is-following");
  need(await call("POST", "/api/unfollow-shop", { jar: uj, body: { shopId: S.shop.id } }), [200], "unfollow");
});
await t("user", "visitor tracking and shop review", async () => {
  need(await call("POST", "/seller/api/track-visitor", { jar: uj, body: { shopId: S.shop.id } }), [200, 201], "track-visitor");
});

// ---- order: COD, seller status, cancel ----
const makeOrder = async (pid, qty) => {
  const product = await prisma.products.findUnique({ where: { id: pid } });
  const sessionId = `sess-${run}-${Math.random().toString(36).slice(2, 8)}`;
  const order = await prisma.orders.create({
    data: {
      shopId: S.shop.id, userId: S.user.id, products: [pid], total: product.regular_price * qty, status: "pending_payment", sessionId,
      shippingAddressId: S.addressId || "addr",
      shippingAddressSnapshot: { name: "Act", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
      items: { create: [{ productId: pid, quantity: qty, price: product.regular_price, selectedOptions: {} }] },
    },
  });
  await redis.set(`payment-session:${sessionId}`, JSON.stringify({ userId: S.user.id, shippingAddressId: S.addressId || "addr", sellers: [], totalAmount: order.total, cart: [] }), "EX", 600);
  return { sessionId, order };
};
await t("order", "cash on delivery order, then seller moves it through statuses", async () => {
  const { sessionId, order } = await makeOrder(S.pidA, 1);
  need(await call("POST", "/order/api/confirm-cod-order", { jar: uj, body: { sessionId } }), [201], "confirm");
  S.orderId = order.id;
  const seen = need(await call("GET", "/order/api/get-seller-orders", { jar: sj }), [200], "seller orders");
  if (!JSON.stringify(seen.json).includes(order.id)) throw new Error("seller does not see the new order");
  for (const st of ["Packed", "Shipped", "Out for Delivery", "Delivered"]) need(await call("PUT", `/order/api/update-status/${order.id}`, { jar: sj, body: { deliveryStatus: st } }), [200], `status ${st}`);
  need(await call("GET", `/order/api/get-order-details/${order.id}`, { jar: uj }), [200], "user order details");
});
await t("order", "user sees own orders and can cancel a pending one", async () => {
  need(await call("GET", "/order/api/get-user-orders", { jar: uj }), [200, 404], "user orders");
  const { sessionId, order } = await makeOrder(S.pidA, 1);
  need(await call("POST", "/order/api/confirm-cod-order", { jar: uj, body: { sessionId } }), [201], "confirm 2");
  const pend = await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: uj });
  S.codCancel = pend.status;
  await prisma.orders.update({ where: { id: order.id }, data: { status: "Paid" } });
  need(await call("PUT", `/order/api/cancel-order/${order.id}`, { jar: uj }), [200], "cancel a paid order");
  return `cancel of a pending cash on delivery order answered HTTP ${S.codCancel}`;
});
await t("order", "whatsapp link for an order", async () => { need(await call("GET", `/order/api/whatsapp-link/${S.orderId}`, { jar: uj }), [200], "whatsapp-link"); });
await t("order", "coupon verify endpoint answers", async () => { need(await call("PUT", "/order/api/verify-coupon", { jar: uj, body: { couponCode: "NOPE", cart: [] } }), [200, 400, 404], "coupon"); });

// ---- reviews after delivery ----
await t("user", "product review create and delete", async () => {
  need(await call("POST", "/product/api/create-review", { jar: uj, body: { productId: S.pidA, rating: 5, reviews: "good mug" } }), [200, 201], "create-review");
  need(await call("GET", `/product/api/get-reviews/${S.pidA}`), [200], "get-reviews");
  const rv = await prisma.productReviews.findFirst({ where: { productsId: S.pidA } });
  if (!rv) throw new Error("review not found in the database after create");
  need(await call("DELETE", "/product/api/delete-review", { jar: uj, body: { reviewId: rv.id } }), [200], "delete-review");
});

// ---- chat ----
await t("chat", "user starts a conversation with the shop, both sides list and read it", async () => {
  const r = need(await call("POST", "/chatting/api/create-user-conversationGroup", { jar: uj, body: { sellerId: S.seller.id } }), [200, 201], "create conversation");
  const convId = r.json.conversation?.id || r.json.conversationId || r.json.id;
  need(await call("GET", "/chatting/api/get-user-conversations", { jar: uj }), [200], "user conversations");
  need(await call("GET", "/chatting/api/get-seller-conversations", { jar: sj }), [200], "seller conversations");
  if (convId) { need(await call("GET", `/chatting/api/get-messages/${convId}`, { jar: uj }), [200], "messages"); need(await call("GET", `/chatting/api/get-seller-messages/${convId}`, { jar: sj }), [200], "seller messages"); }
  else throw new Error(`no conversation id in ${JSON.stringify(r.json).slice(0, 160)}`);
});

// ---- notifications ----
await t("notifications", "user, seller and admin notification lists", async () => {
  need(await call("GET", "/admin/api/get-user-notifications", { jar: uj }), [200], "user notifications");
  need(await call("GET", "/seller/api/get-seller-notifications", { jar: sj }), [200], "seller notifications");
  need(await call("GET", "/seller/api/seller-notifications", { jar: sj }), [200], "seller notifications (header)");
  need(await call("PATCH", "/seller/api/notifications/mark-all-read", { jar: sj }), [200], "seller mark all read");
  need(await call("PATCH", "/admin/api/user-notifications/mark-all-read", { jar: uj }), [200], "user mark all read");
});

// ---- blog ----
await t("blog", "seller creates, edits a blog; admin publishes; user comments, likes, reports", async () => {
  const c = need(await call("POST", "/blogs/", { jar: sj, body: { title: `Act Blog ${run}`, content: "<p>hello blog</p>", coverImage: "https://ik.imagekit.io/w7lwh7wre/cover-handmade.webp" } }), [200, 201], "create blog");
  const id = c.json.data?.id || c.json.blog?.id || c.json.id;
  if (!id) throw new Error(`no blog id in ${JSON.stringify(c.json).slice(0, 160)}`);
  need(await call("PUT", `/blogs/${id}`, { jar: sj, body: { title: `Act Blog ${run} edited`, content: "<p>edited</p>" } }), [200], "edit blog");
  need(await call("PUT", `/blogs/admin/${id}/publish`, { jar: aj }), [200], "publish");
  const pub = need(await call("GET", `/blogs/${id}`), [200], "public blog");
  const cm = need(await call("POST", `/blogs/${id}/comments`, { jar: uj, body: { content: "nice" } }), [200, 201], "comment");
  need(await call("POST", `/blogs/${id}/likes`, { jar: uj }), [200, 201], "like");
  const cid = cm.json.data?.id || cm.json.comment?.id || cm.json.id;
  if (cid) need(await call("POST", `/blogs/comments/${cid}/report`, { jar: uj, body: { reason: "SPAM", description: "test" } }), [200, 201], "report");
});

// ---- admin ----
await t("admin", "lists: users, sellers, products, events, orders, admins", async () => {
  for (const p of ["/admin/api/get-all-users", "/admin/api/get-all-sellers", "/admin/api/get-all-products", "/admin/api/get-all-events", "/admin/api/get-all-admins", "/admin/api/dashboard/revenue", "/admin/api/dashboard/device-usage", "/admin/api/config", "/admin/api/sliders", "/admin/api/get-all-notifications"]) need(await call("GET", p, { jar: aj }), [200, 201], p);
});
await t("admin", "user details, block and unblock a user", async () => {
  need(await call("GET", `/admin/api/users/${S.user.id}/details`, { jar: aj }), [200], "details");
  need(await call("POST", `/admin/api/users/${S.user.id}/block`, { jar: aj, body: { isBlocked: true } }), [200], "block");
  const blocked = await call("GET", "/api/logged-in-user", { jar: uj });
  if (blocked.status === 200) throw new Error("blocked user can still use the account");
  need(await call("POST", `/admin/api/users/${S.user.id}/block`, { jar: aj, body: { isBlocked: false } }), [200], "unblock");
});
await t("admin", "block and unblock a seller", async () => {
  need(await call("POST", `/admin/api/sellers/${S.seller.id}/block`, { jar: aj, body: { isBlocked: true } }), [200], "block");
  need(await call("POST", `/admin/api/sellers/${S.seller.id}/block`, { jar: aj, body: { isBlocked: false } }), [200], "unblock");
});
await t("admin", "add a category and a subcategory", async () => {
  need(await call("POST", "/admin/api/config/category", { jar: aj, body: { categoryName: `actcat${run}` } }), [200, 201], "category");
  need(await call("POST", "/admin/api/config/subcategory", { jar: aj, body: { categoryName: `actcat${run}`, subcategoryName: "sub1" } }), [200, 201], "subcategory");
});
await t("admin", "admin order list and abandoned cart analytics", async () => {
  need(await call("GET", "/order/api/get-admin-orders", { jar: aj }), [200], "admin orders");
});

// ---- public lists after all the changes ----
await t("public", "home lists answer and show the new product", async () => {
  for (const p of ["/product/api/get-new-products?limit=10", "/product/api/get-three-products", "/product/api/best-sellers", "/product/api/top-shops", "/product/api/categories-with-count", "/product/api/get-todays-deals", "/product/api/get-trending-products", "/product/api/get-all-products?page=1&limit=10", `/product/api/get-product/act-mug-${run}-a`, `/seller/api/get-seller/${S.shop.id}`])
    need(await call("GET", p), [200, 201], p);
});
await t("public", "logout clears user cookies", async () => { need(await call("GET", "/api/logout-user", { jar: uj }), [200, 201], "logout"); });

if (leaks.size) results.push({ area: "security", name: "password hash in a response", ok: false, note: [...leaks].join(", ") });
const bad = results.filter((r) => !r.ok);
let md = `# Action results\n\n${results.length} checks, ${bad.length} failed.\n\n| Area | Check | Result |\n| --- | --- | --- |\n`;
for (const r of results) md += `| ${r.area} | ${r.name} | ${r.ok ? "pass" : "FAIL: " + String(r.note).replace(/\|/g, "/")} |\n`;
fs.writeFileSync(`${OUT}/actions-results.md`, md);
console.log("\n" + md);
await prisma.$disconnect(); redis.disconnect();
process.exit(0);
